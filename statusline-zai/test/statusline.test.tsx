import type { On, TurnStepChunk, TurnStepResult, TurnStepServerToolUse, TurnUsage } from 'claude-code'
import type { Engine, MockClock, Mounted } from 'claude-code/testing'
import { describe, expect, mock, test } from 'claude-code/testing'

import { bar, clockText, colorForPct, columns, displayName, fmtK, modelLabel, resetText, speedOf } from '../hooks/figures'
import type { Account } from '../types'
import {
  accountLimitState,
  appliesTo,
  findPoolAccount,
  formatZaiTable,
  hasReset,
  isZai,
  keyIdOf,
  parseZaiPool,
  pickStickyAccount,
  poolPick,
  quotaFromZai,
  zaiOf,
} from '../hooks/quota'

const ZAI = 'https://open.bigmodel.cn/api/anthropic'
const QUOTA = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit'
const FIVE_AT = Date.parse('2026-10-15T12:00:00Z')
const WEEK_AT = Date.parse('2026-10-19T12:00:00Z')

const USAGE: TurnUsage = {
  input_tokens: 2,
  output_tokens: 300,
  cache_read_input_tokens: 90_000,
  cache_creation_input_tokens: 0,
  model: 'glm-5.4',
}

/** zai's answer for a credit plan: a tenth of the rolling five hours used, less than a third of the week. */
const REPORT = {
  code: 200,
  msg: 'Operation successful',
  data: {
    limits: [
      { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12_000, currentValue: 1_200, remaining: 10_800, percentage: 10, nextResetTime: FIVE_AT },
      { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 60_000, currentValue: 18_000, remaining: 42_000, percentage: 30, nextResetTime: WEEK_AT },
    ],
    level: 'pro',
  },
  success: true,
}

/** What the engine beneath the plugin answers; a test changes it as it goes. */
type World = {
  clock: MockClock
  asked: { url: string; headers: Record<string, string> }[]
  sessionId: string
  model: string
  context: { tokens?: number; window: number }
  zai: 'up' | 'failing' | 'down'
  report: unknown
  /** The next main-loop turn's id, minted when a prompt enters. */
  nextTurn: string
  /** Milliseconds before each chunk of a response: its first, its text, its stop. */
  gaps: [number, number, number]
  stopReason: TurnStepResult['stopReason']
  usage: TurnUsage
  serverToolUses?: TurnStepServerToolUse[]
}

// The engine beneath the plugin: a zai session on GLM whose last response was
// answered over 85k of a 200k window, zai answering as `REPORT`, and a response
// that opens 800 ms after its request, thinks for a second showing no text, then
// writes for a second. (A test cannot make up the engine's own chunks, which
// open a real response; an empty thinking chunk stands in for them.)
function engine(
  $: Engine,
  on: On,
  given: Partial<Omit<World, 'clock' | 'asked'>> & { env?: Record<string, string> } = {},
): World {
  const { env = { ANTHROPIC_BASE_URL: ZAI, ANTHROPIC_AUTH_TOKEN: 'tok' }, ...rest } = given
  const w: World = {
    clock: mock.clock(on, { now: 1_000 }),
    asked: [],
    sessionId: 's-1',
    model: 'glm-5.4[1m]',
    context: { tokens: 85_000, window: 200_000 },
    zai: 'up',
    report: REPORT,
    nextTurn: 'u-1',
    gaps: [800, 1_000, 1_000],
    stopReason: 'end_turn',
    usage: USAGE,
    ...rest,
  }
  mock.env(on, env)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: w.sessionId }))
  on('session.model', () => ({ value: w.model }))
  on('session.usage', () => ({ value: { startedAt: 0, context: w.context, rateLimits: [] } }))
  on('http.fetch', (_, e) => {
    w.asked.push({ url: e.url, headers: { ...e.init?.headers } })
    if (w.zai === 'down') return { deny: 'connection refused' }
    if (w.zai === 'failing') return { value: { status: 502, ok: false, headers: {}, text: 'bad gateway' } }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(w.report) } }
  })
  // A prompt enters and its turn starts before `next` resolves, as the engine's do.
  on('prompt.submit', async (_, e) => {
    await $.turn.start({ text: e.text, turnId: w.nextTurn })
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.hint}</Text>
  })
  on('turn.step', async function* (_, e): AsyncGenerator<TurnStepChunk, TurnStepResult> {
    const [toFirst, toText, toStop] = w.gaps
    await w.clock.sleep(toFirst)
    yield { kind: 'thinking', index: 0, text: '' }
    await w.clock.sleep(toText)
    yield { kind: 'text', index: 1, text: 'done' }
    await w.clock.sleep(toStop)
    yield { kind: 'stop', stopReason: w.stopReason, usage: w.usage }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'done',
      toolUses: [],
      stopReason: w.stopReason,
      usage: w.usage,
      ...(w.serverToolUses ? { serverToolUses: w.serverToolUses } : {}),
    }
  })
  return w
}

/** One model request through the plugin, the clock moved through the response. */
async function step($: Engine, w: World, input: { turnId?: string; agentId?: string } = {}) {
  const run = (async () => {
    for await (const _ of $.turn.step({ turnId: 'u-1', index: 0, model: w.model, messageCount: 1, ...input })) {
    }
  })()
  for (const ms of w.gaps) await w.clock.advance(ms)
  await run
}

/** A prompt as `origin` sends it, and its turn's one request. */
async function turn($: Engine, w: World, origin: { kind: 'composer' } | { kind: 'plugin'; name: string }, turnId: string) {
  w.nextTurn = turnId
  await $.prompt.submit({ text: `prompt of ${turnId}`, origin, wait: false })
  await step($, w, { turnId })
}

const HINT = {
  plugin: 'statusline-zai',
  surface: 'terminal',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  viewport: { columns: 140, rows: 40 },
} as const

const START = { cwd: '/w', surface: 'terminal', isInteractive: true } as const

type Drawing = Mounted<'terminal', 'PromptHint'>
type Drawn = string | { type: string; props?: Record<string, unknown>; children?: Drawn[] }

const textOf = (node: Drawn): string => (typeof node === 'string' ? node : (node.children ?? []).map(textOf).join(''))

