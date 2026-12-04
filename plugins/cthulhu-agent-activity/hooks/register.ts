import type { ClassicHookInputs, EngineInterface, Register } from 'claude-code'

const PLUGIN = 'cthulhu-agent-activity'
const POST_TIMEOUT_MS = 2_000
// session.end hooks share a 1.5 second budget.
const END_TIMEOUT_MS = 1_000
const STALE_MS = 7 * 24 * 60 * 60 * 1000
const CLOSED_KEPT = 10
const FAILURES_KEPT = 20
const FAILURES = 'failures'
const RECAP = 'away_summary'

type Task = { ref: string; id: string; title: string }
type Tracked = { next: number; open: Task[]; closed: string[]; touchedAt: number }
type Change = { ref: string; text?: string }
type Changes = { started: { title: string; text?: string }[]; updated: Change[]; finished: Change[]; dropped: Change[] }
type Failure = { at: string; event: string; status: number; detail?: string }
type Event = Record<string, unknown> & { event: string }
type StopInput = ClassicHookInputs['Stop']

const config = { url: '', key: undefined as string | undefined }
const session = { isKeyRejected: false, isChecking: false }

const sessionKey = (id: string) => `session:${id}`

const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const iso = async ($: EngineInterface) => new Date(await $.clock.now()).toISOString()

const canSend = () => !session.isKeyRejected && config.key !== undefined

async function recordFailure($: EngineInterface, failure: Omit<Failure, 'at'>) {
  const old = ((await $.store.get(FAILURES)) as Failure[] | undefined) ?? []
  await $.store.set(FAILURES, [...old, { at: await iso($), ...failure }].slice(-FAILURES_KEPT))
}

async function post($: EngineInterface, event: Event, timeoutMs: number) {
  const sent = $.http
    .fetch(config.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(event),
    })
    .then(r => (r.ok ? { status: r.status } : { status: r.status, detail: r.text.slice(0, 300) }))
    .catch(error => ({ status: 0, detail: describe(error) }))
  const timedOut = $.clock.sleep(timeoutMs).then(() => ({ status: 0, detail: `no answer within ${timeoutMs} ms` }))
  return Promise.race([sent, timedOut])
}

// Without a spool, a failed event is dropped and only recorded in the store.
async function send($: EngineInterface, event: Event, timeoutMs = POST_TIMEOUT_MS) {
  if (!canSend()) return
  const r = await post($, event, timeoutMs)
  if (r.status === 200) return
  if (r.status === 401 || r.status === 403) {
    session.isKeyRejected = true
    $.ui.log(`${PLUGIN}: cthulhu refused the API key (${r.status}), so nothing more is sent until the key changes.`)
  }
  await recordFailure($, { event: event.event, ...r })
}

async function base($: EngineInterface, event: string, sessionId: string): Promise<Event> {
  const repo = await $.session.repo()
  return {
    event_id: crypto.randomUUID(),
    happened_at: await iso($),
    event,
    session_id: sessionId,
    agent_name: 'claude-code',
    agent_version: (await $.session.version()).version,
    model: await $.session.model(),
    working_directory: await $.session.cwd(),
    ...(repo && { repository: repo.remote ?? repo.root }),
  }
}

const load = async ($: EngineInterface, sessionId: string) =>
  (await $.store.get(sessionKey(sessionId))) as Tracked | undefined

async function save($: EngineInterface, sessionId: string, tracked: Tracked) {
  await $.store.set(sessionKey(sessionId), { ...tracked, touchedAt: await $.clock.now() })
}

// A resumed session finds its tasks in the store and is not announced again.
async function begin($: EngineInterface, sessionId: string, metadata: Record<string, unknown>) {
  const stored = await load($, sessionId)
  if (stored) return stored
  const tracked: Tracked = { next: 1, open: [], closed: [], touchedAt: 0 }
  await save($, sessionId, tracked)
  await send($, { ...(await base($, 'session-start', sessionId)), metadata })
  return tracked
}

// Sessions killed before session.end would otherwise keep their keys forever.
async function prune($: EngineInterface) {
  const cutoff = (await $.clock.now()) - STALE_MS
  for (const k of await $.store.keys()) {
    if (!k.startsWith('session:')) continue
    const tracked = (await $.store.get(k)) as Tracked | undefined
    if (!tracked || tracked.touchedAt < cutoff) await $.store.delete(k)
  }
}

function taskPrompt(tracked: Tracked) {
  return [
    'This is an automated check for an activity log, not a message from the user. Do not use tools.',
    'You keep a log of the units of work in this session. Compare the open tasks below with the conversation and report only what changed since they were last updated.',
    'started: a distinct new piece of work began; give a title under 12 words naming the work.',
    'updated: an open task changed meaningfully, such as a new approach, a blocker or a partial result; ordinary progress is not an update.',
    'finished: an open task was completed. dropped: an open task was abandoned or replaced.',
    'Several tasks can be open at once. Leave a task open while it is still going or paused. Do not restart a recently closed task.',
    'Each text is one sentence under 30 words. Describe the work, not the conversation. Do not quote or paraphrase the user\'s messages.',
    'If nothing changed, return empty lists. Reply with one JSON object only, no prose:',
    '{"started":[{"title":"...","text":"..."}],"updated":[{"ref":"t1","text":"..."}],"finished":[{"ref":"t1","text":"..."}],"dropped":[{"ref":"t1","text":"..."}]}',
    `Open tasks: ${JSON.stringify(tracked.open.map(t => ({ ref: t.ref, title: t.title })))}`,
    `Recently closed: ${JSON.stringify(tracked.closed)}`,
  ].join('\n')
}

