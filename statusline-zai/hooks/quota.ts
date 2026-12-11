// The quota readings and multi-account failover policy behind statusline-zai.
// Nothing here touches `$`.

import type { Account, QuotaWindow } from '../types'
import { clamp, resetText } from './figures'

type Reading = Pick<QuotaWindow, 'pct' | 'resetsAt'>

/** Whether a window reset after it was read: the reading says nothing about now. */
export const hasReset = (w: Reading, now: number) => w.resetsAt !== null && w.resetsAt <= now

// ─── Which windows a session's model spends ──────────────────────────────────

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

export function appliesTo(w: QuotaWindow, id: string | undefined): boolean {
  if (w.model === null) return true
  if (!id || !w.model) return false
  return `-${slug(id.replace(/\[.*$/, ''))}-`.includes(`-${w.model}-`)
}

export const liveWindows = (account: Account, id: string | undefined, now: number): QuotaWindow[] =>
  account.windows.filter(w => appliesTo(w, id) && !hasReset(w, now))

export const tightest = (windows: readonly QuotaWindow[]): QuotaWindow | undefined =>
  windows.reduce<QuotaWindow | undefined>((held, w) => (held && held.pct > w.pct ? held : w), undefined)

// ─── zai's Coding Plan & multi-account pool ──────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

const ZAI_QUOTA_URLS = new Map<string, string>([
  ['open.bigmodel.cn', 'https://open.bigmodel.cn/api/monitor/usage/quota/limit'],
  ['api.z.ai', 'https://api.z.ai/api/monitor/usage/quota/limit'],
])

function quotaUrlOf(baseUrl: string | undefined): string | null {
  try {
    return ZAI_QUOTA_URLS.get(new URL(baseUrl ?? '').hostname.toLowerCase()) ?? null
  } catch {
    return null
  }
}

export const isZai = (baseUrl: string | undefined): boolean => quotaUrlOf(baseUrl) !== null

export function zaiRequestFor(
  baseUrl: string | undefined,
  token: string | undefined,
): { url: string; headers: Record<string, string> } | null {
  const url = quotaUrlOf(baseUrl)
  const key = (token ?? '').trim()
  // Bare key: zai's monitor gateway rejects Bearer-prefixed Authorization.
  return url && key ? { url, headers: { Authorization: key } } : null
}

export function zaiOf(
  baseUrl: string | undefined,
  authToken: string | undefined,
  apiKey: string | undefined,
): { url: string; headers: Record<string, string> } | null {
  return zaiRequestFor(baseUrl, (authToken ?? '').trim() || (apiKey ?? '').trim())
}

export type ZaiKey = {
  /** Non-secret stable identifier kept in $.store / $.state. */
  id: string
  /** Up to 8 chars of the key's public prefix for /zai output; '' when none. */
  shortId: string
  /** Display badge ('#1', '#2', or custom 'name=key' label). */
  name: string
  /** Raw API key, kept strictly in module memory. */
  token: string
}

/** Extract a non-secret identifier from a zai key (`<publicId>.<secret>`). */
export function keyIdOf(token: string, index: number): { id: string; shortId: string } {
  const trimmed = token.trim()
  const dot = trimmed.indexOf('.')
  if (dot >= 8) {
    const prefix = trimmed.slice(0, dot)
    return { id: prefix, shortId: prefix.slice(0, 8) }
  }
  return { id: `slot:${index + 1}`, shortId: '' }
}

/** Parse ZAI_AUTH_TOKENS (comma/semicolon/newline list, optional `name=key`) merged with the active key. */
export function parseZaiPool(
  tokensEnv: string | undefined,
  authToken: string | undefined,
  apiKey: string | undefined,
): ZaiKey[] {
  const rawEntries: { customName?: string; token: string }[] = []
  const seen = new Set<string>()
  const push = (token: string, customName?: string) => {
    const t = token.trim()
    if (!t || seen.has(t)) return
    seen.add(t)
    rawEntries.push({ customName, token: t })
  }

  for (const part of (tokensEnv ?? '').split(/[,;\n]+/)) {
    const item = part.trim()
    if (!item) continue
    const eq = item.indexOf('=')
    if (eq > 0 && eq < item.length - 1) {
      const label = item.slice(0, eq).trim()
      const value = item.slice(eq + 1).trim()
      if (label && value && !/[.\s]/.test(label)) {
        push(value, label)
        continue
      }
    }
    push(item)
  }

  const primary = (authToken ?? '').trim() || (apiKey ?? '').trim()
  if (primary && !seen.has(primary)) {
    rawEntries.unshift({ token: primary })
  }

  const usedIds = new Set<string>()
  return rawEntries.map((entry, idx) => {
    const base = keyIdOf(entry.token, idx)
    const id = usedIds.has(base.id) ? `${base.id}:${idx + 1}` : base.id
    usedIds.add(id)
    return {
      id,
      shortId: base.shortId,
      name: entry.customName || `#${idx + 1}`,
      token: entry.token,
    }
  })
}