/** The drawing's rows top to bottom, the status line then the hint line: each
 *  row's text, and what a row wider than the terminal does. */
async function lines(ui: Drawing) {
  const box = await ui.find({ type: 'Box' })
  return ((box?.children ?? []) as Drawn[]).map(row => ({
    text: textOf(row),
    wrap: typeof row === 'string' ? undefined : row.props?.wrap,
  }))
}

const rows = async (ui: Drawing) => (await lines(ui)).map(row => row.text)
const firstRow = async (ui: Drawing) => (await rows(ui))[0]

test('draws one line: model, context, the plan quota, speed, the hint beside it', async ($, on) => {
  const w = engine($, on)
  await $.session.start(START)
  await w.clock.settle()
  // Nothing is asked before the line is drawn.
  expect(w.asked).toEqual([])

  const ui = await $.ui.mount(HINT)
  await step($, w)
  // The key goes to zai bare, not as a Bearer token.
  expect(w.asked).toEqual([
    {
      url: QUOTA,
      headers: { Accept: 'application/json', 'Accept-Language': 'en-US,en', 'Content-Type': 'application/json', Authorization: 'tok' },
    },
  ])
  const drawn = await rows(ui)
  expect(drawn).toHaveLength(2)
  // 300 tokens over the 2 s from the first event: thinking time is not latency.
  expect(drawn[0]).toMatch(/^glm-5\.4\[1m\] CTX ██░░░ 43% · 5H █░░░░ 10% \d\d-\d\d · 7D ██░░░ 30% \d\d-\d\d · TPS 150 TTFT 0\.8s$/)
  expect(drawn[1]).toBe('? for shortcuts')
  // A row too narrow for the whole line cuts it at the edge.
  expect((await lines(ui))[0]!.wrap).toBe('truncate-end')
  await ui.unmount()
})

test("leaves a subagent's requests out of the speed", async ($, on) => {
  const w = engine($, on)
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await step($, w, { agentId: 'a-1' })
  expect(await firstRow(ui)).toMatch(/TPS --$/)
  await ui.unmount()
})

test('starts speed over at /clear and at /resume', async ($, on) => {
  const w = engine($, on)
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  for (const reason of ['clear', 'resume'] as const) {
    await step($, w)
    expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)
    // The session id is left as it was: the reset alone clears them.
    await $.session.end({ reason, sessionId: w.sessionId, resume: { id: w.sessionId } })
    expect(await firstRow(ui)).toMatch(/TPS --$/)
  }
  await ui.unmount()
})

test('counts only the session the process now runs, however its id changed', async ($, on) => {
  const w = engine($, on)
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)

  // Another session took its place, with no session.end heard.
  w.sessionId = 's-2'
  await ui.redraw()
  expect(await firstRow(ui)).toMatch(/TPS --$/)

  // Its first request is cold, and slower: nothing of s-1's is mixed in.
  w.usage = { ...USAGE, cache_read_input_tokens: 0, cache_creation_input_tokens: 90_000 }
  w.gaps = [800, 1_000, 3_000]
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS 75 TTFT 0\.8s$/)
  await ui.unmount()
})

test("keeps a plugin's own turns out of the speed", async ($, on) => {
  const w = engine($, on, {
    usage: { ...USAGE, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 30_000, input_tokens: 10_000 },
  })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await turn($, w, { kind: 'composer' }, 'u-1')
  expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)

  // A keepalive: all cache read, and slow. Any plugin's, by origin.
  w.usage = { ...USAGE, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0, input_tokens: 0 }
  w.gaps = [3_000, 1_000, 9_000]
  await turn($, w, { kind: 'plugin', name: 'some-plugin' }, 'k-1')
  expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)

  // The person's next turn counts again.
  w.usage = { ...USAGE, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, input_tokens: 100_000 }
  w.gaps = [800, 1_000, 1_000]
  await turn($, w, { kind: 'composer' }, 'u-2')
  expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)
  await ui.unmount()
})

test('leaves out of the speed a response that came whole, or never stopped', async ($, on) => {
  const w = engine($, on, { gaps: [800, 0, 50] })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  // 50 ms from first event to stop says nothing of speed.
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS --$/)
  // No response arrived: no stop reason.
  w.gaps = [800, 1_000, 1_000]
  w.stopReason = null
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS --$/)
  await ui.unmount()
})

test('leaves a retried request out of the speed', async ($, on) => {
  // The stream stands still 8 s after its first event: a retry marker, the
  // backoff, the next attempt.
  const w = engine($, on, { gaps: [800, 8_000, 1_000] })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS --$/)
  w.gaps = [800, 1_000, 1_000]
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)
  await ui.unmount()
})

test('leaves a request the API ran a tool inside out of the speed', async ($, on) => {
  // The advisor ran 19 s inside the request, no token streaming meanwhile.
  const w = engine($, on, {
    gaps: [800, 1_000, 20_000],
    serverToolUses: [{ id: 'srv-1', name: 'advisor', input: {}, startedAt: 3_000, endedAt: 22_000 }],
  })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS --$/)
  w.gaps = [800, 1_000, 1_000]
  w.serverToolUses = undefined
  await step($, w)
  expect(await firstRow(ui)).toMatch(/TPS 150 TTFT 0\.8s$/)
  await ui.unmount()
})

test('keeps the last good quota reading through failures for 15 minutes', async ($, on) => {
  const w = engine($, on)
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await w.clock.advance(2_000)
  expect(await firstRow(ui)).toMatch(/ · 5H █░░░░ 10% /)

  // The request does not go through; then zai answers 200 to say the key is no good.
  w.zai = 'down'
  await w.clock.advance(60_000)
  w.report = { success: false, code: 1001, msg: 'no Coding Plan', data: { limits: REPORT.data.limits } }
  await w.clock.advance(60_000)
  expect(w.asked).toHaveLength(3)
  expect(await firstRow(ui)).toMatch(/ · 5H █░░░░ 10% /)

  // Fifteen minutes after the good reading it no longer stands.
  for (let i = 2; i < 15; i++) await w.clock.advance(60_000)
  expect(await firstRow(ui)).toMatch(/ · 5H -- · 7D -- · /)
  await ui.unmount()
})

