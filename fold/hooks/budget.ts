// The mod's arithmetic, kept pure (no engine calls) so it can be tested on its own:
// the lines (budget, heads-up, ceiling, emergency), the size estimate's calibration,
// and how much of a tool result the model actually reads.

export type Cfg = { budget: number; target: number; headsUp: number; ceiling: number; tail: number }

/** What a session can actually fill: Claude Code keeps up to 20k of the window for the reply
 *  (24k here, with a margin) and stops the session before the window is full (a 200k window
 *  stopped at 176k). Every line below is a share of this, not of the window. */
export const usableOf = (window: number) => Math.max(Math.round(0.5 * window), window - 24_000)

export function cfgFor(window: number, budgetOverride: number | null = null): Cfg {
  const usable = usableOf(window)
  const budget = budgetOverride ?? Math.min(400_000, Math.round(0.8 * usable))
  // past the ceiling a Doctor is asked for and deferral stops applying
  const ceiling = Math.min(600_000, Math.round(0.9 * usable), Math.max(budget, Math.round(1.5 * budget)))
  return { budget, target: Math.round(0.75 * budget), headsUp: Math.round(0.875 * budget), ceiling, tail: Math.round(0.25 * budget) }
}

/** Past this line, mid-turn, the running turn is paused so it can't reach the hard limit. */
export function emergencyFor(window: number, c: Cfg, override: number | null = null): number {
  if (override) return override
  const usable = usableOf(window)
  return Math.min(Math.round(0.95 * usable), Math.max(c.ceiling + Math.round(0.05 * usable), Math.round(0.8 * usable)))
}

// ── calibration ──
// The text estimate counts message text only (chars / 3.4); real usage also holds the system
// prompt, tool schemas and the model's own tokenizer (it ran 2x high on one model, low on
// another). real ≈ fixed + k·estimate, learned at each turn end: "fixed" from a small turn
// (nearly all of it is fixed), k from a large one. A plain ratio would count the fixed part
// again on every token.
export type Calib = { k: number; fixed: number }
export const NO_CALIB: Calib = { k: 1, fixed: 0 }
export const calibrate = (c: Calib, estimated: number) => Math.round(c.fixed + c.k * estimated)
const kOk = (k: number) => k > 0.3 && k < 3
const fixedOk = (f: number) => f >= 0 && f < 200_000

/** One turn end's reading folded into the calibration. */
export function learnCalib(c: Calib, real: number, estimated: number): Calib {
  if (!(real > 0)) return c
  let { k, fixed } = c
  const f = Math.max(0, real - estimated)
  if (estimated < 5000 && fixedOk(f)) fixed = f   // re-learned, e.g. after a model switch
  if (estimated > 10_000) {   // fixed unknown (a resumed session): k comes out high, which only errs safe
    const k2 = (real - fixed) / estimated
    if (kOk(k2)) k = k2
  }
  return { k, fixed }
}

/** A saved calibration, trusted only if it agrees with the reading it was saved with
 *  (a hand-edited or torn file is ignored). */
export function trustCalib(saved: any, c: Calib = NO_CALIB): Calib {
  const s = saved ?? {}
  const fits = s.real > 0 && s.estimated > 0 && Math.abs(s.fixed + s.k * s.estimated - s.real) <= 0.1 * s.real + 2000
  if (!fits) return c
  return { k: kOk(s.k) ? s.k : c.k, fixed: fixedOk(s.fixed) ? s.fixed : c.fixed }
}

// ── tool results ──

/** Tokens the model reads from a tool result: its text, never an image's or a PDF's base64
 *  (a 1 MB image would otherwise count as ~390k). */
export function resultTokens(r: any): number {
  try {
    const t = r?.text
    const n = typeof t === 'string' ? t.length
      : JSON.stringify(r?.result ?? '', (k, v) => (k === 'base64' || k === 'data') ? '' : v).length
    return Math.round(n / 3.5)
  } catch { return 0 }
}

/** Results since the last real usage reading. Usage is the last request's, so it doesn't
 *  move between parallel tool calls that return together: their sizes add up until it does
 *  (a 200k drill: seven parallel reads took 47k to the hard stop). */
export class Pending {
  base = -1
  sum = 0
  /** The context as it will be at the next request: usage plus everything since. */
  add(usageTokens: number, tokens: number): number {
    if (usageTokens !== this.base) { this.base = usageTokens; this.sum = 0 }
    this.sum += tokens
    return usageTokens + this.sum
  }
  reset() { this.base = -1; this.sum = 0 }
}