const PLAN_LIMIT_TYPES = new Set(['TOKENS_LIMIT', 'CREDIT_LIMIT'])
const FIVE = { label: '5H', unit: 3, number: 5 } as const
const WEEK = { label: '7D', unit: 6, number: 1 } as const

function isWindow(item: Record<string, unknown>, unit: number, number: number): boolean {
  const n = finite(item.number)
  return finite(item.unit) === unit && (n === null || n === number)
}

const isUnkeyed = (item: Record<string, unknown>): boolean => finite(item.unit) === null && finite(item.number) === null

function windowOfLimit(item: Record<string, unknown>, label: string): QuotaWindow | null {
  const pct = finite(item.percentage)
  if (pct === null) return null
  const at = finite(item.nextResetTime)
  return { label, model: null, pct: clamp(pct, 0, 100), resetsAt: at !== null && at > 0 ? at : null }
}

export function quotaWindowsFromZai(report: unknown): QuotaWindow[] | null {
  if (!isRecord(report) || report.success !== true) return null
  const limits = isRecord(report.data) ? report.data.limits : report.limits
  if (!Array.isArray(limits)) return null
  const plan = limits.filter((l): l is Record<string, unknown> => isRecord(l) && PLAN_LIMIT_TYPES.has(String(l.type)))
  const read = (item: Record<string, unknown> | undefined, w: { label: string }) => (item ? windowOfLimit(item, w.label) : null)
  const fiveHour = plan.find(l => isWindow(l, FIVE.unit, FIVE.number)) ?? plan.find(isUnkeyed)
  const weekly = plan.find(l => isWindow(l, WEEK.unit, WEEK.number))
  const windows = [read(fiveHour, FIVE), read(weekly, WEEK)].filter((w): w is QuotaWindow => w !== null)
  return windows.length ? windows : null
}

export function quotaFromZai(report: unknown): Account[] | null {
  const windows = quotaWindowsFromZai(report)
  return windows ? [{ name: 'zai', tier: '', isCurrent: true, windows }] : null
}

// ─── Per-account limit status & sticky failover ──────────────────────────────

export const windowOf = (account: Account, label: '5H' | '7D', now: number): QuotaWindow | undefined => {
  const w = account.windows.find(w => w.model === null && w.label === label)
  return w && !hasReset(w, now) ? w : undefined
}

const pctOf = (account: Account, label: '5H' | '7D', now: number) => windowOf(account, label, now)?.pct

export type WindowLimitState = {
  five?: QuotaWindow
  week?: QuotaWindow
  fiveFull: boolean
  weekFull: boolean
  held: boolean
  /** Specific reason the account cannot accept requests now, or null if usable. */
  blockedLabel: string | null
  /** Earliest epoch ms when all active blockers clear, or null if usable / unknown. */
  backAt: number | null
}

export function accountLimitState(account: Account | undefined, now: number): WindowLimitState {
  if (!account) return { fiveFull: false, weekFull: false, held: false, blockedLabel: null, backAt: null }
  const five = windowOf(account, '5H', now)
  const week = windowOf(account, '7D', now)
  const fiveFull = five !== undefined && five.pct >= 100
  const weekFull = week !== undefined && week.pct >= 100
  const held = account.heldUntil !== undefined && (account.heldUntil === null || account.heldUntil > now)

  if (fiveFull || weekFull) {
    const blockedLabel = fiveFull && weekFull ? '5H/7D满' : fiveFull ? '5H满' : '7D满'
    const fullWindows = [fiveFull ? five : undefined, weekFull ? week : undefined].filter((w): w is QuotaWindow => !!w)
    const backAt = fullWindows.some(w => w.resetsAt === null)
      ? null
      : Math.max(...fullWindows.map(w => w.resetsAt!))
    return { five, week, fiveFull, weekFull, held, blockedLabel, backAt }
  }

  if (held) {
    return { five, week, fiveFull: false, weekFull: false, held: true, blockedLabel: '冷却中', backAt: account.heldUntil ?? null }
  }

  return { five, week, fiveFull: false, weekFull: false, held: false, blockedLabel: null, backAt: null }
}

/** Sticky primary-backup pick: keeps `currentId` while usable; otherwise picks the next usable key. */
export function pickStickyAccount(
  pool: readonly ZaiKey[],
  accountsById: ReadonlyMap<string, Account>,
  currentId: string | null,
  now: number,
  options: { requireKnownQuota?: boolean; excludeIds?: ReadonlySet<string> } = {},
): ZaiKey | null {
  if (pool.length === 0) return null
  const startIdx = Math.max(0, pool.findIndex(k => k.id === currentId))
  const current = pool[startIdx]!
  const requireKnown = options.requireKnownQuota === true

  const isCandidate = (k: ZaiKey, needLive: boolean): boolean => {
    if (options.excludeIds?.has(k.id)) return false
    const acct = accountsById.get(k.id)
    const st = accountLimitState(acct, now)
    if (st.blockedLabel !== null) return false
    if (needLive && !st.five && !st.week) return false
    return true
  }

  if (isCandidate(current, false)) return current

  // Pass 1: prefer an account with confirmed usable quota.
  for (let offset = 1; offset < pool.length; offset++) {
    const k = pool[(startIdx + offset) % pool.length]!
    if (isCandidate(k, true)) return k
  }

  // Pass 2 (emergency failover): try an unread backup if quota endpoint failed.
  if (!requireKnown) {
    for (let offset = 1; offset < pool.length; offset++) {
      const k = pool[(startIdx + offset) % pool.length]!
      if (isCandidate(k, false)) return k
    }
  }

  return null
}