test('leaves out a window whose reset time has passed', async ($, on) => {
  const w = engine($, on, {
    report: {
      success: true,
      data: {
        limits: [
          { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 90, nextResetTime: 500 },
          { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 50, nextResetTime: 4_000_000_000 },
        ],
      },
    },
  })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await w.clock.advance(2_000)
  expect(await firstRow(ui)).toMatch(/ · 5H -- · 7D ███░░ 50% \d\d-\d\d · /)
  await ui.unmount()
})

test('says when the plan is used up, and when it comes back', async ($, on) => {
  const w = engine($, on, {
    report: {
      success: true,
      data: {
        limits: [
          { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 10, nextResetTime: 3 * 3_600_000 },
          // The week is used up, and comes back in two hours.
          { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 100, nextResetTime: 2 * 3_600_000 },
        ],
      },
    },
  })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await w.clock.advance(2_000)
  expect(await firstRow(ui)).toContain(` · 额度 无可用 恢复 ${resetText(2 * 3_600_000, 3_000)} · `)
  await ui.unmount()
})

test('draws the line, with no quota, when the session has no key', async ($, on) => {
  const w = engine($, on, { env: { ANTHROPIC_BASE_URL: ZAI } })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await w.clock.advance(2_000)
  expect(w.asked).toEqual([])
  expect(await firstRow(ui)).toMatch(/^glm-5\.4\[1m\] CTX ██░░░ 43% · 5H -- · 7D -- · TPS --$/)
  await ui.unmount()
})

test("draws nothing and asks nothing in a session that is not zai's", async ($, on) => {
  const w = engine($, on, { env: { ANTHROPIC_BASE_URL: 'http://gw/', ANTHROPIC_AUTH_TOKEN: 'tok' } })
  await $.session.start(START)
  const ui = await $.ui.mount(HINT)
  await step($, w)
  for (let i = 0; i < 3; i++) await w.clock.advance(60_000)
  // What the engine beneath draws stands alone: no line of this plugin's.
  expect(await rows(ui)).toEqual([])
  expect(w.asked).toEqual([])
  await ui.unmount()
})

test('asks zai only once the line is drawn: a -p run asks nothing', async ($, on) => {
  const w = engine($, on)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false })
  await step($, w)
  for (let i = 0; i < 3; i++) await w.clock.advance(60_000)
  expect(w.asked).toEqual([])

  const ui = await $.ui.mount(HINT)
  await w.clock.advance(2_000)
  expect(w.asked).toHaveLength(1)
  await w.clock.advance(60_000)
  expect(w.asked).toHaveLength(2)
  await ui.unmount()
})

