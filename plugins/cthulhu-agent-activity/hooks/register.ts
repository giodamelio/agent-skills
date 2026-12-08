import type { ClassicHookInputs, EngineInterface, ModelUsage, Register, SessionMessage } from 'claude-code'

const PLUGIN = 'cthulhu-agent-activity'
const POST_TIMEOUT_MS = 2_000
// session.end hooks share a 1.5 second budget.
const END_TIMEOUT_MS = 1_000
const STALE_MS = 7 * 24 * 60 * 60 * 1000
const CLOSED_KEPT = 10
const FAILURES_KEPT = 20
const FAILURES = 'failures'
const RECAP = 'away_summary'
const USAGE = 'task_check_usage'
const CHECK_MODEL = 'haiku'
const CHECK_TIMEOUT_MS = 30_000
const CHECK_MAX_TOKENS = 600
// Caps keep each check's size fixed however long the conversation grows.
const REQUEST_CHARS = 1_500
const TEXT_CHARS = 600
const REPLY_CHARS = 2_000
const TOOLS_SHOWN = 40
const NOTES_SHOWN = 8
const TOOL_INPUT_CHARS = 120

type Task = { ref: string; id: string; title: string }
type Tracked = { next: number; open: Task[]; closed: string[]; touchedAt: number }
type Change = { ref: string; text?: string }
type Started = { title: string; text?: string; finished?: boolean; finished_text?: string }
type Changes = { started: Started[]; updated: Change[]; finished: Change[]; dropped: Change[] }
type Failure = { at: string; event: string; status: number; detail?: string }
type Event = Record<string, unknown> & { event: string }
type StopInput = ClassicHookInputs['Stop']
type Usage = { checks: number; input_tokens: number; output_tokens: number; since: string }

const config = { url: '', key: undefined as string | undefined }
const session = { isKeyRejected: false, isChecking: false, isSyncingTitle: false }

const sessionKey = (id: string) => `session:${id}`
const TITLE_PREFIX = 'title:'
const TODOS_PREFIX = 'todos:'
// Kept apart from the session record, which a running task check may overwrite.
const titleKey = (id: string) => `${TITLE_PREFIX}${id}`
const todosKey = (id: string) => `${TODOS_PREFIX}${id}`
const TODO_COMMAND = /\bcth-agent\s+todo\s+(claim|review|done|scrap|reopen)\s+#?(\d+)\b/g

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
    .then(r => (r.ok ? { status: r.status, body: r.text } : { status: r.status, detail: r.text.slice(0, 300) }))
    .catch(error => ({ status: 0, detail: describe(error) }))
  const timedOut = $.clock.sleep(timeoutMs).then(() => ({ status: 0, detail: `no answer within ${timeoutMs} ms` }))
  return Promise.race([sent, timedOut])
}

// Without a spool, a failed event is dropped and only recorded in the store.
async function send($: EngineInterface, event: Event, timeoutMs = POST_TIMEOUT_MS) {
  if (!canSend()) return
  const r = await post($, event, timeoutMs)
  if (r.status === 200) {
    if (event.links && 'body' in r && r.body !== undefined) await checkLinks($, event, r.body)
    return
  }
  if (r.status === 401 || r.status === 403) {
    session.isKeyRejected = true
    $.ui.log(`${PLUGIN}: cthulhu refused the API key (${r.status}), so nothing more is sent until the key changes.`)
  }
  await recordFailure($, { event: event.event, ...r })
}

// The server stores the event anyway and lists the links it could not use.
async function checkLinks($: EngineInterface, event: Event, body: string) {
  let unresolved: unknown
  try {
    unresolved = (JSON.parse(body) as Record<string, unknown> | null)?.unresolved_links
  } catch (error) {
    await recordFailure($, { event: event.event, status: 200, detail: `${describe(error)}: ${body.slice(0, 300)}` })
    return
  }
  if (Array.isArray(unresolved) && unresolved.length) {
    await recordFailure($, { event: event.event, status: 200, detail: `unresolved_links: ${JSON.stringify(unresolved).slice(0, 300)}` })
  }
}

const claimed = async ($: EngineInterface, sessionId: string) =>
  ((await $.store.get(todosKey(sessionId))) as number[] | undefined) ?? []

async function base($: EngineInterface, event: string, sessionId: string): Promise<Event> {
  const repo = await $.session.repo()
  const todos = await claimed($, sessionId)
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
    ...(todos.length > 0 && { links: todos.map(n => ({ target: `#${n}`, relation: 'worked-on' })) }),
  }
}