/** Resolve `/zai <arg>` target by 1-based number, label, or key id prefix. */
export function findPoolAccount(pool: readonly ZaiKey[], raw: string): ZaiKey | undefined {
  const q = raw.trim().toLowerCase()
  if (!q) return undefined
  const numMatch = /^#?(\d+)$/.exec(q)
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1
    if (idx >= 0 && idx < pool.length) return pool[idx]
  }
  const byName = pool.find(k => k.name.toLowerCase() === q)
  if (byName) return byName
  if (q.length >= 4) {
    const byId = pool.find(k => k.id.toLowerCase().startsWith(q) || (k.shortId && k.shortId.toLowerCase().startsWith(q)))
    if (byId) return byId
  }
  return undefined
}

/** Render a multi-line quota table for `/zai`. */
export function formatZaiTable(
  pool: readonly ZaiKey[],
  accountsById: ReadonlyMap<string, Account>,
  activeId: string | null,
  now: number,
): string {
  if (pool.length === 0) return '当前会话未配置智谱 API Key。'
  const lines = pool.map(k => {
    const isCurrent = k.id === activeId
    const acct = accountsById.get(k.id)
    const st = accountLimitState(acct, now)
    const fmtWin = (label: '5H' | '7D', w: QuotaWindow | undefined) => {
      if (!w) return `${label} --`
      const pct = `${Math.round(w.pct)}%`.padStart(4)
      const reset = resetText(w.resetsAt, now)
      return reset ? `${label} ${pct} ${reset}` : `${label} ${pct}`
    }
    const tags: string[] = []
    if (isCurrent) tags.push('当前')
    if (st.blockedLabel) {
      const back = resetText(st.backAt, now)
      tags.push(back ? `${st.blockedLabel} 恢复 ${back}` : st.blockedLabel)
    } else if (st.five || st.week) {
      if (!isCurrent) tags.push('可用')
    } else {
      tags.push('无额度数据')
    }
    const marker = isCurrent ? '*' : ' '
    const idPart = k.shortId ? ` (${k.shortId})` : ''
    return `${marker} ${k.name}${idPart}  ${fmtWin('5H', st.five)} · ${fmtWin('7D', st.week)}  [${tags.join(' · ')}]`
  })
  if (pool.length > 1) {
    const hints = pool.map((_, i) => `/zai ${i + 1}`).join(' | ')
    lines.push(`切换: /zai switch | ${hints}`)
  }
  return lines.join('\n')
}

// ─── Legacy single-pool summary (kept for single-account mode & unit tests) ──

const usable = (account: Account, id: string | undefined, now: number) =>
  account.heldUntil === undefined && liveWindows(account, id, now).every(w => w.pct < 100)

function backAt(account: Account, id: string | undefined, now: number): number | null {
  if (account.heldUntil !== undefined) return account.heldUntil
  const full = liveWindows(account, id, now).filter(w => w.pct >= 100)
  if (full.some(w => w.resetsAt === null)) return null
  return full.length ? Math.max(...full.map(w => w.resetsAt!)) : null
}

export type PoolPick =
  | { kind: 'windows'; five?: QuotaWindow; week?: QuotaWindow; fiveAt: number | null; weekAt: number | null }
  | { kind: 'none'; backAt: number | null }
  | { kind: 'unknown' }

export function poolPick(accounts: readonly Account[], id: string | undefined, now: number): PoolPick {
  const metered = accounts.filter(a => pctOf(a, '5H', now) !== undefined || pctOf(a, '7D', now) !== undefined)
  if (!metered.length) return { kind: 'unknown' }
  const open = metered.filter(a => usable(a, id, now))
  if (!open.length) {
    const times = metered.map(a => backAt(a, id, now)).filter((t): t is number => t !== null)
    return { kind: 'none', backAt: times.length ? Math.min(...times) : null }
  }
  const least = (label: '5H' | '7D') => {
    let best: { w: QuotaWindow; current: boolean } | undefined
    for (const a of open) {
      const w = windowOf(a, label, now)
      if (w && (!best || w.pct < best.w.pct || (w.pct === best.w.pct && a.isCurrent && !best.current))) best = { w, current: a.isCurrent }
    }
    return best?.w
  }
  const soonest = (label: '5H' | '7D') => {
    const times = open
      .map(a => windowOf(a, label, now)?.resetsAt)
      .filter((t): t is number => typeof t === 'number')
    return times.length ? Math.min(...times) : null
  }
  return { kind: 'windows', five: least('5H'), week: least('7D'), fiveAt: soonest('5H'), weekAt: soonest('7D') }
}
