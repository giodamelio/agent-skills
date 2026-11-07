import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On, RenderElement } from 'claude-code'

const ROOT = '/repo'
const SESSION = 'sess-1'

const MAIL = {
  id: 'uaaaaag',
  from: 'nixos-configs <nixos-configs@agent-dms.gio.ninja>',
  subject: 'Bump the shared flake input',
  date: '2026-11-07T21:50:07Z',
}

type Listed = typeof MAIL & { unread: boolean; tag: string }

type World = {
  calls: string[][]
  statuses: (string | undefined)[]
  check: () => object
  inbox: Listed[]
  clock: MockClock
}

function stubWorld(on: On, hasConfig = true): World {
  const world: World = {
    calls: [],
    statuses: [],
    check: () => ({ enabled: true, unread_count: 1, new: [MAIL], checked_at: null, stale: false }),
    inbox: [
      { ...MAIL, unread: true, tag: '' },
      { ...MAIL, id: 'uaaaaar', subject: 'Already read', date: '2026-11-07T20:00:00Z', unread: false, tag: '' },
    ],
    clock: mock.clock(on),
  }
  on('session.id', () => ({ value: SESSION }))
  on('session.root', () => ({ value: ROOT }))
  on('fs.exists', ($, e) => ({ value: hasConfig && e.path === `${ROOT}/.agent-dms.yml` }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('ui.status', ($, e) => {
    world.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, {}, 'engine band') as RenderElement
  })
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    world.calls.push(argv)
    const stdout =
      argv[1] === 'check'
        ? JSON.stringify(world.check())
        : argv[1] === 'notify'
          ? `Notify is ${argv[2]} for session ${SESSION} of agent-skills@agent-dms.gio.ninja.\n`
          : argv[1] === 'list'
            ? JSON.stringify(argv.includes('--unread') ? world.inbox.filter(m => m.unread) : world.inbox)
            : ''
    return {
      value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  return world
}

const start = ($: Engine) =>
  $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

const BAND = {
  plugin: 'agent-dms-notify',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 20, bodyColumns: 100 },
} as const

test('new mail shows subjects in the band and only a count to the agent', async ($, on) => {
  const world = stubWorld(on)
  let context: readonly string[] | undefined
  on('prompt.submit', ($, e) => {
    context = e.context
    return { text: e.text, context: e.context }
  })

  await start($)
  expect(world.calls[0]).toEqual(['agent-dms', 'check', '--session', SESSION, '--json', '--refresh'])
  expect(world.statuses).toEqual([])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface } as never)
    expect(await ui.find({ type: 'Text', text: /Bump the shared flake input/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /nixos-configs@/ })).toBeUndefined()
    await ui.unmount()
  }

  await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
  expect(context).toHaveLength(1)
  expect(context?.[0]).toContain('1 new unread message(s)')
  expect(context?.[0]).not.toContain('Bump')

  context = undefined
  await $.prompt.submit({ text: 'again', wait: false, origin: { kind: 'composer' } })
  expect(context).toBeUndefined()
})

test('notify off clears the band', async ($, on) => {
  const world = stubWorld(on)
  await start($)

  world.check = () => ({ enabled: false })
  const ran = await $.command.run({
    command: 'agent-dms-notify',
    args: 'off',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  expect(ran.text).toContain('Notify is off')
  expect(world.calls).toContainEqual(['agent-dms', 'notify', 'off', '--session', SESSION])

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /engine band/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Unread DMs/ })).toBeUndefined()
  await ui.unmount()
})

test('--repo changes the checkout setting and bad arguments print usage', async ($, on) => {
  const world = stubWorld(on)
  await start($)
  const run = (args: string) =>
    $.command.run({
      command: 'agent-dms-notify',
      args,
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 100 },
    })

  await run('on --repo')
  expect(world.calls).toContainEqual(['agent-dms', 'notify', 'on'])
  expect((await run('maybe')).text).toContain('Usage:')
  expect((await run('')).text).toContain('Usage:')
})

test('archive removes the message from the band', async ($, on) => {
  const world = stubWorld(on)
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: `archive-${MAIL.id}` })
  expect(world.calls).toContainEqual(['agent-dms', 'archive', MAIL.id])
  expect(await ui.find({ type: 'Text', text: /Bump the shared flake input/ })).toBeUndefined()
  expect(world.statuses).toEqual([])
  await ui.unmount()
})

test('Agent Read queues a prompt as the user and marks the message read', async ($, on) => {
  stubWorld(on)
  const prompts: { text: string; context?: readonly string[]; origin: unknown }[] = []
  on('prompt.submit', ($, e) => {
    prompts.push({ text: e.text, context: e.context, origin: e.origin })
    return { text: e.text, context: e.context }
  })
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: `agent-read-${MAIL.id}` })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]?.text).toContain(`agent-dms message ${MAIL.id}`)
  expect(prompts[0]?.origin).toMatchObject({ kind: 'plugin', name: 'agent-dms-notify', asUser: true })
  expect(prompts[0]?.context).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Bump the shared flake input/ })).toBeUndefined()
  await ui.unmount()
})

