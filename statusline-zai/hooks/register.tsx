import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepChunk, TurnStepStopChunk } from 'claude-code'

import type { Account, QuotaWindow, Step } from '../types'
import { GRAY, LBLUE, RED, TRACK, WHITE, bar, colorForPct, modelLabel, resetText, speedOf } from './figures'
import {
  accountLimitState,
  findPoolAccount,
  formatZaiTable,
  isZai,
  parseZaiPool,
  pickStickyAccount,
  poolPick,
  quotaWindowsFromZai,
  zaiRequestFor,
} from './quota'
import type { ZaiKey } from './quota'

// Status line and sticky multi-account failover for zai (GLM Coding Plan)
// sessions. In single-account mode (no ZAI_AUTH_TOKENS), draws the exact same
// line as before and never touches $.env.set or $.store.

const steps = atom({ plugin: 'statusline-zai', key: 'steps' } as const, [])
const quota = atom({ plugin: 'statusline-zai', key: 'quota' } as const, null)
const active = atom({ plugin: 'statusline-zai', key: 'active' } as const, null)

const KEEP = 20
const MIN_GEN_MS = 100
const STALL_MS = 5_000
const QUOTA_EVERY_MS = 60_000
const DRAWN_CHECK_MS = 2_000
const QUOTA_STALE_MS = 15 * 60_000
const FETCH_GIVE_UP_MS = 30_000
const COOLDOWN_MS = 2 * 60_000
const BAR_CELLS = 5
const STORE_ACTIVE_KEY = 'activeKeyId'

let pool: ZaiKey[] = []
let authVar: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY' = 'ANTHROPIC_AUTH_TOKEN'
const cooldowns = new Map<string, number>()

let fetchingSince: number | undefined
let drawn = false
let polledAt: number | undefined
let askedAfterRequest = ''
let pluginPrompt = false
let pluginTurn: string | undefined

function stepOf(
  sessionId: string,
  stop: TurnStepStopChunk,
  sentAt: number,
  firstAt: number,
  endAt: number,
): Step | undefined {
  const out = stop.usage?.output_tokens ?? 0
  if (stop.stopReason === null || !stop.usage || out <= 0 || endAt - firstAt < MIN_GEN_MS) return undefined
  return { sessionId, model: stop.usage.model, out, ttft: firstAt - sentAt, gen: endAt - firstAt }
}

async function initPool($: EngineInterface): Promise<ZaiKey[]> {
  const [tokensEnv, authToken, apiKey] = await Promise.all([
    $.env.get('ZAI_AUTH_TOKENS'),
    $.env.get('ANTHROPIC_AUTH_TOKEN'),
    $.env.get('ANTHROPIC_API_KEY'),
  ])
  authVar = (authToken ?? '').trim() || !(apiKey ?? '').trim() ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'
  pool = parseZaiPool(tokensEnv, authToken, apiKey)
  return pool
}

async function ensurePool($: EngineInterface): Promise<ZaiKey[]> {
  return pool.length > 0 ? pool : initPool($)
}

async function currentActiveKey($: EngineInterface): Promise<ZaiKey | undefined> {
  const entries = await ensurePool($)
  if (entries.length === 0) return undefined
  const activeId = await read($, active)
  if (activeId) {
    const found = entries.find(k => k.id === activeId)
    if (found) return found
  }
  const token = (await readToken($))?.trim()
  return (token ? entries.find(k => k.token === token) : undefined) ?? entries[0]
}

const readToken = ($: EngineInterface): Promise<string | undefined> =>
  authVar === 'ANTHROPIC_AUTH_TOKEN' ? $.env.get('ANTHROPIC_AUTH_TOKEN') : $.env.get('ANTHROPIC_API_KEY')

const writeToken = ($: EngineInterface, token: string): Promise<{ deny?: string }> =>
  authVar === 'ANTHROPIC_AUTH_TOKEN' ? $.env.set('ANTHROPIC_AUTH_TOKEN', token) : $.env.set('ANTHROPIC_API_KEY', token)