describe('figures', () => {
  test('names a model as /model does, shorter where the line has no room', () => {
    expect(modelLabel('claude-opus-5-5')).toBe('Opus 5.5')
    expect(modelLabel('claude-opus-5-5[1m]')).toBe('Opus 5.5 (1M context)')
    expect(modelLabel('claude-opus-5-5[1m]', true)).toBe('Opus 5.5 1M')
    expect(modelLabel('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
    expect(modelLabel('glm-4')).toBe('glm-4')
    expect(modelLabel('a-gateway-model-with-a-long-id', true)).toBe('a-gateway-model…')
  })

  test('counts the columns a terminal draws', () => {
    expect(columns('中')).toBe(2)
    expect(columns('😀')).toBe(2)
    expect(columns('☕')).toBe(2)
    expect(columns('𠮷')).toBe(2)
    expect(columns('🚀主号')).toBe(6)
    expect(columns('e\u0301')).toBe(1)
    expect(columns('a\u200Bb')).toBe(2)
    expect(columns('max a1b2c3d4')).toBe(12)
  })

  test('shows an email by its local part and cuts a long name', () => {
    expect(displayName('alice12345678@example.com')).toBe('alice12345678')
    expect(displayName('relay-1601918131')).toBe('relay-1601918131')
    expect(displayName('max a1b2c3d4')).toBe('max a1b2c3d4')
    expect(displayName('a-very-long-account-name')).toBe('a-very-long-acc…')
    expect(displayName('中文账号名字很长很长很长')).toBe('中文账号名字很…')
    expect(displayName('🚀'.repeat(10))).toBe(`${'🚀'.repeat(7)}…`)
  })

  test('writes a token count in the unit its rounded figure needs', () => {
    expect(fmtK(999)).toBe('999')
    expect(fmtK(1_000)).toBe('1k')
    expect(fmtK(92_345)).toBe('92k')
    expect(fmtK(999_499)).toBe('999k')
    expect(fmtK(999_500)).toBe('1.0M')
    expect(fmtK(1_000_000)).toBe('1.0M')
    expect(fmtK(1_500_000)).toBe('1.5M')
  })

  test('a window read before its reset says nothing about now', () => {
    const now = Date.parse('2026-10-16T04:00:00Z')
    expect(hasReset({ pct: 50, resetsAt: Date.parse('2026-10-15T13:20:00Z') }, now)).toBe(true)
    expect(hasReset({ pct: 50, resetsAt: now }, now)).toBe(true)
    expect(hasReset({ pct: 50, resetsAt: now + 60_000 }, now)).toBe(false)
    expect(hasReset({ pct: 50, resetsAt: null }, now)).toBe(false)
  })

  test('writes a time of today without its date', () => {
    const now = new Date(2026, 10, 10, 9, 0).getTime()
    expect(clockText(new Date(2026, 10, 10, 22, 5).getTime(), now)).toBe('22:05')
    expect(clockText(new Date(2026, 10, 16, 3, 0).getTime(), now)).toBe('11-16 03:00')
  })

  test('draws a bar in whole cells', () => {
    expect(bar(42.5, 10)).toEqual({ filled: '████', track: '░░░░░░' })
    expect(bar(55, 10)).toEqual({ filled: '██████', track: '░░░░' })
    expect(bar(1, 10)).toEqual({ filled: '', track: '░░░░░░░░░░' })
    expect(bar(100, 10)).toEqual({ filled: '██████████', track: '' })
    expect(bar(0, 10)).toEqual({ filled: '', track: '░░░░░░░░░░' })
    expect(bar(42.5, 0)).toEqual({ filled: '', track: '' })
    expect(colorForPct(0)).toBe('#c8cdd7')
    expect(colorForPct(100)).toBe('#c83737')
  })

  test('weights speed by tokens over the latest model alone', () => {
    const step = (model: string, out: number, gen: number, ttft: number) => ({ sessionId: 's', model, out, gen, ttft })
    expect(speedOf([])).toBeNull()
    expect(speedOf([step('a', 9_999, 1, 1), step('b', 100, 1_000, 1_000), step('b', 900, 4_000, 3_000)])).toEqual({
      tps: 200,
      ttft: 2,
    })
    // The median latency, not the mean: one slow start does not move it.
    expect(speedOf([step('b', 100, 1_000, 1_000), step('b', 100, 1_000, 1_000), step('b', 100, 1_000, 4_000)])?.ttft).toBe(1)
    // The newest ten requests alone.
    const old = [step('b', 1, 100_000, 9_000), step('b', 1, 100_000, 9_000)]
    const recent = Array.from({ length: 10 }, () => step('b', 300, 2_000, 800))
    expect(speedOf([...old, ...recent])).toEqual({ tps: 150, ttft: 0.8 })
  })

  test("draws a model's own window only for that model", () => {
    const fable = { label: 'Fable', model: 'fable', pct: 1, resetsAt: null }
    expect(appliesTo(fable, 'claude-fable-5-2')).toBe(true)
    expect(appliesTo(fable, 'claude-fable-5-2[1m]')).toBe(true)
    expect(appliesTo(fable, 'claude-opus-5-5')).toBe(false)
    expect(appliesTo(fable, undefined)).toBe(false)
    expect(appliesTo({ ...fable, label: 'Fable 5.1', model: 'fable-5-1' }, 'claude-fable-5-2')).toBe(false)
    expect(appliesTo({ ...fable, label: '7D', model: null }, undefined)).toBe(true)
  })
})

describe('zai', () => {
  test('finds zai by the host of the base URL, and signs with the bare key', () => {
    expect(zaiOf(ZAI, 't', undefined)).toEqual({ url: QUOTA, headers: { Authorization: 't' } })
    expect(zaiOf('https://API.Z.AI', undefined, 'k')).toEqual({
      url: 'https://api.z.ai/api/monitor/usage/quota/limit',
      headers: { Authorization: 'k' },
    })
    // A token is preferred to an API key; whitespace is no key.
    expect(zaiOf(ZAI, 't', 'k')?.headers).toEqual({ Authorization: 't' })
    expect(zaiOf(ZAI, ' ', ' ')).toBeNull()
    // The host decides: Anthropic's own is not zai, nor a relay holding the
    // name in its path, nor a base that does not parse.
    expect(zaiOf('https://api.anthropic.com', 't', undefined)).toBeNull()
    expect(zaiOf('https://relay.example.com/open.bigmodel.cn', 't', undefined)).toBeNull()
    expect(zaiOf('not a url', 't', undefined)).toBeNull()
    expect(zaiOf(undefined, 't', undefined)).toBeNull()
    expect(isZai(ZAI)).toBe(true)
    expect(isZai('https://api.z.ai/api/anthropic')).toBe(true)
    expect(isZai('https://api.anthropic.com')).toBe(false)
    expect(isZai(undefined)).toBe(false)
  })

  test("reads the plan's windows from zai's answer, each by its unit and number", () => {
    const windows = (report: unknown) => quotaFromZai(report)?.[0]?.windows
    expect(quotaFromZai(REPORT)).toEqual([
      {
        name: 'zai',
        tier: '',
        isCurrent: true,
        windows: [
          { label: '5H', model: null, pct: 10, resetsAt: FIVE_AT },
          { label: '7D', model: null, pct: 30, resetsAt: WEEK_AT },
        ],
      },
    ])
    // A token plan's limits read the same as a credit plan's.
    expect(
      windows({ success: true, data: { limits: REPORT.data.limits.map(l => ({ ...l, type: 'TOKENS_LIMIT' })) } }),
    ).toEqual(windows(REPORT))
    // What the MCP tools spend in a month is no plan window, whatever its numbers.
    const mcp = { type: 'TIME_LIMIT', unit: 3, number: 5, percentage: 80, nextResetTime: 1 }
    expect(windows({ success: true, data: { limits: [...REPORT.data.limits, mcp] } })).toEqual(windows(REPORT))
    // An older answer keeps its limits at the top, its five hours keyed by neither unit nor number.
    expect(
      windows({
        success: true,
        limits: [
          { type: 'TOKENS_LIMIT', percentage: 10, nextResetTime: FIVE_AT },
          { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 30 },
        ],
      }),
    ).toEqual([
      { label: '5H', model: null, pct: 10, resetsAt: FIVE_AT },
      { label: '7D', model: null, pct: 30, resetsAt: null },
    ])
    // Over 100 is all used; a reset of zero says none.
    expect(windows({ success: true, limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 150, nextResetTime: 0 }] })).toEqual([
      { label: '5H', model: null, pct: 100, resetsAt: null },
    ])
  })

  test('reads no quota from an answer that is not one', () => {
    // The status says nothing: 200 with success false is what a key with no plan gets.
    expect(quotaFromZai({ success: false, code: 1001, msg: 'no plan', data: { limits: REPORT.data.limits } })).toBeNull()
    expect(quotaFromZai({ success: true, data: {} })).toBeNull()
    expect(quotaFromZai({ success: true, data: { limits: [{ type: 'TIME_LIMIT', unit: 3, number: 5, percentage: 80 }] } })).toBeNull()
    expect(quotaFromZai(null)).toBeNull()
    expect(quotaFromZai('x')).toBeNull()
  })
})