test('sender names pad to one width so subjects line up', async ($, on) => {
  const world = stubWorld(on)
  const other = { ...MAIL, id: 'uaaaaah', from: 'web <web@agent-dms.gio.ninja>' }
  world.check = () => ({ enabled: true, unread_count: 2, new: [MAIL, other], checked_at: null, stale: false })
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  const long = await ui.find({ type: 'Text', text: /^nixos-configs\s*$/ })
  const short = await ui.find({ type: 'Text', text: /^web\s*$/ })
  expect(long?.text).toBe('nixos-configs')
  expect(short?.text).toBe('web'.padEnd('nixos-configs'.length))
  await ui.unmount()
})

test('show brings dismissed mail back without putting subjects in the output', async ($, on) => {
  const world = stubWorld(on)
  await start($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: 'dismiss' })
  expect(await ui.find({ type: 'Text', text: /Bump the shared flake input/ })).toBeUndefined()

  const ran = await $.command.run({
    command: 'agent-dms-notify',
    args: 'show',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  expect(world.calls).toContainEqual(['agent-dms', 'list', '--json'])
  expect(ran.text).toBe('Listed 2 message(s) above the prompt, 1 unread. Show read toggles the 1 read.')
  expect(await ui.find({ type: 'Text', text: /Bump the shared flake input/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Already read/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Unread DMs \(1\)$/ })).toBeDefined()

  await ui.press({ key: 'toggle-read' })
  expect(await ui.find({ type: 'Text', text: /Already read/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^●$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^○$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^DMs \(1 unread\)$/ })).toBeDefined()
  await ui.unmount()

  const withRepo = await $.command.run({
    command: 'agent-dms-notify',
    args: 'show --repo',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  expect(withRepo.text).toContain('Usage:')
})

test('show with nothing unread turns read mail on so the row is visible', async ($, on) => {
  const world = stubWorld(on)
  world.check = () => ({ enabled: true, unread_count: 0, new: [], checked_at: null, stale: false })
  world.inbox = world.inbox.map(m => ({ ...m, unread: false }))
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /engine band/ })).toBeDefined()
  await $.command.run({
    command: 'agent-dms-notify',
    args: 'show',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  expect(await ui.findAll({ type: 'Text', text: /^○$/ })).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: /^DMs \(0 unread\)$/ })).toBeDefined()
  await ui.unmount()
})

test('every timer tick fetches live from the server', async ($, on) => {
  const world = stubWorld(on)
  await start($)
  world.calls = []

  await world.clock.advance(60_000)
  await world.clock.advance(60_000)
  const tick = [
    ['agent-dms', 'check', '--session', SESSION, '--json', '--refresh'],
    ['agent-dms', 'list', '--unread', '--json'],
  ]
  expect(world.calls).toEqual([...tick, ...tick])
})

test('a tick flips the dot of mail read elsewhere', async ($, on) => {
  const world = stubWorld(on)
  await start($)
  await $.command.run({
    command: 'agent-dms-notify',
    args: 'show',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: 'toggle-read' })
  expect(await ui.findAll({ type: 'Text', text: /^●$/ })).toHaveLength(1)

  world.check = () => ({ enabled: true, unread_count: 0, new: [], checked_at: null, stale: false })
  world.inbox = world.inbox.map(m => ({ ...m, unread: false }))
  await world.clock.advance(60_000)
  expect(await ui.findAll({ type: 'Text', text: /^●$/ })).toHaveLength(0)
  expect(await ui.findAll({ type: 'Text', text: /^○$/ })).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: /^DMs \(0 unread\)$/ })).toBeDefined()
  await ui.unmount()
})

test('newest mail is listed first and the header names what is shown', async ($, on) => {
  const world = stubWorld(on)
  const older = { ...MAIL, id: 'uaaaaao', subject: 'Older subject', date: '2026-11-06T09:00:00Z' }
  const newer = { ...MAIL, id: 'uaaaaan', subject: 'Newer subject', date: '2026-11-08T09:00:00Z' }
  world.check = () => ({ enabled: true, unread_count: 2, new: [older, newer], checked_at: null, stale: false })
  world.inbox = [older, newer].map(m => ({ ...m, unread: true, tag: '' }))
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  const subjects = (await ui.findAll({ type: 'Text', text: /^(Newer|Older) subject$/ })).map(t => t.text)
  expect(subjects).toEqual(['Newer subject', 'Older subject'])
  expect(await ui.find({ type: 'Text', text: /^Unread DMs \(2\)$/ })).toBeDefined()

  await ui.press({ key: 'toggle-read' })
  expect(await ui.find({ type: 'Text', text: /^DMs \(2 unread\)$/ })).toBeDefined()
  await ui.unmount()
})

test('a checkout without .agent-dms.yml never runs agent-dms', async ($, on) => {
  const world = stubWorld(on, false)
  await start($)
  expect(world.calls).toEqual([])
})