// Claiming a todo with cth-agent ties the session's events to it until a review, done, scrap or reopen hands it back.
async function trackTodos($: EngineInterface, sessionId: string, matches: RegExpMatchArray[]) {
  const claims: number[] = []
  let todos = await claimed($, sessionId)
  for (const [, verb, n] of matches) {
    const todo = Number(n)
    if (verb !== 'claim') {
      todos = todos.filter(t => t !== todo)
    } else if (!todos.includes(todo)) {
      todos = [...todos, todo]
      claims.push(todo)
    }
  }
  if (todos.length) await $.store.set(todosKey(sessionId), todos)
  else await $.store.delete(todosKey(sessionId))
  return claims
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
    const prefix = [TITLE_PREFIX, TODOS_PREFIX].find(p => k.startsWith(p))
    if (prefix) {
      if (!(await load($, k.slice(prefix.length)))) await $.store.delete(k)
      continue
    }
    if (!k.startsWith('session:')) continue
    const tracked = (await $.store.get(k)) as Tracked | undefined
    if (!tracked || tracked.touchedAt < cutoff) await $.store.delete(k)
  }
}

const CHECK_RULES = [
  'You keep an activity log of the units of work in a coding agent session. You see only the latest turn, so the open tasks are your memory of everything before it.',
  'Compare the open tasks with the latest turn and report only what changed.',
  'started: a distinct new piece of work began; give a title under 12 words naming the work.',
  'updated: an open task changed meaningfully, such as a new approach, a blocker or a partial result; ordinary progress is not an update.',
  'finished: an open task was completed. dropped: an open task was abandoned or replaced.',
  'A task that both began and was completed in the latest turn goes in started with "finished": true and a finished_text; otherwise leave it open and finish it by ref in a later turn.',
  'Several tasks can be open at once. Leave a task open while it is still going or paused. Do not restart a recently closed task. A quick question or small talk is not a task.',
  'Each text is one sentence under 30 words. Describe the work, not the conversation. Do not quote or paraphrase the user\'s request.',
  'If nothing changed, return empty lists. Reply with one JSON object only, no prose:',
  '{"started":[{"title":"...","text":"...","finished":false,"finished_text":"..."}],"updated":[{"ref":"t1","text":"..."}],"finished":[{"ref":"t1","text":"..."}],"dropped":[{"ref":"t1","text":"..."}]}',
].join('\n')

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

const TOOL_DETAIL_KEYS = ['description', 'file_path', 'command', 'pattern', 'url', 'query', 'skill']

function toolLine(tool: string, input: Record<string, unknown>) {
  const detail = TOOL_DETAIL_KEYS.map(k => input[k]).find(v => typeof v === 'string') as string | undefined
  return detail ? `${tool}: ${clip(detail.replace(/\s+/g, ' '), TOOL_INPUT_CHARS)}` : tool
}

// The latest turn runs from the last prompt the person typed; tool results come back as user messages too.
function lastTurn(messages: readonly SessionMessage[], reply: string | undefined) {
  const start = messages.findLastIndex(m => m.role === 'user' && m.text.trim() !== '' && !m.toolResults?.length)
  const replies = messages.slice(start + 1).filter(m => m.role === 'assistant')
  const texts = replies.map(m => m.text.trim()).filter(Boolean)
  const tools = replies.flatMap(m => m.toolUses.map(u => toolLine(u.tool, u.input)))
  const final = reply?.trim() || texts.at(-1) || ''
  return [
    `Request: ${clip(start >= 0 ? (messages[start]?.text ?? '').trim() : '', REQUEST_CHARS)}`,
    `Tools used (${tools.length}): ${tools.length ? '\n' + tools.slice(-TOOLS_SHOWN).map(t => `- ${t}`).join('\n') : 'none'}`,
    `Agent notes along the way: ${texts.slice(0, -1).slice(-NOTES_SHOWN).map(t => clip(t, TEXT_CHARS)).join('\n---\n') || 'none'}`,
    `Final reply: ${clip(final, REPLY_CHARS)}`,
  ].join('\n\n')
}

function checkPrompt(tracked: Tracked, turn: string) {
  return [
    `Open tasks: ${JSON.stringify(tracked.open.map(t => ({ ref: t.ref, title: t.title })))}`,
    `Recently closed: ${JSON.stringify(tracked.closed)}`,
    '<latest_turn>',
    turn,
    '</latest_turn>',
  ].join('\n')
}