describe('pool', () => {
  const NOW = 1_000_000
  const HOUR = 3_600_000
  const acct = (
    name: string,
    o: { five?: number; week?: number; fable?: number; current?: boolean; held?: number | null; resetsAt?: number | null },
  ): Account => ({
    name,
    tier: 'Max',
    isCurrent: !!o.current,
    windows: [
      ...(o.five === undefined ? [] : [{ label: '5H', model: null, pct: o.five, resetsAt: o.resetsAt ?? NOW + HOUR }]),
      ...(o.week === undefined ? [] : [{ label: '7D', model: null, pct: o.week, resetsAt: o.resetsAt ?? NOW + 2 * HOUR }]),
      ...(o.fable === undefined ? [] : [{ label: 'Fable', model: 'fable', pct: o.fable, resetsAt: NOW + 3 * HOUR }]),
    ],
    ...(o.held === undefined ? {} : { heldUntil: o.held }),
  })
  // Each window as `<pct>@<account>`, '' when none reports it.
  const picked = (accounts: Account[], model = 'claude-opus-5-5') => {
    const pick = poolPick(accounts, model, NOW)
    if (pick.kind !== 'windows') return pick
    const at = (w: Account['windows'][number] | undefined) =>
      w ? `${w.pct}@${accounts.find(a => a.windows.includes(w))!.name}` : ''
    return [at(pick.five), at(pick.week)]
  }

  test('takes the least used five hours and the least used week, each from any account', () => {
    expect(picked([acct('a', { five: 40, week: 5 }), acct('b', { five: 10, week: 90, current: true }), acct('c', { five: 20, week: 0 })])).toEqual(['10@b', '0@c'])
    expect(picked([acct('a', { five: 10, week: 50 }), acct('b', { five: 10, week: 20 })])).toEqual(['10@a', '20@b'])
  })

  test('on a tie, takes the session’s account, then the report’s order', () => {
    expect(picked([acct('a', { five: 10, week: 20 }), acct('b', { five: 10, week: 20, current: true })])).toEqual(['10@b', '20@b'])
    expect(picked([acct('a', { five: 10, week: 20 }), acct('b', { five: 10, week: 20 })])).toEqual(['10@a', '20@a'])
  })

  test('takes a window only from the accounts that report it', () => {
    expect(picked([acct('a', { five: 5, week: 70 }), acct('b', { week: 60 })])).toEqual(['5@a', '60@b'])
    expect(picked([acct('a', { week: 60 })])).toEqual(['', '60@a'])
  })

  test('leaves out an account held back or with a window used up, the model’s own only for that model', () => {
    expect(picked([acct('a', { five: 0, week: 100 }), acct('b', { five: 0, held: null }), acct('c', { five: 70, week: 70 })])).toEqual(['70@c', '70@c'])
    expect(picked([acct('a', { five: 0, week: 10, fable: 100 }), acct('b', { five: 30, week: 5, fable: 0 })])).toEqual(['0@a', '5@b'])
    expect(picked([acct('a', { five: 0, week: 10, fable: 100 }), acct('b', { five: 30, week: 5, fable: 0 })], 'claude-fable-5-2')).toEqual(['30@b', '5@b'])
  })

  test('ignores a reading whose window has reset since', () => {
    // A's five hours read 90% but reset since: it says nothing now, and A with
    // nothing else to read is left out until the next reading.
    expect(picked([acct('a', { five: 90, resetsAt: NOW - 1 }), acct('b', { five: 30 })])).toEqual(['30@b', ''])
    expect(picked([acct('a', { five: 10, week: 40, resetsAt: NOW - 1 }), acct('b', { five: 30, week: 50 })])).toEqual(['30@b', '50@b'])
    expect(picked([acct('a', { five: 100, resetsAt: NOW - 1 })])).toEqual({ kind: 'unknown' })
  })

  test('with none usable, says when the first comes back', () => {
    expect(picked([acct('a', { five: 0, week: 100 }), acct('b', { five: 0, held: NOW + HOUR / 2 })])).toEqual({ kind: 'none', backAt: NOW + HOUR / 2 })
    // Both of a's windows full: it is back when the later resets.
    expect(picked([acct('a', { five: 100, week: 100 })])).toEqual({ kind: 'none', backAt: NOW + 2 * HOUR })
    expect(picked([acct('a', { five: 0, held: null })])).toEqual({ kind: 'none', backAt: null })
  })

  test('says nothing with no five-hour or weekly window to read', () => {
    expect(picked([])).toEqual({ kind: 'unknown' })
    expect(picked([acct('kiro', {})])).toEqual({ kind: 'unknown' })
  })

  test('shows the soonest reset among the usable accounts, apart from whose usage is shown', () => {
    const pick = poolPick(
      [acct('a', { five: 2, week: 58, resetsAt: NOW + 3 * HOUR }), acct('b', { five: 5, week: 94, resetsAt: NOW + HOUR }), acct('c', { five: 0, week: 0, held: null, resetsAt: NOW + HOUR / 2 })],
      'claude-opus-5-5',
      NOW,
    )
    expect(pick).toMatchObject({ kind: 'windows', five: { pct: 2 }, week: { pct: 58 }, fiveAt: NOW + HOUR, weekAt: NOW + HOUR })
  })

  test('writes a reset within a day as its time, further as its date', () => {
    const at = Date.parse('2026-11-10T03:00:00Z')
    expect(resetText(null, at)).toBe('')
    expect(resetText(at + HOUR, at)).toMatch(/^\d\d:\d\d$/)
    expect(resetText(at + 2 * 24 * HOUR, at)).toMatch(/^\d\d-\d\d$/)
  })
})

