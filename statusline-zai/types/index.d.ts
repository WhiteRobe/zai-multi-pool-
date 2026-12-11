/** One main-loop model request, timed on its stream. */
export type Step = {
  /** The session it was made in (`$.session.id()`): another session's do not count. */
  sessionId: string
  model: string
  /** Output tokens, thinking included. */
  out: number
  /** Milliseconds from sending the request to its first event. */
  ttft: number
  /** Milliseconds from the first event to the stop. */
  gen: number
}

/** A rate-limit window as a quota line draws it. */
export type QuotaWindow = {
  /** What the line calls it: `5H`, `7D`, or the model a scoped window is for (`Fable`). */
  label: string
  /** The model family the window alone limits, as an id spells it (`fable`,
   *  `fable-5-1`); null for an account-wide window. */
  model: string | null
  /** Percent used, 0 to 100. */
  pct: number
  /** When it resets (epoch ms); null when the reading does not say. */
  resetsAt: number | null
}

export type Account = {
  /** Non-secret stable identifier for pool matching (never holds the secret suffix). */
  id?: string
  /** Short identifier shown by /zai (e.g. first 8 chars of the key id). */
  shortId?: string
  name: string
  /** The plan as a line names it (`Max`, `Ultra`, `Pro`, `Free`); '' when unknown. */
  tier: string
  /** The account this session runs on. */
  isCurrent: boolean
  /** Five-hour first, then weekly, then the model-scoped ones. A window the
   *  account does not report is absent, not zero. */
  windows: QuotaWindow[]
  /** When this account's reading was last fetched successfully (epoch ms). */
  checkedAt?: number
  /** The gateway's provider name (`claude`, `kiro`, …); absent for a claude.ai login. */
  provider?: string
  /** Credits left of the plan, trial and bonus allowances together, for an
   *  account metered in credits (Kiro); null or absent when it is not. */
  credit?: Credit | null
  /** Present when the gateway cannot use the account now (cooling, exhausted,
   *  unavailable): when it comes back (epoch ms), null when that is unknown. */
  heldUntil?: number | null
}

/** Credits left and the allowance they are out of, both ≥ 0, left ≤ limit. */
export type Credit = { left: number; limit: number }

/** The last good quota reading and when it was taken (epoch ms). */
export type Quota = { accounts: Account[]; at: number }

declare module 'claude-code' {
  interface PluginState {
    'statusline-zai': { steps: Step[]; quota: Quota | null; active: string | null }
  }
}