async function tally($: EngineInterface, usage: ModelUsage) {
  const old = (await $.store.get(USAGE)) as Usage | undefined
  const total: Usage = old ?? { checks: 0, input_tokens: 0, output_tokens: 0, since: await iso($) }
  await $.store.set(USAGE, {
    ...total,
    checks: total.checks + 1,
    input_tokens: total.input_tokens + usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
    output_tokens: total.output_tokens + usage.output_tokens,
  })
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
    started: items('started', 'title').map(o => {
      const { finished, finished_text } = o as Record<string, unknown>
      if (finished !== undefined && typeof finished !== 'boolean') throw new Error('started item finished is not a boolean')
      if (finished_text !== undefined && typeof finished_text !== 'string') throw new Error('started item finished_text is not a string')
      return { title: o.title as string, text: o.text, finished, finished_text }
    }),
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

// Task events only go out when a check finds work, so the title gets its own event.
async function syncTitle($: EngineInterface, sessionId: string, transcript: string) {
  const title = await latestTitle($, transcript)
  if (!title || title === (await $.store.get(titleKey(sessionId)))) return
  await $.store.set(titleKey(sessionId), title)
  await send($, { ...(await base($, 'session-title', sessionId)), title })
}

async function check($: EngineInterface, e: StopInput) {
  const tracked = await begin($, e.session_id, { permission_mode: e.permission_mode, transcript_path: e.transcript_path })
  const turn = lastTurn(await $.session.messages(), e.last_assistant_message)
  const started = await $.clock.now()
  const reply = await $.model.complete({
    model: CHECK_MODEL,
    system: CHECK_RULES,
    prompt: checkPrompt(tracked, turn),
    maxTokens: CHECK_MAX_TOKENS,
    effort: 'low',
    timeoutMs: CHECK_TIMEOUT_MS,
  })
  const ms = (await $.clock.now()) - started
  await tally($, reply.usage)
  if (!reply.isAnswered) {
    const status = reply.reason === 'api-error' ? (reply.status ?? 0) : 0
    await recordFailure($, { event: 'task-check', status, detail: reply.reason })
    return
  }
  let changes: Changes
  try {
    changes = parseChanges(reply.text)
  } catch (error) {
    await recordFailure($, { event: 'task-check', status: 0, detail: `${describe(error)}: ${reply.text.slice(0, 300)}` })
    return
  }

  const title = await latestTitle($, e.transcript_path)
  const metadata = {
    ...(title && { session_title: title }),
    permission_mode: e.permission_mode,
    task_check: { model: CHECK_MODEL, ms, usage: reply.usage },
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
    events.push(await event('task-started', task, s.text))
    if (s.finished) {
      events.push(await event('task-finished', task, s.finished_text))
      tracked.closed = [...tracked.closed, task.title].slice(-CLOSED_KEPT)
    } else {
      tracked.open.push(task)
    }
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
    if (e.agent_id || !canSend()) return result
    if (!session.isSyncingTitle) {
      session.isSyncingTitle = true
      void syncTitle($, e.session_id, e.transcript_path)
        .catch(error => recordFailure($, { event: 'session-title', status: 0, detail: describe(error) }))
        .finally(() => {
          session.isSyncingTitle = false
        })
    }
    const isResting = !e.background_tasks?.length && !e.session_crons?.length
    if (!isResting || session.isChecking) return result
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
      await $.store.delete(titleKey(e.sessionId))
      await $.store.delete(todosKey(e.sessionId))
    }
    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (!canSend() || result.deny !== undefined || result.isError) return result
    if (result.result.interrupted || result.result.backgroundTaskId) return result
    const matches = [...e.command.matchAll(TODO_COMMAND)]
    if (!matches.length) return result
    try {
      const sessionId = await $.session.id()
      const claims = await trackTodos($, sessionId, matches)
      void (async () => {
        for (const todo of claims) await send($, { ...(await base($, 'todo-claimed', sessionId)), title: `Claimed #${todo}` })
      })().catch(error => recordFailure($, { event: 'todo-claimed', status: 0, detail: describe(error) }))
    } catch (error) {
      await recordFailure($, { event: 'todo-tracking', status: 0, detail: describe(error) })
    }
    return result
  })
}