describe('multi-account zai', () => {
  const KEY1 = '11111111222233334444555566667777.secretKeyOne1111'
  const KEY2 = 'aaaaaaaabbbbccccddddeeeeffffffff.secretKeyTwo2222'
  const ID1 = '11111111222233334444555566667777'
  const ID2 = 'aaaaaaaabbbbccccddddeeeeffffffff'
  const HOUR = 3_600_000

  const makeReport = (fivePct: number, weekPct: number, fiveReset = 2 * HOUR, weekReset = 48 * HOUR) => ({
    code: 200,
    msg: 'Operation successful',
    data: {
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: fivePct, nextResetTime: fiveReset },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: weekPct, nextResetTime: weekReset },
      ],
    },
    success: true,
  })

  function multiEngine(
    $: Engine,
    on: On,
    opts: {
      tokens?: string
      authToken?: string
      storedActive?: string
      reports?: Record<string, unknown>
      failTokens?: Set<string>
      now?: number
      denyEnvSet?: string
    } = {},
  ) {
    const envVars: Record<string, string | undefined> = {
      ANTHROPIC_BASE_URL: ZAI,
      ANTHROPIC_AUTH_TOKEN: opts.authToken ?? KEY1,
      ZAI_AUTH_TOKENS: opts.tokens ?? `${KEY1},${KEY2}`,
    }
    const storeMap: Record<string, unknown> = opts.storedActive ? { activeKeyId: opts.storedActive } : {}
    const clock = mock.clock(on, { now: opts.now ?? 1_000 })
    const reports: Record<string, unknown> = {
      [KEY1]: makeReport(17, 68),
      [KEY2]: makeReport(0, 1),
      ...opts.reports,
    }
    const failTokens = opts.failTokens ?? new Set<string>()
    const toasts: string[] = []
    const stepTokens: string[] = []
    const registeredCommands: string[] = []

    on('env.get', (_, e) => ({ value: envVars[e.name] }))
    on('env.set', (_, e) => {
      if (opts.denyEnvSet) return { deny: opts.denyEnvSet }
      envVars[e.name] = e.value
      return { value: {} }
    })
    on('store.get', (_, e) => ({ value: storeMap[e.key] }))
    on('store.set', (_, e) => {
      storeMap[e.key] = e.value
      return { value: undefined }
    })
    on('store.delete', (_, e) => {
      delete storeMap[e.key]
      return { value: undefined }
    })
    on('store.keys', () => ({ value: Object.keys(storeMap) }))
    on('command.register', (_, e) => {
      registeredCommands.push(e.name)
      return { value: { command: e.name } }
    })
    on('ui.toast', (_, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.end', (_, e) => ({ sessionId: e.sessionId }))
    on('session.id', () => ({ value: 's-multi' }))
    on('session.model', () => ({ value: 'glm-5.4[1m]' }))
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 40_000, window: 200_000 }, rateLimits: [] } }))
    on('prompt.submit', async (_, e) => {
      await $.turn.start({ text: e.text, turnId: 'u-1' })
      return { text: e.text }
    })
    on('turn.start', (_, e) => ({ turnId: e.turnId }))
    on('ui.render', { component: 'PromptHint' }, ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>{e.props.hint}</Text>
    })
    on('http.fetch', (_, e) => {
      const tok = e.init?.headers?.Authorization ?? ''
      const rep = reports[tok]
      if (rep === undefined) return { value: { status: 500, ok: false, headers: {}, text: 'error' } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(rep) } }
    })
    on('turn.step', async function* (_, e): AsyncGenerator<TurnStepChunk, TurnStepResult> {
      const tok = envVars.ANTHROPIC_AUTH_TOKEN ?? ''
      stepTokens.push(tok)
      if (failTokens.has(tok)) {
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
      }
      await clock.sleep(200)
      yield { kind: 'text', index: 0, text: 'ok' }
      await clock.sleep(300)
      yield { kind: 'stop', stopReason: 'end_turn', usage: USAGE }
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: USAGE }
    })

    return { clock, envVars, storeMap, reports, failTokens, toasts, stepTokens, registeredCommands }
  }

  test('parses pool, extracts non-secret ids, deduplicates, and resolves /zai targets', () => {
    expect(keyIdOf(KEY1, 0)).toEqual({ id: ID1, shortId: '11111111' })
    expect(keyIdOf('short-tok', 2)).toEqual({ id: 'slot:3', shortId: '' })

    const pool = parseZaiPool(`${KEY1}, ${KEY2}`, KEY1, undefined)
    expect(pool.map(k => ({ id: k.id, shortId: k.shortId, name: k.name }))).toEqual([
      { id: ID1, shortId: '11111111', name: '#1' },
      { id: ID2, shortId: 'aaaaaaaa', name: '#2' },
    ])
    // Secret suffix never leaks into id or shortId.
    expect(pool[0]!.id).not.toContain('secretKeyOne')

    const named = parseZaiPool(`main=${KEY1},bak=${KEY2}`, KEY2, undefined)
    expect(named.map(k => k.name)).toEqual(['main', 'bak'])
    expect(findPoolAccount(named, '1')?.id).toBe(ID1)
    expect(findPoolAccount(named, '#2')?.id).toBe(ID2)
    expect(findPoolAccount(named, 'bak')?.id).toBe(ID2)
    expect(findPoolAccount(named, 'aaaaaaaa')?.id).toBe(ID2)
    expect(findPoolAccount(named, 'missing')).toBeUndefined()

    // Primary key absent from ZAI_AUTH_TOKENS is prepended instead of dropped.
    const merged = parseZaiPool(KEY2, KEY1, undefined)
    expect(merged.map(k => k.id)).toEqual([ID1, ID2])
  })

  test('distinguishes 5H full, 7D full, both full, and local cooldown', () => {
    const now = 1_000
    const acct = (five: number, week: number, heldUntil?: number): Account => ({
      id: ID1,
      name: '#1',
      tier: '',
      isCurrent: true,
      windows: [
        { label: '5H', model: null, pct: five, resetsAt: now + HOUR },
        { label: '7D', model: null, pct: week, resetsAt: now + 24 * HOUR },
      ],
      ...(heldUntil !== undefined ? { heldUntil } : {}),
    })

    expect(accountLimitState(acct(17, 68), now).blockedLabel).toBeNull()
    expect(accountLimitState(acct(100, 68), now)).toMatchObject({ blockedLabel: '5H满', backAt: now + HOUR })
    expect(accountLimitState(acct(10, 100), now)).toMatchObject({ blockedLabel: '7D满', backAt: now + 24 * HOUR })
    expect(accountLimitState(acct(100, 100), now)).toMatchObject({ blockedLabel: '5H/7D满', backAt: now + 24 * HOUR })
    expect(accountLimitState(acct(20, 30, now + 60_000), now)).toMatchObject({ blockedLabel: '冷却中', backAt: now + 60_000 })
    // Expired cooldown clears automatically.
    expect(accountLimitState(acct(20, 30, now - 1), now).blockedLabel).toBeNull()
  })

  test('sticky selection keeps working current account and wraps around when full', () => {
    const now = 1_000
    const pool = parseZaiPool(`${KEY1},${KEY2}`, KEY1, undefined)
    const mk = (id: string, five: number, week: number): Account => ({
      id,
      name: id === ID1 ? '#1' : '#2',
      tier: '',
      isCurrent: false,
      windows: [
        { label: '5H', model: null, pct: five, resetsAt: now + HOUR },
        { label: '7D', model: null, pct: week, resetsAt: now + 24 * HOUR },
      ],
    })

    // #1 is at 80% while #2 is at 0%: stays sticky on #1 to keep prompt cache.
    const map1 = new Map([
      [ID1, mk(ID1, 80, 50)],
      [ID2, mk(ID2, 0, 0)],
    ])
    expect(pickStickyAccount(pool, map1, ID1, now, { requireKnownQuota: true })?.id).toBe(ID1)

    // #1 hits 5H 100%: switches to #2.
    const map2 = new Map([
      [ID1, mk(ID1, 100, 50)],
      [ID2, mk(ID2, 0, 0)],
    ])
    expect(pickStickyAccount(pool, map2, ID1, now, { requireKnownQuota: true })?.id).toBe(ID2)

    // Now on #2 (30%) and #1 has reset to 0%: stays sticky on #2.
    const map3 = new Map([
      [ID1, mk(ID1, 0, 50)],
      [ID2, mk(ID2, 30, 5)],
    ])
    expect(pickStickyAccount(pool, map3, ID2, now, { requireKnownQuota: true })?.id).toBe(ID2)

    // Both full: returns null.
    const map4 = new Map([
      [ID1, mk(ID1, 100, 50)],
      [ID2, mk(ID2, 10, 100)],
    ])
    expect(pickStickyAccount(pool, map4, ID2, now, { requireKnownQuota: true })).toBeNull()
  })

  test('restores remembered active account in session.start before first request', async ($, on) => {
    const m = multiEngine($, on, { storedActive: ID2 })
    await $.session.start(START)
    // Immediately switched to #2 from $.store before any turn runs.
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(m.registeredCommands).toEqual(['zai'])

    const ui = await $.ui.mount(HINT)
    await m.clock.settle()
    expect(await firstRow(ui)).toMatch(/· #2 5H ░░░░░ 0% .+ · 7D ░░░░░ 1% .+ · #1 17%\/68% ·/)
    await ui.unmount()
  })

  test('auto-switches on startup and during polling when current hits 5H or 7D limit', async ($, on) => {
    const m = multiEngine($, on, {
      reports: {
        [KEY1]: makeReport(100, 68, 2 * HOUR),
        [KEY2]: makeReport(5, 1, 3 * HOUR),
      },
    })
    await $.session.start(START)
    await m.clock.settle()

    // Startup quota check saw #1 is 5H full and switched to #2 + persisted to $.store.
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(m.storeMap.activeKeyId).toBe(ID2)
    expect(m.toasts[0]).toContain('#1 5H满')
    expect(m.toasts[0]).toContain('#2')

    const ui = await $.ui.mount(HINT)
    expect(await firstRow(ui)).toMatch(/· #2 5H ░░░░░ 5% .+ · 7D ░░░░░ 1% .+ · #1 5H满 \d\d:\d\d · TPS/)

    // Later #2 hits 7D 100% while #1 has recovered: 60s poll switches back to #1.
    m.reports[KEY1] = makeReport(0, 68, 5 * HOUR)
    m.reports[KEY2] = makeReport(20, 100, 5 * HOUR, 48 * HOUR)
    await m.clock.advance(60_000)
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY1)
    expect(m.storeMap.activeKeyId).toBe(ID1)
    expect(await firstRow(ui)).toMatch(/· #1 5H ░░░░░ 0% .+ · 7D ███░░ 68% .+ · #2 7D满 \d\d-\d\d · TPS/)

    // When both accounts are blocked, both specific reasons and reset times show.
    m.reports[KEY1] = makeReport(100, 100, 2 * HOUR, 48 * HOUR)
    await m.clock.advance(60_000)
    const row = await firstRow(ui)
    expect(row).toContain(`#1 5H/7D满 恢复 ${resetText(48 * HOUR, m.clock.now())}`)
    expect(row).toContain(`#2 7D满 ${resetText(48 * HOUR, m.clock.now())}`)
    await ui.unmount()
  })

  test('fails over and retries within the same turn.step when #1 hits 429', async ($, on) => {
    // The start's reading finds #1 fine; it fills up before the first request,
    // so only a failed request tells.
    const m = multiEngine($, on, { reports: { [KEY1]: makeReport(20, 40), [KEY2]: makeReport(0, 1, 3 * HOUR) } })
    await $.session.start(START)
    await m.clock.settle()
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY1)

    m.reports[KEY1] = makeReport(100, 68, 2 * HOUR)
    m.failTokens.add(KEY1)
    const chunks: TurnStepChunk[] = []
    const run = (async () => {
      for await (const c of $.turn.step({ turnId: 'u-1', index: 0, model: 'glm-5.4[1m]', messageCount: 1 })) {
        chunks.push(c)
      }
    })()
    await m.clock.advance(200)
    await m.clock.advance(300)
    await run

    // Tried #1 (failed), switched to #2, retried in the same step and succeeded.
    expect(m.stepTokens).toEqual([KEY1, KEY2])
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(m.storeMap.activeKeyId).toBe(ID2)
    expect(m.toasts.at(-1)).toBe('zai #1 5H满，已切到 #2 重试')
    expect(chunks.some(c => c.kind === 'text' && c.text === 'ok')).toBe(true)
  })

  test('moves to the backup on a failed request the reading cannot explain, and stays there', async ($, on) => {
    const m = multiEngine($, on, { reports: { [KEY1]: makeReport(20, 40), [KEY2]: makeReport(0, 1, 3 * HOUR) } })
    await $.session.start(START)
    await m.clock.settle()
    m.failTokens.add(KEY1)

    const run = (async () => {
      for await (const _ of $.turn.step({ turnId: 'u-1', index: 0, model: 'glm-5.4[1m]', messageCount: 1 })) {
      }
    })()
    await m.clock.advance(200)
    await m.clock.advance(300)
    await run

    expect(m.stepTokens).toEqual([KEY1, KEY2])
    // The backup answered, so it keeps the session and the store; #1 is held back two minutes.
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(m.storeMap.activeKeyId).toBe(ID2)
    expect(m.toasts.at(-1)).toBe('zai #1 请求失败，已切到 #2 恢复')
    // The line shows #1 held back, and when it is asked for again.
    const ui = await $.ui.mount(HINT)
    expect(await firstRow(ui)).toMatch(/· #2 5H ░░░░░ 0% .+ · 7D ░░░░░ 1% .+ · #1 冷却 \d\d:\d\d · TPS/)
    await ui.unmount()
  })

  test('reverts key when speculative failover also fails on all accounts', async ($, on) => {
    const m = multiEngine($, on, {
      failTokens: new Set([KEY1, KEY2]),
      reports: {
        [KEY1]: makeReport(20, 40),
        [KEY2]: makeReport(0, 1),
      },
    })
    await $.session.start(START)
    await m.clock.settle()

    const chunks: TurnStepChunk[] = []
    for await (const c of $.turn.step({ turnId: 'u-1', index: 0, model: 'glm-5.4[1m]', messageCount: 1 })) {
      chunks.push(c)
    }

    expect(m.stepTokens).toEqual([KEY1, KEY2])
    // Reverted back to #1 and did not pollute $.store since both failed.
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY1)
    expect(m.storeMap.activeKeyId).toBeUndefined()
    expect(m.toasts).toEqual([])
    expect(chunks).toEqual([])
  })

  test('supports /zai status, /zai switch, and /zai <num> commands', async ($, on) => {
    const m = multiEngine($, on)
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await m.clock.settle()

    const status = await $.command.run({ command: 'zai' })
    expect(status.text).toContain('* #1 (11111111)')
    expect(status.text).toContain('#2 (aaaaaaaa)')
    expect(status.text).toContain('[当前]')
    expect(status.text).toContain('[可用]')

    const sw = await $.command.run({ command: 'zai', args: 'switch' })
    expect(sw.text).toContain('已切换到 #2 (aaaaaaaa)')
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(m.storeMap.activeKeyId).toBe(ID2)
    expect(await firstRow(ui)).toMatch(/· #2 5H ░░░░░ 0%/)

    const back = await $.command.run({ command: 'zai', args: '1' })
    expect(back.text).toContain('已切换到 #1 (11111111)')
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY1)
    expect(m.storeMap.activeKeyId).toBe(ID1)

    const bad = await $.command.run({ command: 'zai', args: '99' })
    expect(bad.text).toContain('未找到账号 "99"')

    // Direct formatZaiTable check for 5H full label.
    const pool = parseZaiPool(`${KEY1},${KEY2}`, KEY1, undefined)
    const table = formatZaiTable(
      pool,
      new Map([[ID1, { id: ID1, name: '#1', tier: '', isCurrent: true, windows: [{ label: '5H', model: null, pct: 100, resetsAt: 2 * HOUR }] }]]),
      ID1,
      1_000,
    )
    expect(table).toContain('5H满 恢复')
    await ui.unmount()
  })

  // A settings file changed under the session: the engine applied the settings'
  // env again, and the configured key stands in place of the chosen one.
  test('asks with the chosen key once the engine has put the configured one back', async ($, on) => {
    const m = multiEngine($, on, {
      storedActive: ID2,
      failTokens: new Set([KEY1]),
      reports: { [KEY1]: makeReport(0, 100), [KEY2]: makeReport(9, 46) },
    })
    await $.session.start(START)
    await m.clock.settle()
    m.envVars.ANTHROPIC_AUTH_TOKEN = KEY1

    const chunks: TurnStepChunk[] = []
    const run = (async () => {
      for await (const c of $.turn.step({ turnId: 'u-1', index: 0, model: 'glm-5.4[1m]', messageCount: 1 })) {
        chunks.push(c)
      }
    })()
    await m.clock.advance(200)
    await m.clock.advance(300)
    await run

    // #1 is used up and #2 is the session's: #2 alone is asked, and it answers.
    expect(m.stepTokens).toEqual([KEY2])
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(chunks.some(c => c.kind === 'text' && c.text === 'ok')).toBe(true)
  })

  test('puts the chosen key back on its own while the line is drawn', async ($, on) => {
    const m = multiEngine($, on, { storedActive: ID2 })
    await $.session.start(START)
    const ui = await $.ui.mount(HINT)
    await m.clock.settle()
    m.envVars.ANTHROPIC_AUTH_TOKEN = KEY1
    await m.clock.advance(2_000)
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    await ui.unmount()
  })

  test('/zai names the key the engine holds, having put the chosen one back', async ($, on) => {
    const m = multiEngine($, on, { storedActive: ID2 })
    await $.session.start(START)
    await m.clock.settle()
    m.envVars.ANTHROPIC_AUTH_TOKEN = KEY1
    const again = await $.command.run({ command: 'zai', args: '2' })
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY2)
    expect(again.text).toContain('当前已经在使用 #2')
  })

  test('claims no switch the engine refused', async ($, on) => {
    const m = multiEngine($, on, { denyEnvSet: 'the organization holds this key' })
    await $.session.start(START)
    await m.clock.settle()
    const sw = await $.command.run({ command: 'zai', args: '2' })
    expect(sw.text).toContain('没有切到 #2')
    expect(sw.text).toContain('the organization holds this key')
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe(KEY1)
    expect(m.storeMap.activeKeyId).toBeUndefined()
    const status = await $.command.run({ command: 'zai' })
    expect(status.text).toContain('* #1 (11111111)')
  })

  test('leaves alone a key of its own that a setting put in place', async ($, on) => {
    const m = multiEngine($, on, { storedActive: ID2 })
    await $.session.start(START)
    await m.clock.settle()
    m.envVars.ANTHROPIC_AUTH_TOKEN = 'a-key-the-pool-never-knew.secret'
    await $.command.run({ command: 'zai' })
    const run = (async () => {
      for await (const _ of $.turn.step({ turnId: 'u-1', index: 0, model: 'glm-5.4[1m]', messageCount: 1 })) {
      }
    })()
    await m.clock.advance(200)
    await m.clock.advance(300)
    await run
    expect(m.envVars.ANTHROPIC_AUTH_TOKEN).toBe('a-key-the-pool-never-knew.secret')
  })
})