/** Why the engine, or a hook above, kept the old key; undefined once the key is set. */
async function putToken($: EngineInterface, token: string): Promise<string | undefined> {
  try {
    return (await writeToken($, token))?.deny
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** The key the next request signs with: the session's own, put back when a
 *  settings file's change made the engine apply the settings' env again. */
async function requestKey($: EngineInterface): Promise<ZaiKey | undefined> {
  const entries = await ensurePool($)
  if (entries.length < 2) return undefined
  const want = await currentActiveKey($)
  if (!want) return undefined
  const have = (await readToken($))?.trim()
  if (have === want.token) return want
  // A key outside the pool is a setting's own change: left alone.
  const replaced = !have || entries.some(k => k.token === have)
  if (replaced && !(await putToken($, want.token))) return want
  return entries.find(k => k.token === have)
}

async function readStoredActiveId($: EngineInterface): Promise<string | null> {
  try {
    const v = await $.store.get(STORE_ACTIVE_KEY)
    return typeof v === 'string' && v ? v : null
  } catch {
    return null
  }
}

async function writeStoredActiveId($: EngineInterface, id: string): Promise<void> {
  try {
    await $.store.set(STORE_ACTIVE_KEY, id)
  } catch {}
}

function toast($: EngineInterface, text: string) {
  try {
    $.ui.toast(text)
  } catch {}
}

/** Switches the session to `target`: why the engine kept the old key, or undefined once switched. */
async function switchTo(
  $: EngineInterface,
  target: ZaiKey,
  options: { persist?: boolean; toast?: string; clearCooldown?: boolean } = {},
): Promise<string | undefined> {
  if (options.clearCooldown) cooldowns.delete(target.id)
  const currentToken = (await readToken($))?.trim()
  if (currentToken !== target.token) {
    const refusal = await putToken($, target.token)
    // To go on would draw one account and spend another's.
    if (refusal) return refusal
  }
  await update($, active, () => target.id)
  await update($, quota, held => {
    if (!held) return held
    return {
      ...held,
      accounts: held.accounts.map(a => {
        const isTarget = a.id === target.id
        const cd = cooldowns.get(a.id ?? '')
        const nextAcct: Account = { ...a, isCurrent: isTarget }
        if (options.clearCooldown && isTarget) delete nextAcct.heldUntil
        else if (cd !== undefined) nextAcct.heldUntil = cd
        return nextAcct
      }),
    }
  })
  if (options.persist !== false) await writeStoredActiveId($, target.id)
  if (options.toast) toast($, options.toast)
  return undefined
}

async function fetchOneKey($: EngineInterface, baseUrl: string | undefined, key: ZaiKey): Promise<QuotaWindow[] | null> {
  const req = zaiRequestFor(baseUrl, key.token)
  if (!req) return null
  try {
    const headers = { Accept: 'application/json', 'Accept-Language': 'en-US,en', 'Content-Type': 'application/json', ...req.headers }
    const res = await $.http.fetch(req.url, { headers })
    return res.ok ? quotaWindowsFromZai(JSON.parse(res.text)) : null
  } catch {
    return null
  }
}

async function refreshQuota(
  $: EngineInterface,
  options: { autoSwitch?: boolean; force?: boolean } = {},
): Promise<Map<string, Account>> {
  const startedAt = await $.clock.now()
  if (!options.force && fetchingSince !== undefined && startedAt - fetchingSince < FETCH_GIVE_UP_MS) {
    const held = await read($, quota)
    return new Map((held?.accounts ?? []).filter(a => a.id).map(a => [a.id!, a]))
  }
  if (!options.force) fetchingSince = startedAt
  try {
    const baseUrl = await $.env.get('ANTHROPIC_BASE_URL')
    const entries = await ensurePool($)
    if (entries.length === 0) return new Map()

    const results = await Promise.all(entries.map(async key => ({ key, windows: await fetchOneKey($, baseUrl, key) })))
    const now = await $.clock.now()
    const held = await read($, quota)
    const cur = (await currentActiveKey($)) ?? entries[0]!

    if (entries.length === 1) {
      const only = results[0]!
      const fresh: Account[] | null = only.windows
        ? [{ id: only.key.id, shortId: only.key.shortId, name: 'zai', tier: '', isCurrent: true, windows: only.windows, checkedAt: now }]
        : null
      await update($, quota, prev => (fresh ? { accounts: fresh, at: now } : prev && now - prev.at < QUOTA_STALE_MS ? prev : null))
      const after = await read($, quota)
      return new Map((after?.accounts ?? []).map(a => [a.id ?? only.key.id, a]))
    }

    const prevById = new Map((held?.accounts ?? []).filter(a => a.id).map(a => [a.id!, a]))
    let anyValid = false
    const merged: Account[] = results.map(({ key, windows }) => {
      const cd = cooldowns.get(key.id)
      const activeCd = cd !== undefined && cd > now ? cd : undefined
      if (cd !== undefined && cd <= now) cooldowns.delete(key.id)

      if (windows) {
        anyValid = true
        return {
          id: key.id,
          shortId: key.shortId,
          name: key.name,
          tier: '',
          isCurrent: key.id === cur.id,
          windows,
          checkedAt: now,
          ...(activeCd !== undefined ? { heldUntil: activeCd } : {}),
        }
      }
      const prev = prevById.get(key.id)
      const prevAt = prev?.checkedAt ?? held?.at
      if (prev && prev.windows.length > 0 && prevAt !== undefined && now - prevAt < QUOTA_STALE_MS) {
        anyValid = true
        const kept: Account = { ...prev, name: key.name, isCurrent: key.id === cur.id }
        if (activeCd !== undefined) kept.heldUntil = activeCd
        else delete kept.heldUntil
        return kept
      }
      return {
        id: key.id,
        shortId: key.shortId,
        name: key.name,
        tier: '',
        isCurrent: key.id === cur.id,
        windows: [],
        ...(activeCd !== undefined ? { heldUntil: activeCd } : {}),
      }
    })

    await update($, quota, () => (anyValid || cooldowns.size > 0 ? { accounts: merged, at: now } : null))

    const byId = new Map(merged.map(a => [a.id!, a]))
    if (options.autoSwitch !== false) {
      const curState = accountLimitState(byId.get(cur.id), now)
      if (curState.blockedLabel !== null) {
        const picked = pickStickyAccount(entries, byId, cur.id, now, { requireKnownQuota: true })
        if (picked && picked.id !== cur.id) {
          const refused = await switchTo($, picked, {
            persist: true,
            toast: `zai ${cur.name} ${curState.blockedLabel}，已自动切到 ${picked.name}`,
          })
          if (!refused) for (const a of merged) a.isCurrent = a.id === picked.id
        }
      }
    }
    return byId
  } finally {
    if (!options.force) fetchingSince = undefined
  }
}

async function poll($: EngineInterface) {
  if (!drawn) return
  await requestKey($)
  const now = await $.clock.now()
  if (polledAt !== undefined && now - polledAt < QUOTA_EVERY_MS) return
  polledAt = now
  await refreshQuota($)
}

// ─── Drawing ─────────────────────────────────────────────────────────────────

type Run = { text: string; color?: string; bold?: boolean }

const SEP: Run = { text: ' · ', color: GRAY }

function gauge(label: string, pct: number, extra: string): Run[] {
  const color = colorForPct(pct)
  const { filled, track } = bar(pct, BAR_CELLS)
  return [
    { text: `${label} `, color: GRAY },
    { text: filled, color },
    { text: track, color: TRACK },
    { text: ` ${pct.toFixed(0)}%`, color, bold: true },
    ...(extra ? [{ text: ` ${extra}`, color: GRAY }] : []),
  ]
}

function singleQuotaRuns(accounts: readonly Account[], id: string | undefined, now: number): Run[] {
  const pick = poolPick(accounts, id, now)
  if (pick.kind === 'none') {
    const back = pick.backAt === null ? '' : ` 恢复 ${resetText(pick.backAt, now)}`
    return [{ text: '额度 ', color: GRAY }, { text: '无可用', color: RED, bold: true }, { text: back, color: GRAY }]
  }
  const part = (label: '5H' | '7D', w: QuotaWindow | undefined, at: number | null): Run[] =>
    w ? gauge(label, w.pct, resetText(at, now)) : [{ text: `${label} --`, color: GRAY }]
  if (pick.kind !== 'windows') return [...part('5H', undefined, null), SEP, ...part('7D', undefined, null)]
  return [...part('5H', pick.five, pick.fiveAt), SEP, ...part('7D', pick.week, pick.weekAt)]
}

function backupBadgeRuns(key: ZaiKey, acct: Account | undefined, now: number): Run[] {
  const st = accountLimitState(acct, now)
  const nameRun: Run = { text: `${key.name} `, color: GRAY }
  if (st.blockedLabel !== null) {
    const shortLabel = st.blockedLabel === '冷却中' ? '冷却' : st.blockedLabel
    const reset = resetText(st.backAt, now)
    return [nameRun, { text: shortLabel, color: RED }, ...(reset ? [{ text: ` ${reset}`, color: GRAY }] : [])]
  }
  if (st.five && st.week) {
    const color = colorForPct(Math.max(st.five.pct, st.week.pct))
    return [nameRun, { text: `${Math.round(st.five.pct)}%/${Math.round(st.week.pct)}%`, color }]
  }
  if (st.five) return [nameRun, { text: `5H ${Math.round(st.five.pct)}%`, color: colorForPct(st.five.pct) }]
  if (st.week) return [nameRun, { text: `7D ${Math.round(st.week.pct)}%`, color: colorForPct(st.week.pct) }]
  return [{ text: `${key.name} --`, color: GRAY }]
}

function multiQuotaRuns(
  entries: readonly ZaiKey[],
  accounts: readonly Account[],
  activeId: string | null,
  now: number,
): Run[] {
  const byId = new Map(accounts.filter(a => a.id).map(a => [a.id!, a]))
  const curKey = entries.find(k => k.id === activeId) ?? entries[0]!
  const curSt = accountLimitState(byId.get(curKey.id), now)
  const curBadge: Run = { text: `${curKey.name} `, color: WHITE, bold: true }

  let curRuns: Run[]
  if (curSt.blockedLabel !== null) {
    const back = resetText(curSt.backAt, now)
    curRuns = [
      curBadge,
      { text: curSt.blockedLabel, color: RED, bold: true },
      ...(back ? [{ text: ` 恢复 ${back}`, color: GRAY }] : []),
    ]
  } else {
    const part = (label: '5H' | '7D', w: QuotaWindow | undefined): Run[] =>
      w ? gauge(label, w.pct, resetText(w.resetsAt, now)) : [{ text: `${label} --`, color: GRAY }]
    curRuns = [curBadge, ...part('5H', curSt.five), SEP, ...part('7D', curSt.week)]
  }

  const others = entries.filter(k => k.id !== curKey.id)
  const backupRuns: Run[] = []
  for (let i = 0; i < others.length; i++) {
    if (i > 0) backupRuns.push({ text: ' ', color: GRAY })
    backupRuns.push(...backupBadgeRuns(others[i]!, byId.get(others[i]!.id), now))
  }

  return backupRuns.length > 0 ? [...curRuns, SEP, ...backupRuns] : curRuns
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (!isZai(await $.env.get('ANTHROPIC_BASE_URL'))) return started

    const entries = await initPool($)
    if (entries.length > 1) {
      const rememberedId = await readStoredActiveId($)
      const initial = (rememberedId ? entries.find(k => k.id === rememberedId) : undefined) ?? entries[0]!
      await switchTo($, initial, { persist: false })
      // One reading at the start: a session that draws no line never polls, so
      // this is the only check before a request fails.
      polledAt = await $.clock.now()
      void refreshQuota($).catch(() => {})
    } else if (entries.length === 1) {
      await update($, active, () => entries[0]!.id)
    }

    try {
      await $.command.register({
        name: 'zai',
        description: '查看智谱账号额度或切换账号（/zai [switch|1|2]）',
        argumentHint: '[switch | 1 | 2]',
        immediate: true,
      })
    } catch {}

    $.clock.every(DRAWN_CHECK_MS, () => void poll($).catch(() => {}))

    return started
  })

  on('command.run', { command: 'zai' }, async ($, e) => {
    if (!isZai(await $.env.get('ANTHROPIC_BASE_URL'))) {
      return { text: '当前会话未连接到智谱 zai。' }
    }
    const entries = await ensurePool($)
    if (entries.length === 0) return { text: '当前会话未配置智谱 API Key。' }

    const arg = (e.args ?? '').trim()
    const byId = await refreshQuota($, { autoSwitch: false, force: true })
    const now = await $.clock.now()
    const cur = (await requestKey($)) ?? entries[0]!

    if (!arg || arg.toLowerCase() === 'status') {
      return { text: formatZaiTable(entries, byId, cur.id, now) }
    }

    if (entries.length < 2) {
      return { text: '当前只配置了 1 个智谱账号，无法切换。请在 settings.zai.json 中配置 ZAI_AUTH_TOKENS。' }
    }

    let target: ZaiKey | undefined
    if (arg.toLowerCase() === 'switch' || arg.toLowerCase() === 'next') {
      const exclude = new Set([cur.id])
      target =
        pickStickyAccount(entries, byId, cur.id, now, { requireKnownQuota: false, excludeIds: exclude }) ??
        entries[(entries.findIndex(k => k.id === cur.id) + 1) % entries.length]
    } else {
      target = findPoolAccount(entries, arg)
      if (!target) {
        const opts = entries.map(k => (k.shortId ? `${k.name} (${k.shortId})` : k.name)).join(', ')
        return { text: `未找到账号 "${arg}"，可选: ${opts}` }
      }
    }

    if (!target || target.id === cur.id) {
      return { text: `当前已经在使用 ${cur.name}。\n${formatZaiTable(entries, byId, cur.id, now)}` }
    }

    const refused = await switchTo($, target, { persist: true, clearCooldown: true })
    if (refused) return { text: `没有切到 ${target.name}：${refused}\n${formatZaiTable(entries, byId, cur.id, now)}` }
    const st = accountLimitState(byId.get(target.id), now)
    const warn = st.blockedLabel ? `（注意：该号当前 ${st.blockedLabel}）` : ''
    const idPart = target.shortId ? ` (${target.shortId})` : ''
    return {
      text: `已切换到 ${target.name}${idPart}${warn}\n${formatZaiTable(entries, byId, target.id, now)}`,
    }
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      await update($, steps, () => [])
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    pluginPrompt = e.origin?.kind === 'plugin'
    const r = await next(e)
    if (r.drop !== undefined) pluginPrompt = false
    return r
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      pluginTurn = pluginPrompt ? e.turnId : undefined
      pluginPrompt = false
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    const isPluginTurn = isMain && e.turnId === pluginTurn
    const entries = isZai(await $.env.get('ANTHROPIC_BASE_URL')) ? await ensurePool($) : []
    const sessionId = isMain && !isPluginTurn ? await $.session.id() : ''
    const tried = new Set<string>()
    let originEntry: ZaiKey | undefined
    let speculativeFrom: ZaiKey | null = null
    let confirmedAnyFull = false

    for (let attempt = 0; attempt < Math.max(1, entries.length); attempt++) {
      const cur = await requestKey($)
      if (cur) {
        tried.add(cur.id)
        originEntry ??= cur
      }
      const canFailover = entries.length > 1 && tried.size < entries.length

      const sentAt = isMain && !isPluginTurn ? await $.clock.now() : 0
      let firstAt: number | undefined
      let secondAt: number | undefined
      let stop: { chunk: TurnStepStopChunk; at: number } | undefined
      const pendingEngine: TurnStepChunk[] = []
      let flushed = false

      const stream = next(e)
      let r = await stream.next()
      while (!r.done) {
        if (isMain && !isPluginTurn) {
          if (firstAt === undefined) firstAt = await $.clock.now()
          else secondAt ??= await $.clock.now()
          if (r.value.kind === 'stop') stop = { chunk: r.value, at: await $.clock.now() }
        }
        if (canFailover && !flushed && r.value.kind === 'engine') {
          pendingEngine.push(r.value)
        } else {
          if (!flushed && pendingEngine.length > 0) {
            for (const c of pendingEngine) yield c
            pendingEngine.length = 0
          }
          flushed = true
          yield r.value
        }
        r = await stream.next()
      }

      const failed = r.value.stopReason === null && !flushed

      if (failed && canFailover && cur && !next.signal.aborted) {
        const byId = await refreshQuota($, { autoSwitch: false, force: true })
        const now = await $.clock.now()
        const curState = accountLimitState(byId.get(cur.id), now)
        const backup = pickStickyAccount(entries, byId, cur.id, now, {
          requireKnownQuota: false,
          excludeIds: tried,
        })
        let switched = false
        if (backup) {
          if (curState.blockedLabel !== null) {
            confirmedAnyFull = true
            switched = !(await switchTo($, backup, {
              persist: true,
              toast: `zai ${cur.name} ${curState.blockedLabel}，已切到 ${backup.name} 重试`,
            }))
          } else {
            speculativeFrom ??= cur
            switched = !(await switchTo($, backup, { persist: false }))
          }
        }
        if (switched) continue
      }

      if (failed && speculativeFrom && !confirmedAnyFull && originEntry && cur && cur.id !== originEntry.id) {
        await switchTo($, originEntry, { persist: false })
      } else if (!failed && speculativeFrom && cur && cur.id !== speculativeFrom.id) {
        const now = await $.clock.now()
        for (const failedId of tried) {
          if (failedId !== cur.id) cooldowns.set(failedId, now + COOLDOWN_MS)
        }
        await switchTo($, cur, {
          persist: true,
          toast: `zai ${speculativeFrom.name} 请求失败，已切到 ${cur.name} 恢复`,
        })
      }

      if (pendingEngine.length > 0) {
        for (const c of pendingEngine) yield c
      }

      if (isMain && !isPluginTurn) {
        const stalled = firstAt !== undefined && secondAt !== undefined && secondAt - firstAt > STALL_MS
        const served = (r.value.serverToolUses?.length ?? 0) > 0
        const step =
          stop && firstAt !== undefined && !stalled && !served
            ? stepOf(sessionId, stop.chunk, sentAt, firstAt, stop.at)
            : undefined
        if (step) await update($, steps, held => [...(held ?? []).filter(s => s.sessionId === sessionId), step].slice(-KEEP))
        if (stop && askedAfterRequest !== sessionId) {
          askedAfterRequest = sessionId
          if (!(await read($, quota))?.accounts.some(a => a.isCurrent && a.windows.length > 0)) polledAt = undefined
        }
      }

      return r.value
    }

    return yield* next(e)
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (!isZai(await $.env.get('ANTHROPIC_BASE_URL'))) return next(e)
    drawn = true
    const hint = await next(e)
    const [sessionId, id, timed, held, activeId, usage, now] = await Promise.all([
      $.session.id(),
      $.session.model(),
      read($, steps),
      read($, quota),
      read($, active),
      $.session.usage(),
      $.clock.now(),
    ])
    const { Box, Text } = $.ui.resolve(e)

    const { tokens, window } = usage.context
    const ctx: Run[] = tokens === undefined || window <= 0 ? [{ text: 'CTX --', color: GRAY }] : gauge('CTX', (tokens / window) * 100, '')
    const accounts = (held?.accounts ?? []).filter((a: Account) => Array.isArray(a.windows))
    const speed = speedOf((timed ?? []).filter(s => s.sessionId === sessionId))
    const tps: Run[] = speed
      ? [
          { text: 'TPS ', color: GRAY },
          { text: speed.tps.toFixed(0), color: WHITE, bold: true },
          { text: ' TTFT ', color: GRAY },
          { text: `${speed.ttft.toFixed(1)}s`, color: WHITE },
        ]
      : [{ text: 'TPS --', color: GRAY }]
    const qRuns =
      pool.length > 1
        ? multiQuotaRuns(pool, accounts, activeId, now)
        : singleQuotaRuns(accounts, id, now)
    const runs: Run[] = [
      ...(id ? [{ text: `${modelLabel(id, true)} `, color: LBLUE, bold: true }] : []),
      ...ctx,
      SEP,
      ...qRuns,
      SEP,
      ...tps,
    ]
    const line = (
      <Text wrap="truncate-end">
        {...runs.filter(r => r.text).map(r => (r.color ? <Text color={r.color} bold={r.bold}>{r.text}</Text> : r.text))}
      </Text>
    )

    return (
      <Box flexDirection="row" flexWrap="wrap">
        {line}
        <Box marginLeft={2}>{hint}</Box>
      </Box>
    )
  })
}
