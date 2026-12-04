import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const URL = 'https://cthulhu.example/api/ingest/agent-activity'
const SESSION = 'sess-1'
const NOW = Date.parse('2026-12-03T12:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const TRANSCRIPT = '/home/u/.claude/projects/repo/sess-1.jsonl'
const OPTIONS = { options: { api_key: 'secret', url: URL } }
const USAGE = { input_tokens: 5, output_tokens: 40, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 }

type Posted = { url: string; auth: string | undefined; body: Record<string, any> }

type World = {
  posts: Posted[]
  logs: string[]
  status: number
  replies: string[]
  forks: string[]
  titles: string[]
  store: Map<string, unknown>
}

// The test environment has setTimeout at run time, but its declarations leave it out.
declare function setTimeout(fn: () => void, ms: number): unknown

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20))

// Task checks and failure records run unawaited, after the hook that started them has returned.
async function until(condition: () => boolean) {
  while (!condition()) await settle()
}

function stubWorld(on: On, store: Record<string, unknown> = {}): World {
  const world: World = {
    posts: [],
    logs: [],
    status: 200,
    replies: [],
    forks: [],
    titles: [],
    store: new Map(Object.entries(store)),
  }
  mock.clock(on, { now: NOW })
  on('store.get', ($, e) => ({ value: world.store.get(e.key) }))
  on('store.set', ($, e) => {
    world.store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    world.store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...world.store.keys()] }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('classic.Stop', () => ({}))
  on('session.id', () => ({ value: SESSION }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.version', () => ({ value: { version: '2.1.301' } }))
  on('session.repo', () => ({ value: { root: '/repo', remote: 'git@github.com:u/repo.git', internal: false, name: null } }) as never)
  on('ui.log', ($, e) => {
    world.logs.push(String(e.text))
    return { value: undefined }
  })
  on('process.run', () => ({
    value: { exitCode: 0, stdout: world.titles.join('\n'), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('model.fork', ($, e) => {
    world.forks.push(e.prompt)
    const text = world.replies.shift() ?? '{}'
    return { value: { isAnswered: true, text, usage: USAGE } }
  })
  on('http.fetch', ($, e) => {
    const headers = (e.init?.headers ?? {}) as Record<string, string>
    world.posts.push({ url: e.url, auth: headers.authorization, body: JSON.parse(String(e.init?.body)) })
    const ok = world.status === 200
    return { value: { status: world.status, ok, headers: {}, text: ok ? '{"id":"x"}' : 'refused' } }
  })
  return world
}

async function start($: Engine, source: 'startup' | 'resume' | 'clear' | 'compact' = 'startup') {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.classic.SessionStart({ source, session_id: SESSION, transcript_path: TRANSCRIPT, permission_mode: 'default' })
}

const stop = ($: Engine, extra: Record<string, unknown> = {}) =>
  $.classic.Stop({ stop_hook_active: false, session_id: SESSION, transcript_path: TRANSCRIPT, permission_mode: 'default', ...extra } as never)

// A stop that lands while the previous check is still sending is skipped, as in a session.
async function check($: Engine, world: World, reply: string) {
  const forks = world.forks.length
  world.replies = [reply]
  while (world.forks.length === forks) {
    await stop($)
    await settle()
  }
}

test('a session posts start, its tasks and end with the key and the repo', OPTIONS, async ($, on) => {
  const world = stubWorld(on)
  await start($)
  await until(() => world.posts.length === 1)
  const [first] = world.posts
  expect(first?.url).toBe(URL)
  expect(first?.auth).toBe('Bearer secret')
  expect(first?.body).toMatchObject({
    event: 'session-start',
    session_id: SESSION,
    agent_name: 'claude-code',
    agent_version: '2.1.301',
    model: 'claude-opus-5-5',
    working_directory: '/repo',
    repository: 'git@github.com:u/repo.git',
    metadata: { source: 'startup', permission_mode: 'default', transcript_path: TRANSCRIPT },
  })

  world.titles = ['{"type":"ai-title","aiTitle":"Auto title"}', '{"type":"custom-title","customTitle":"Mine"}']
  await check($, world, '```json\n{"started":[{"title":"Build the plugin","text":"Moving the probe into the repo."}]}\n```')
  await until(() => world.posts.length === 2)
  const started = world.posts[1]?.body
  expect(started).toMatchObject({
    event: 'task-started',
    title: 'Build the plugin',
    text: 'Moving the probe into the repo.',
    metadata: { session_title: 'Mine', task_check: { usage: USAGE } },
  })

  await check($, world, JSON.stringify({ finished: [{ ref: 't1', text: 'Done.' }] }))
  await until(() => world.posts.length === 3)
  expect(world.forks[1]).toContain('Open tasks: [{"ref":"t1","title":"Build the plugin"}]')
  expect(world.posts[2]?.body).toMatchObject({ event: 'task-finished', task_id: started?.task_id })

  await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION, resume: { id: SESSION } })
  expect(world.posts[3]?.body).toMatchObject({ event: 'session-end', metadata: { reason: 'prompt_input_exit' } })
  expect(world.store.has(`session:${SESSION}`)).toBe(false)
  for (const p of world.posts) expect(p.body.event_id).toMatch(/^[0-9a-f-]{36}$/)
})

test('a resumed session keeps its open tasks and is not announced again', OPTIONS, async ($, on) => {
  const stored = { [`session:${SESSION}`]: { next: 2, open: [{ ref: 't1', id: 'task-1', title: 'Old task' }], closed: [], touchedAt: NOW } }
  const world = stubWorld(on, stored)
  await start($, 'resume')
  await check($, world, JSON.stringify({ updated: [{ ref: 't1', text: 'Picked back up.' }] }))
  await until(() => world.posts.length === 1)
  expect(world.posts.map(p => p.body.event)).toEqual(['task-updated'])
  expect(world.posts[0]?.body.task_id).toBe('task-1')
})

test('stale sessions are pruned from the store at start', OPTIONS, async ($, on) => {
  const world = stubWorld(on, { 'session:dead': { next: 1, open: [], closed: [], touchedAt: NOW - 30 * DAY_MS } })
  await start($)
  await until(() => world.posts.length === 1)
  expect(world.store.has('session:dead')).toBe(false)
  expect(world.store.has(`session:${SESSION}`)).toBe(true)
})

test('no check runs while background work is still going or in a subagent', OPTIONS, async ($, on) => {
  const world = stubWorld(on)
  await start($)
  await until(() => world.posts.length === 1)
  await stop($, { background_tasks: [{ type: 'shell', status: 'running' }] })
  await stop($, { agent_id: 'agent-1' })
  await settle()
  expect(world.forks).toEqual([])
})

test('a rejected key stops all further posts and says so once', OPTIONS, async ($, on) => {
  const world = stubWorld(on)
  world.status = 401
  await start($)
  await until(() => world.store.has('failures'))
  await stop($)
  await $.session.end({ reason: 'other', sessionId: SESSION, resume: { id: SESSION } })
  await settle()
  expect(world.posts).toHaveLength(1)
  expect(world.forks).toEqual([])
  expect(world.logs.filter(l => l.includes('refused the API key'))).toHaveLength(1)
  expect(world.store.get('failures')).toMatchObject([{ event: 'session-start', status: 401, detail: 'refused' }])
})

test('without a key nothing is sent and the session is told why', async ($, on) => {
  const world = stubWorld(on)
  await start($)
  await stop($)
  await settle()
  expect(world.posts).toEqual([])
  expect(world.forks).toEqual([])
  expect(world.logs.some(l => l.includes('no API key is set'))).toBe(true)
})

test('a recap is posted as written, and other notices are not', OPTIONS, async ($, on) => {
  const world = stubWorld(on)
  await start($)
  await until(() => world.posts.length === 1)
  const notice = (name: string, text: string, agentId?: string) =>
    $.session.append({
      message: { type: 'system', name, content: [{ type: 'text', text }] },
      door: 'notice',
      origin: { kind: 'engine' },
      uuid: crypto.randomUUID(),
      ...(agentId && { agentId }),
    } as never)

  await notice('compact_boundary', 'Compacted.')
  await notice('away_summary', 'A subagent recap.', 'agent-1')
  await notice('away_summary', 'We are building the cthulhu plugin; tests pass.')
  await until(() => world.posts.length === 2)
  await settle()
  expect(world.posts).toHaveLength(2)
  expect(world.posts[1]?.body).toMatchObject({
    event: 'session-recap',
    session_id: SESSION,
    text: 'We are building the cthulhu plugin; tests pass.',
  })
})

test('an unparseable reply is recorded and sends nothing', OPTIONS, async ($, on) => {
  const world = stubWorld(on)
  await start($)
  await until(() => world.posts.length === 1)
  await check($, world, 'Sure, here is what changed.')
  await until(() => world.store.has('failures'))
  expect(world.posts).toHaveLength(1)
  expect(world.store.get('failures')).toMatchObject([{ event: 'task-check', status: 0 }])
})