function parseChanges(reply: string): Changes {
  const parsed: unknown = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('reply is not a JSON object')
  const items = (name: string, required: string) => {
    const list = (parsed as Record<string, unknown>)[name] ?? []
    if (!Array.isArray(list)) throw new Error(`${name} is not an array`)
    return list.map((item: unknown) => {
      const o = item as Record<string, unknown> | null
      if (typeof o?.[required] !== 'string') throw new Error(`${name} item has no string ${required}`)
      if (o.text !== undefined && typeof o.text !== 'string') throw new Error(`${name} item text is not a string`)
      return o as Record<string, string | undefined>
    })
  }
  const change = (o: Record<string, string | undefined>) => ({ ref: o.ref as string, text: o.text })
  return {
    started: items('started', 'title').map(o => ({ title: o.title as string, text: o.text })),
    updated: items('updated', 'ref').map(change),
    finished: items('finished', 'ref').map(change),
    dropped: items('dropped', 'ref').map(change),
  }
}

async function lastRecord($: EngineInterface, transcript: string, type: string) {
  const ran = await $.process.run(['grep', '-h', `"type":"${type}"`, transcript])
  const last = ran.stdout.trim().split('\n').at(-1)
  return last ? JSON.parse(last) : undefined
}

// The engine keeps writing ai-title records after a /rename, so a custom title must win regardless of order.
async function latestTitle($: EngineInterface, transcript: string) {
  const custom = await lastRecord($, transcript, 'custom-title')
  if (custom) return custom.customTitle as string
  return (await lastRecord($, transcript, 'ai-title'))?.aiTitle as string | undefined
}

async function check($: EngineInterface, e: StopInput) {
  const tracked = await begin($, e.session_id, { permission_mode: e.permission_mode, transcript_path: e.transcript_path })
  const started = await $.clock.now()
  const fork = await $.model.fork({ prompt: taskPrompt(tracked) })
  const ms = (await $.clock.now()) - started
  if (!fork.isAnswered) {
    if (fork.reason !== 'nothing-to-fork') await recordFailure($, { event: 'task-check', status: 0, detail: fork.reason })
    return
  }
  let changes: Changes
  try {
    changes = parseChanges(fork.text)
  } catch (error) {
    await recordFailure($, { event: 'task-check', status: 0, detail: `${describe(error)}: ${fork.text.slice(0, 300)}` })
    return
  }

  const title = await latestTitle($, e.transcript_path)
  const metadata = {
    ...(title && { session_title: title }),
    permission_mode: e.permission_mode,
    task_check: { ms, usage: fork.usage },
  }
  const event = async (kind: string, task: Task, text: string | undefined): Promise<Event> => ({
    ...(await base($, kind, e.session_id)),
    task_id: task.id,
    title: task.title,
    ...(text && { text }),
    metadata,
  })

  const events: Event[] = []
  for (const s of changes.started) {
    const task = { ref: `t${tracked.next++}`, id: crypto.randomUUID(), title: s.title }
    tracked.open.push(task)
    events.push(await event('task-started', task, s.text))
  }
  const closing: [string, Change[]][] = [
    ['task-updated', changes.updated],
    ['task-finished', changes.finished],
    ['task-dropped', changes.dropped],
  ]
  for (const [kind, list] of closing) {
    for (const c of list) {
      const task = tracked.open.find(t => t.ref === c.ref)
      if (!task) continue
      events.push(await event(kind, task, c.text))
      if (kind === 'task-updated') continue
      tracked.open = tracked.open.filter(t => t !== task)
      tracked.closed = [...tracked.closed, task.title].slice(-CLOSED_KEPT)
    }
  }
  await save($, e.session_id, tracked)
  for (const ev of events) await send($, ev)
}

export const register: Register = (on, options) => {
  config.url = String(options.url)
  config.key = typeof options.api_key === 'string' ? options.api_key.trim() || undefined : undefined

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if (config.key === undefined) {
      $.ui.log(`${PLUGIN}: no API key is set, so no activity is sent. Set "cthulhu API key" in /config.`)
    }
    return result
  })

  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    // A compaction keeps the session going under the same id.
    if (e.agent_id || e.source === 'compact' || !canSend()) return result
    void (async () => {
      try {
        await prune($)
        await begin($, e.session_id, {
          source: e.source,
          permission_mode: e.permission_mode,
          transcript_path: e.transcript_path,
          ...(e.session_title && { session_title: e.session_title }),
        })
      } catch (error) {
        await recordFailure($, { event: 'session-start', status: 0, detail: describe(error) })
      }
    })()
    return result
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    const isResting = !e.agent_id && !e.background_tasks?.length && !e.session_crons?.length
    if (!isResting || session.isChecking || !canSend()) return result
    session.isChecking = true
    // The fork outlives this hook's budget, so it runs unawaited.
    void check($, e)
      .catch(error => recordFailure($, { event: 'task-check', status: 0, detail: describe(error) }))
      .finally(() => {
        session.isChecking = false
      })
    return result
  })

  // Claude Code's own recap of the session, written after the person has been away.
  on('session.append', async ($, e, next) => {
    const result = await next(e)
    const { type, name, content } = e.message
    if (e.agentId || type !== 'system' || name !== RECAP || !canSend()) return result
    const text = content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n').trim()
    if (!text) return result
    void (async () => {
      const sessionId = await $.session.id()
      await send($, { ...(await base($, 'session-recap', sessionId)), text })
    })().catch(error => recordFailure($, { event: 'session-recap', status: 0, detail: describe(error) }))
    return result
  })

  on('session.end', async ($, e, next) => {
    if (canSend() && (await load($, e.sessionId))) {
      await send($, { ...(await base($, 'session-end', e.sessionId)), metadata: { reason: e.reason } }, END_TIMEOUT_MS)
      await $.store.delete(sessionKey(e.sessionId))
    }
    return next(e)
  })
}
