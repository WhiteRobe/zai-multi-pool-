// The status line's figures as plain functions: colors, bars, labels and the
// generation speed. The quota readings are in quota.ts, the lines drawn from
// them in quota-lines.ts. Nothing here touches `$`.

import type { Step } from '../types'

// ─── Colors ──────────────────────────────────────────────────────────────────

export const GRAY = '#8c8c8c'
export const WHITE = '#dcdcdc'
export const LBLUE = '#64b4ff'
export const TRACK = '#484854' // the unfilled part of a bar
export const RED = '#c83737' // the gradient's end: nothing left

type Rgb = readonly [number, number, number]

// Low usage is a near-white cool gray (unobtrusive); rising usage deepens
// through amber and orange to red (alarming).
const GRADIENT: readonly (readonly [number, Rgb])[] = [
  [0.0, [200, 205, 215]],
  [0.45, [175, 170, 150]],
  [0.7, [205, 150, 70]],
  [0.88, [210, 105, 50]],
  [1.0, [200, 55, 55]],
]

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const hex = (rgb: readonly number[]) => '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('')

export function colorForPct(pct: number): string {
  const p = clamp(pct, 0, 100) / 100
  for (let i = 0; i < GRADIENT.length - 1; i++) {
    const [s0, c0] = GRADIENT[i]!
    const [s1, c1] = GRADIENT[i + 1]!
    if (p <= s1) {
      const t = s1 > s0 ? (p - s0) / (s1 - s0) : 0
      return hex(c0.map((c, k) => c + (c1[k]! - c) * t))
    }
  }
  return hex(GRADIENT[GRADIENT.length - 1]![1])
}

// ─── Bars and labels ─────────────────────────────────────────────────────────

/**
 * A bar of `width` cells, rounded to whole cells: solid █, then a dotted ░
 * track. A partial cell's eighth block leaves the rest of its cell empty, a gap
 * before the track, so there is none; the percentage beside the bar is exact.
 */
export function bar(pct: number, width: number): { filled: string; track: string } {
  const full = Math.round((clamp(pct, 0, 100) / 100) * width)
  return { filled: '█'.repeat(full), track: '░'.repeat(width - full) }
}

/** Compact token count: 92345 -> '92k', 1500000 -> '1.5M'. The unit follows
 *  the rounded figure, so 999_500 is '1.0M', never '1000k'. */
export function fmtK(n: number): string {
  const k = Math.round(n / 1_000)
  if (k >= 1_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${k}k`
  return String(n)
}

// East Asian wide and full-width characters, the supplementary ideographs and
// the emoji drawn as emoji take two terminal columns; combining marks, joiners
// and variation selectors none. Per code point: a ZWJ sequence or a flag still
// counts each of its parts.
const WIDE =
  /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}]|\p{Emoji_Presentation}/u
const ZERO = /[\p{Mn}\p{Me}\u200B-\u200D\u2060\uFE00-\uFE0F\uFEFF]/u
export const columns = (text: string) =>
  [...text].reduce((n, ch) => n + (ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1), 0)

/** Columns an account name may take on a quota line. */
export const NAME_COLUMNS = 16

/** `text` cut to `max` columns, an ellipsis taking the last one when it is cut. */
function cut(text: string, max: number): string {
  if (columns(text) <= max) return text
  let kept = ''
  for (const ch of text) {
    if (columns(kept + ch) > max - 1) break
    kept += ch
  }
  return `${kept}…`
}

/** 'claude-opus-5-5' -> 'Opus 5.5', with ' (1M context)' for a [1m] id; `short`
 *  where the line has no room: ' 1M', and an id it cannot name cut to
 *  NAME_COLUMNS. */
export function modelLabel(id: string, short = false): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id)
  const family = m?.[1]
  if (!m || !family) return short ? cut(id, NAME_COLUMNS) : id
  const name = `${family[0]!.toUpperCase()}${family.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
  return m[4] ? `${name}${short ? ' 1M' : ' (1M context)'}` : name
}

/** An account name as a quota line shows it: an email's local part, cut to
 *  NAME_COLUMNS columns with an ellipsis, so one long name does not push every
 *  line's quota to the right. */
export function displayName(name: string): string {
  const at = name.indexOf('@')
  return cut(at > 0 ? name.slice(0, at) : name, NAME_COLUMNS)
}

/** A time as a line writes it, local: 'HH:MM' on the day of `now`, else 'MM-DD HH:MM'. */
export function clockText(at: number, now: number): string {
  const d = new Date(at)
  const today = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return sameDay ? time : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}`
}

/** When a window resets, local time: 'HH:MM' within a day of `now`, 'MM-DD'
 *  past it; '' when the reset is unknown. */
export function resetText(at: number | null, now: number): string {
  if (at === null) return ''
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return at - now < 24 * 3_600_000 ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ─── Generation speed ────────────────────────────────────────────────────────

export const SPEED_WINDOW = 10 // newest requests averaged, all of the latest one's model

/**
 * Output tokens per second and the median TTFT in seconds over the newest
 * requests, or null before one is timed. Speed is weighted by tokens (Σ tokens
 * / Σ generation time), so a short tool call counts less than a long answer.
 */
export function speedOf(steps: readonly Step[]): { tps: number; ttft: number } | null {
  const last = steps[steps.length - 1]
  if (!last) return null
  const recent = steps.filter(s => s.model === last.model).slice(-SPEED_WINDOW)
  const gen = recent.reduce((n, s) => n + s.gen, 0)
  if (gen <= 0) return null
  const out = recent.reduce((n, s) => n + s.out, 0)
  const ttfts = recent.map(s => s.ttft).sort((a, b) => a - b)
  const mid = Math.floor(ttfts.length / 2)
  const ttft = ttfts.length % 2 ? ttfts[mid]! : (ttfts[mid - 1]! + ttfts[mid]!) / 2
  return { tps: (out / gen) * 1000, ttft: ttft / 1000 }
}

/** 7652 -> '7,652'; fractions of a credit are rounded away. */
export function fmtCredits(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}
