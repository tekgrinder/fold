import { atom, read, update } from 'claude-code'
import type { Register, SessionMessage } from 'claude-code'
import type { FoldPlan } from '../types'
import { MARKER, own, said } from './norm'
import { type Cfg, cfgFor as cfgOf, emergencyFor as emergencyOf, type Calib, NO_CALIB, calibrate, learnCalib, trustCalib, resultTokens, Pending } from './budget'

// fold — context that the agent edits itself, as a Claude Code mod.
//
// HOW: the agent writes first-person memories of past turns (tool `remember`). When context
// passes the budget, after a turn, the companion plugin fold-trigger calls $.session.compact()
// and this mod ANSWERS the session.compact event itself: every kept message is handed back
// whole with its engine handle; each folded span becomes a marker (user) + the agent's own
// memory (assistant). Claude Code's summarizer never runs for a fold.
//
// SAFETY INVARIANTS (any doubt -> { skip }; never a lost memory):
//  S1 a span folds only if it has a memory for exactly that span whose stored keys match the
//     current turns' text: the agent's own, or a Doctor's signed note (in the user slot, never
//     in the agent's voice; the agent's own memory for the span always wins)
//  S2 the span's verbatim content is archived and read back identically BEFORE folding
//  S3 kept messages are returned as received (same objects, same handles)
//  S4 the result is checked: each built marker follows an assistant entry and each built
//     memory precedes a user one, and the fold adds no structural problem the engine's own
//     list didn't already have (it legitimately logs one response as several assistant
//     entries). Any violation -> skip.
//  S0 this module never calls $.session.compact itself (its own call would skip its own
//     handler and reach core's summarizer); the companion plugin fold-trigger does.
//  S5 any exception -> skip. Subagent compaction (e.agentId) passes through untouched;
//     `precompute` is skipped. For the main conversation, next(e) (Claude Code's summary)
//     is reached only as the last resort: lastResort 'summary' (the default), nothing with
//     a memory to fold, and either the engine at its limit (past the emergency line) or a
//     person's /compact. With 'never', or below the line, it's a skip. A .catch turns a
//     throw or budget overrun into a skip (an error never summarizes).
//  S6 the newest turns (tail) and the current turn never fold, nor do pinned turns. Turn ⟨#0⟩ folds
//     only by the agent's own memory (userConfig firstTurn 'agent', the default; 'keep' never), is never
//     asked about in notices, and a Doctor never folds it.
//     One exception, at the hard limit with lastResort 'summary' and nothing else to fold: the agent's
//     own memories fold over its pins and the tail (told so), rather than a summary of everything.
//  S7 memories, pins, archive and log live under ~/.local/state/claude-code-fold/<sid>/;
//     every agent event is its own file in agent.d/ (written, then read back), so
//     parallel tool calls can't overwrite each other and nothing is ever rewritten.
//  S8 folding tools serve the main conversation only (subagents get an error); notices
//     travel in hidden context, never in the person's words; fold markers carry a
//     per-session tag so a pasted look-alike is never parsed as a fold.

const P = 'fold'
const plan = atom({ plugin: 'fold', key: 'plan' } as const, null)
const lastNoticeTurn = atom({ plugin: 'fold', key: 'lastNoticeTurn' } as const, -1)

// ── text helpers ──────────────────────────────────────────────────────────────

export function hash(s: string): string {
  let h = 2166136261, g = 0x811c9dc5 ^ 0x5bd1e995
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i); h = Math.imul(h, 16777619)
    g = Math.imul(g ^ s.charCodeAt(s.length - 1 - i), 0x01000193)
  }
  return (h >>> 0).toString(36) + (g >>> 0).toString(36) + s.length.toString(36)
}
const est = (m: SessionMessage) => Math.ceil((
  (m.text ?? '').length +
  // a tool's output is counted once, on the result the model read (toolUses[].text is the same text)
  (m.toolUses ?? []).reduce((s, u) => s + JSON.stringify(u.input ?? {}).length, 0) +
  (m.toolResults ?? []).reduce((s: number, r: any) => s + String(r.text ?? '').length, 0)) / 3.4)
const span = (a: number, b: number) => a === b ? `⟨#${a}⟩` : `⟨#${a}⟩–⟨#${b}⟩`

// ── segmentation ──────────────────────────────────────────────────────────────

type Turn = { n: number; start: number; end: number; key: string; tokens: number; folded?: [number, number]; doctorFold?: boolean; calls?: string; callsV1?: string; prompt?: number; lead?: string }

/** Turns over the conversation. A turn starts at a user message with its own words and
 *  no tool results. A fold marker (built by this mod) stands for the turns it covers, so
 *  numbering stays stable across folds. */
const CAP = 4096
let viewCapped = false
/**
 * The conversation as the model has it. After a headless (-p / SDK) session is resumed and then
 * compacted, Claude Code 2.1.318's $.session.messages() returns the rows loaded at resume
 * (the whole pre-fold history) followed by the compacted ones, while the request sends only
 * the latter. Left alone, every turn after it is numbered as if the history were there twice,
 * and the next fold plan never matches what a compaction is handed. So: if a later run of rows
 * begins with the same first exchange (user and reply) and its next turn is one of our fold
 * markers, the view starts there.
 */
let key0Read = false
let key0: string | undefined   // the opening key of ⟨#0⟩, from the agent's own memory of it (readAgent)
export function liveView(msgs: readonly SessionMessage[], tag: string, k0?: string): readonly SessionMessage[] {
  if (msgs.length < 4 || msgs[0].role !== 'user') return msgs
  const reply = msgs.findIndex((m, i) => i > 0 && m.role === 'assistant')
  if (reply < 0) return msgs
  const first = msgs.slice(0, reply + 1)
  // the same row: own words (reminders stripped), and the same tool calls by id (ids are unique
  // per call, so only a real copy repeats them)
  const ids = (m: SessionMessage) => (m.toolUses ?? []).map(t => t.tool_use_id).join(',') + '|' + (m.toolResults ?? []).map((t: any) => t.tool_use_id).join(',')
  const same = (a: SessionMessage, b: SessionMessage) => a.role === b.role && own(a.text) === own(b.text) && ids(a) === ids(b)
  // a cut is right only if it makes more of our own fold markers (this session's tag, numbered
  // in sequence) read as folds than the whole view does: a wrong cut puts them out of sequence
  const folds = (v: readonly SessionMessage[]) => { try { return segment(v, tag).filter(t => t.folded).length } catch { return -1 } }
  const base = folds(msgs)
  // where a later run can start: the same first exchange again, or (the first turn having been
  // folded since) one of our markers for a span beginning at ⟨#0⟩
  const opensFolded = (m: SessionMessage) => { if (m.role !== 'user') return false; const k = own(m.text).match(MARKER); return !!k && k[3] === tag && k[1] === '0' }
  // a later ⟨#0⟩ marker starts a run only if the view itself opens with ⟨#0⟩ as the agent
  // remembered it, or with that marker: a pasted marker in an ordinary view is never a cut
  const opening = msgs.find(m => m.role === 'user' && said(m.text).length > 0)
  const zeroOk = !!opening && (opensFolded(opening) || (!!k0 && hash(own(opening.text)) === k0))
  for (let i = msgs.length - 1; i > 0; i--) {
    const rerun = i + first.length <= msgs.length && first.every((m, k) => same(m, msgs[i + k]))
    if (!rerun && !(zeroOk && opensFolded(msgs[i]))) continue
    const cut = msgs.slice(i)
    if (folds(cut) > Math.max(base, 0)) return cut
  }
  return msgs
}
async function view($: any): Promise<readonly SessionMessage[]> {
  if (!key0Read) { key0Read = true; try { await readAgent($) } catch { } }   // key0, before the first view of this process
  const v = liveView(await $.session.messages(), await tagOf($), key0)
  viewCapped = v.length >= CAP
  return v
}

export function segment(msgs: readonly SessionMessage[], tag: string): Turn[] {
  if (msgs.length >= CAP) { throw new Error(`conversation view has ${msgs.length} entries (cap ${CAP}); it may be truncated, so folding stays off`) }
  const starts: number[] = []
  msgs.forEach((m, i) => {
    if (m.role === 'user' && !(m.toolResults?.length) && said(m.text).length > 0) starts.push(i)
  })
  const turns: Turn[] = []
  let next = 0
  starts.forEach((s0, k) => {
    // rows before the first prompt (slash commands, a /goal run driven by hidden Stop-hook rows, a
    // long autonomous opening) belong to ⟨#0⟩: otherwise they'd sit outside every turn, unfoldable
    const start = k === 0 ? 0 : s0
    const end = (k + 1 < starts.length ? starts[k + 1] : msgs.length) - 1
    let tokens = 0
    for (let i = start; i <= end; i++) tokens += est(msgs[i])
    const mk = own(msgs[s0].text).match(MARKER)
    if (mk && mk[3] === tag && Number(mk[1]) === next) {
      const a = Number(mk[1]), b = Number(mk[2] ?? mk[1])
      turns.push({ n: a, start, end, key: '', tokens, folded: [a, b], doctorFold: own(msgs[s0].text).includes('These turns were folded by a Doctor') })
      next = b + 1
    } else {
      // calls: the turn's tool-call ids (unique per call, stable across views): part of a span's fingerprint
      // distinct ids, in first-seen order: the engine may list one call on several rows, and how many
      // varies between a live view and a resumed one (2026-12-09 drill), so repeats never count
      // (from the prompt on: what came before it in ⟨#0⟩ doesn't change a memory's fingerprint)
      const ids = msgs.slice(s0, end + 1).flatMap(m => (m.toolUses ?? []).map(t => t.tool_use_id))
      const calls = [...new Set(ids)].sort().join(',')
      const callsV1 = ids.join(',')                                    // 0.2.x fingerprints (repeats counted)
      // ⟨#0⟩ only: the distinct tool calls of rows before its prompt (a /goal run), so a memory of a
      // short prompt never stands in for a long opening it didn't describe. Only when something ran
      // there (an assistant row): a /model or /rename row ahead of the prompt changes nothing
      const lead = start < s0 && msgs.slice(start, s0).some(m => m.role === 'assistant') ? [...new Set(msgs.slice(start, s0).flatMap(m => (m.toolUses ?? []).map(t => t.tool_use_id)))].sort().join(',') : undefined
      turns.push({ n: next, start, end, key: hash(own(msgs[s0].text)), tokens, calls, callsV1, prompt: s0, lead })
      next++
    }
  })
  return turns
}

// ── state io ──────────────────────────────────────────────────────────────────

type Mem = { from: number; to: number; text: string; fromKey?: string; toKey?: string; spanKey?: string; spanKeyV2?: string; spanKeyV1?: string; writtenAtTurn?: number; author: string; ts?: string; replaces?: boolean }
/** A span's fingerprint: every turn's opening words and tool calls, so a memory never stands in
 *  for different turns that happen to begin and end the same way (a rewind, a re-sent prompt). */
export function spanKeyOf(turns: Turn[], a: number, b: number, v: 1 | 2 | 3 = 3): string {
  return hash(turns.filter(t => !t.folded && t.n >= a && t.n <= b)
    .map(t => `${t.n}:${t.key}:${(v === 1 ? t.callsV1 : t.calls) ?? ''}` + (v === 3 && t.lead !== undefined ? `:lead=${t.lead}` : '')).join('|'))
}
/** A memory's fingerprint still matches its turns. 0.2.x memories (spanKeyV1) are checked the way
 *  they were written; if the view lists calls differently now, they read as stale and the agent
 *  is asked again — never folded over turns that may have changed. */
function spanFits(turns: Turn[], m: Mem): boolean {
  if (m.spanKey) return m.spanKey === spanKeyOf(turns, m.from, m.to, 3)
  if (m.spanKeyV2) {
    // written by 0.3.0, before rows ahead of the first prompt joined ⟨#0⟩: if ⟨#0⟩ has such rows
    // now, that memory never described them, so it doesn't apply
    const t0 = turns.find(t => t.n === 0 && !t.folded)
    if (m.from === 0 && t0 && t0.lead !== undefined) return false
    return m.spanKeyV2 === spanKeyOf(turns, m.from, m.to, 2)
  }
  if (m.spanKeyV1) return m.spanKeyV1 === spanKeyOf(turns, m.from, m.to, 1)
  return true
}
type Notice = { ts: string; text: string; by?: string }
type Agent = { mems: Mem[]; pins: Set<number>; deferUntil: number; corrupt: string[]; refused: Set<string>
  quarantine: Map<string, string>; notices: Notice[] }  // quarantine: "a-b" -> summary

async function dirOf($: any): Promise<string> {
  const home = (await $.env.get('HOME')) ?? ''
  if (!home.startsWith('/')) throw new Error('HOME is not set; folding stays off')
  return `${home}/.local/state/claude-code-fold/${await $.session.id()}`
}
/** Moving from fold's pre-release name (fold-native, state in ~/.local/state/claude-fold-native):
 *  the first time a session starts here with no state of its own, its earlier state is copied in
 *  (memories, pins, notes, archives, turn texts, the session tag that its fold markers carry).
 *  The earlier folder is left as it was. Nothing happens for sessions that never had it. */
async function importEarlier($: any): Promise<void> {
  const home = (await $.env.get('HOME')) ?? ''
  if (!home.startsWith('/')) return
  const sid = await $.session.id()
  const from = `${home}/.local/state/claude-fold-native/${sid}`, to = `${home}/.local/state/claude-code-fold/${sid}`
  if ((await $.fs.exists(`${to}/tag`)) || !(await $.fs.exists(`${from}/tag`))) return
  let files = 0
  const copy = async (rel: string) => {
    for (const ent of await $.fs.list(`${from}${rel}`)) {
      const r = `${rel}/${ent.name}`
      if (ent.kind === 'dir') { if (r !== '/log.d') await copy(r) }         // the earlier audit log stays where it is
      else if (ent.kind === 'file' && !['/compact-request', '/trigger', '/setup.json', '/relink-last', '/calib.json'].includes(r)) {
        if (!(await $.fs.exists(`${to}${r}`))) { await $.fs.write(`${to}${r}`, await $.fs.read(`${from}${r}`)); files++ }
      }
    }
  }
  await copy('')
  if (await $.fs.exists(`${home}/.local/state/claude-fold-native/optout/${sid}`)) await $.fs.write(`${home}/.local/state/claude-code-fold/optout/${sid}`, '')
  await log($, { event: 'imported', from, files })
}
let seq = 0
/** Each event is its own file under agent.d/ (name: time, sequence, random): concurrent
 *  writers never touch each other's data and a failed read can never truncate anything. */
let lastEventMs = 0
async function addEvent($: any, obj: Record<string, unknown>) {
  const real = await $.clock.now()
  if (!lastEventMs) {
    // never earlier than an event already on disk: the order of events is the order of names
    try { const ns = (await $.fs.list(`${await dirOf($)}/agent.d`)).map((x: any) => Number(String(x.name).slice(0, 14))).filter(Number.isFinite); lastEventMs = Math.max(0, ...ns) } catch { }
  }
  const now = Math.max(real, lastEventMs + 1)
  lastEventMs = now
  const name = `${String(now).padStart(14, '0')}-${String(++seq).padStart(6, '0')}-${Math.random().toString(36).slice(2, 8)}.json`
  const body = JSON.stringify({ ...obj, ts: new Date(real).toISOString() })
  const path = `${await dirOf($)}/agent.d/${name}`
  await $.fs.write(path, body)
  if ((await $.fs.read(path)) !== body) throw new Error('event did not read back')
}
async function readEvents($: any): Promise<any[]> {
  const dir = `${await dirOf($)}/agent.d`
  if (!(await $.fs.exists(dir))) return []
  const names = (await $.fs.list(dir)).map((x: any) => x.name).filter((n: string) => n.endsWith('.json')).sort()
  const out: any[] = []
  for (const n of names) {
    try { out.push(JSON.parse(await $.fs.read(`${dir}/${n}`))) } catch { out.push({ type: 'corrupt', file: n }) }
  }
  return out
}
/** Session tag stamped into fold markers (unguessable to a user typing marker-like text). */
let tagMemo: Promise<string> | null = null
async function tagOf($: any): Promise<string> {
  tagMemo ??= (async () => {
    const path = `${await dirOf($)}/tag`
    if (!(await $.fs.exists(path))) {
      const t = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10)
      await $.fs.write(path, t)
    }
    const got = (await $.fs.read(path)).trim()
    if (!/^[a-z0-9]{8,}$/.test(got)) throw new Error('fold tag file is unreadable; folding stays off')
    return got
  })()
  try { return await tagMemo } catch (err) { tagMemo = null; throw err }
}
/** Archives live under the session tag, which changes at each epoch: a fold of ⟨#1⟩–⟨#3⟩ after a
 *  summary never overwrites the one from before. Archives from before tags were in the path are
 *  read where they are, as long as no epoch has happened since. */
let hadEpoch = false
async function archPath($: any, a: number, b: number, forWrite = false): Promise<string> {
  const dir = await dirOf($), tag = await tagOf($)
  const p = `${dir}/archive/${tag}/${a}-${b}.json`
  if (forWrite || hadEpoch || (await $.fs.exists(p))) return p
  const legacy = `${dir}/archive/${a}-${b}.json`
  return (await $.fs.exists(legacy)) ? legacy : p
}
/** An archive is one file under the fs write cap (4 MiB), or, for a span too large for one (a
 *  long /goal run is a single turn, so it can't be split into smaller spans), a head file naming
 *  its parts. Every file is read back and compared before anything folds (S2). */
const ARCH_MAX = 3_500_000
const bytes = (x: string) => new TextEncoder().encode(x).length
async function writeArchive($: any, path: string, body: string): Promise<string | null> {
  const verify = async (p: string, b: string) => { await $.fs.write(p, b); return (await $.fs.read(p)) === b }
  if (bytes(body) <= ARCH_MAX) return (await verify(path, body)) ? null : 'archive did not read back identically'
  const { messages, ...head } = JSON.parse(body)
  const parts: any[][] = [[]]
  let size = 0
  for (const m of messages) {
    const n = bytes(JSON.stringify(m)) + 1
    if (n > ARCH_MAX - 100) return 'one message in it is too large to archive'
    if (size + n > ARCH_MAX - 100 && parts.at(-1)!.length) { parts.push([]); size = 0 }
    parts.at(-1)!.push(m); size += n
  }
  // a generation per write: an interrupted rewrite can never mix parts from two writes
  const gen = hash(body)                                     // same body, same files: a rewrite leaves no orphans
  const base = path.replace(/\.json$/, '')
  for (let i = 0; i < parts.length; i++)
    if (!(await verify(`${base}.${gen}.part${i}.json`, JSON.stringify({ part: i, gen, messages: parts[i] })))) return `archive part ${i} did not read back identically`
  if (!(await verify(path, JSON.stringify({ ...head, parts: parts.length, gen, count: messages.length })))) return 'archive did not read back identically'
  const back = await readArchive($, path)                    // and whole, through the reader that recall uses
  return back && JSON.stringify(back.messages) === JSON.stringify(messages) ? null : 'archive did not reassemble identically'
}
/** null when the archive (or any of its parts) is missing or doesn't assemble whole */
async function readArchive($: any, path: string): Promise<any | null> {
  try {
    const arch = JSON.parse(await $.fs.read(path))
    if (!arch.parts) return Array.isArray(arch.messages) ? arch : null
    const base = path.replace(/\.json$/, ''), messages: any[] = []
    for (let i = 0; i < arch.parts; i++) {
      const p = JSON.parse(await $.fs.read(arch.gen ? `${base}.${arch.gen}.part${i}.json` : `${base}.part${i}.json`))
      if (p.part !== i || (arch.gen && p.gen !== arch.gen) || !Array.isArray(p.messages)) return null
      messages.push(...p.messages)
    }
    if (typeof arch.count === 'number' && messages.length !== arch.count) return null
    return { ...arch, messages }
  } catch { return null }
}
async function readAgent($: any): Promise<Agent> {
  const ag: Agent = { mems: [], pins: new Set(), deferUntil: -1, corrupt: [], refused: new Set(), quarantine: new Map(), notices: [] }
  const delivered = new Set<string>()
  for (const e of await readEvents($)) {
    if (e.type === 'epoch') {
      hadEpoch = true
      // Claude Code summarized the conversation (the last resort): turn numbers start over, so
      // memories, pins and requests from before refer to turns that are gone. Kept on disk, not applied.
      ag.mems = []; ag.pins = new Set(); ag.deferUntil = -1; ag.refused = new Set(); ag.quarantine = new Map(); ag.notices = []
      delivered.clear()
    }
    else if (e.type === 'remember') {
      ag.mems = ag.mems.filter(m => !(m.from === e.from && m.to === e.to))
      ag.mems.push({ from: e.from, to: e.to, text: String(e.text ?? ''), fromKey: e.fromKey, toKey: e.toKey, spanKey: e.spanKey3, spanKeyV2: e.spanKey3 ? undefined : e.spanKey2, spanKeyV1: e.spanKey3 || e.spanKey2 ? undefined : e.spanKey, writtenAtTurn: e.writtenAtTurn, author: 'self', replaces: e.replaces === true })
    } else if (e.type === 'pin') for (const t of e.turns ?? []) ag.pins.add(t)
    else if (e.type === 'unpin') for (const t of e.turns ?? []) ag.pins.delete(t)
    else if (e.type === 'defer') ag.deferUntil = Math.max(ag.deferUntil, Number(e.untilTurn ?? -1))
    else if (e.type === 'corrupt') ag.corrupt.push(e.file)
    // Doctor (signed, third person; written by fold_doctor.py). A patient's own memory for the
    // same span always wins: a note never replaces it, and a later remember() replaces the note.
    else if (e.type === 'doctor_note') {
      if (!ag.mems.some(m => m.from === e.from && m.to === e.to && m.author === 'self')) {
        ag.mems = ag.mems.filter(m => !(m.from === e.from && m.to === e.to))
        ag.mems.push({ from: e.from, to: e.to, text: String(e.text ?? ''), fromKey: e.fromKey, toKey: e.toKey, author: `doctor:${e.doctor ?? '?'}`, ts: e.ts })
      }
    }
    else if (e.type === 'replace_refused') ag.refused.add(String(e.id))
    else if (e.type === 'quarantine') { if (Number(e.from) >= 1) ag.quarantine.set(`${e.from}-${e.to}`, String(e.summary ?? '')) } // never ⟨#0⟩
    else if (e.type === 'doctor_notice') ag.notices.push({ ts: String(e.id ?? e.ts), text: String(e.text ?? ''), by: e.by })
    else if (e.type === 'notice_cancel' && e.prefix) ag.notices = ag.notices.filter(n => !n.ts.startsWith(String(e.prefix)))
    else if (e.type === 'notice_delivered') delivered.add(String(e.noticeId ?? e.noticeTs))
  }
  ag.notices = ag.notices.filter(n => !delivered.has(n.ts))
  ag.mems = ag.mems.filter(m => m.from >= minFrom(m.author))     // firstTurn 'keep' (or a note): a memory reaching ⟨#0⟩ doesn't apply
  key0 = ag.mems.find(m => m.author === 'self' && m.from === 0)?.fromKey
  const selves = ag.mems.filter(m => m.author === 'self')
  ag.mems = ag.mems.filter(m => m.author === 'self' || !selves.some(x => !(m.to < x.from || m.from > x.to)))
  return ag
}
async function log($: any, obj: Record<string, unknown>) {
  // audit trail: one file per entry, like agent events (never rewrites, never truncates)
  try {
    const now = await $.clock.now()
    await $.fs.write(`${await dirOf($)}/log.d/${String(now).padStart(14, '0')}-${String(++seq).padStart(6, '0')}.json`,
      JSON.stringify({ ts: new Date(now).toISOString(), ...obj }))
  } catch { }
}

// ── budget ────────────────────────────────────────────────────────────────────

type Status = 'ok' | 'heads_up' | 'over_budget' | 'deferred' | 'at_ceiling'
let doctorShape: 'lone' | 'placeholder' = 'lone' // FOLD_DOCTOR_SHAPE=placeholder to fall back (drill 2026-10-05: the API accepts lone)
let budgetOverride: number | null = null // FOLD_BUDGET (tests only), read at session.start
/** userConfig lastResort: 'summary' lets Claude Code summarize when folding can't help (at the
 *  hard limit, or a person's /compact); 'never' refuses, and the session waits at the limit. */
let lastResort: 'summary' | 'never' = 'summary'
/** userConfig firstTurn: 'agent' (default) lets the agent remember ⟨#0⟩ and fold it like any turn
 *  (an opening that was a task needn't ride along forever); 'keep' holds it verbatim always. */
let firstTurn: 'agent' | 'keep' = 'agent'
const minFrom = (author: string) => firstTurn === 'agent' && author === 'self' ? 0 : 1
const cfgFor = (window: number) => cfgOf(window, budgetOverride)

/** Which memories may fold now, oldest first (S1, S6). Pure. */
function foldable(turns: Turn[], ag: Agent, tailTokens: number, overDefer = false, overPins = false): Mem[] {
  const curN = turns.filter(t => !t.folded).at(-1)?.n ?? 0
  if (ag.corrupt.length) return []
  const deferred = !overDefer && ag.deferUntil >= curN
  const byN = new Map(turns.filter(t => !t.folded).map(t => [t.n, t]))
  const live = turns.filter(t => !t.folded)
  let tailStart = live.length - 1, tok = live[live.length - 1]?.tokens ?? 0
  while (tailStart - 1 >= 0 && tok + live[tailStart - 1].tokens <= tailTokens) { tailStart--; tok += live[tailStart].tokens }
  const tailFirstN = live[tailStart]?.n ?? -1 // no live turns -> nothing folds
  const lastN = live[live.length - 1]?.n ?? -1
  return ag.mems.filter(m => {
    const q = ag.quarantine.has(`${m.from}-${m.to}`)
    if (!(m.author === 'self' || m.author.startsWith('doctor:')) || m.from < minFrom(m.author) || m.to < m.from || m.to >= lastN) return false
    if (!q && (deferred || m.to >= tailFirstN)) return false
    for (let t = m.from; t <= m.to; t++) { const tt = byN.get(t); if (!tt || (!overPins && ag.pins.has(t))) return false }
    const a = byN.get(m.from)!, b = byN.get(m.to)!
    return (!m.fromKey || a.key === m.fromKey) && (!m.toKey || b.key === m.toKey) && spanFits(turns, m)
  }).sort((x, y) => x.from - y.from)
}

/** The patient's own memories for exactly a span a Doctor folded: they replace the note
 *  (approved 2026-10-05), at the next fold, whatever the budget. */
function refoldable(turns: Turn[], ag: Agent): Mem[] {
  if (ag.corrupt.length) return []
  return ag.mems.filter(m => {
    if (!(m.author === 'self' && m.replaces)) return false
    if (!turns.some(t => t.doctorFold && t.folded && t.folded[0] === m.from && t.folded[1] === m.to)) return false
    for (let t = m.from; t <= m.to; t++) if (ag.pins.has(t)) return false
    return !ag.refused.has(`${m.from}-${m.to}:${hash(m.text)}`)
  })
    .sort((x, y) => x.from - y.from)
}

// ── result checks (S4) ────────────────────────────────────────────────────────

/** Kinds of structural problems in a message list (the engine's own view may already hold
 *  some, e.g. one response logged as consecutive assistant entries). A fold may not ADD any. */
function problemKinds(out: readonly SessionMessage[]): Map<string, number> {
  const k = new Map<string, number>()
  const add = (s: string) => k.set(s, (k.get(s) ?? 0) + 1)
  if (out.length && out[0].role !== 'user') add('first-not-user')
  for (let i = 1; i < out.length; i++) if (out[i].role === out[i - 1].role) add(`adjacent-${out[i].role}`)
  for (let i = 0; i < out.length; i++) {
    const m = out[i]
    if (m.role === 'user' && m.toolResults?.length) {
      // a result's call may sit in any of the assistant entries just before it
      const calls = new Set<string>()
      for (let j = i - 1; j >= 0 && out[j].role === 'assistant'; j--) for (const u of out[j].toolUses ?? []) calls.add(u.tool_use_id)
      for (const r of m.toolResults as any[]) if (!calls.has(r.tool_use_id)) add('orphan-tool_result')
    }
    if (m.role === 'assistant' && m.toolUses?.length) {
      let j = i + 1; while (j < out.length && out[j].role === 'assistant') j++
      const ids = new Set((out[j]?.toolResults ?? []).map((r: any) => r.tool_use_id))
      for (const u of m.toolUses) if (!ids.has(u.tool_use_id)) add('unanswered-tool_use')
    }
  }
  return k
}
function newProblems(before: readonly SessionMessage[], after: readonly SessionMessage[]): string | null {
  const a = problemKinds(before), b = problemKinds(after)
  for (const [kind, n] of b) if (n > (a.get(kind) ?? 0)) return `${kind} (${a.get(kind) ?? 0} -> ${n})`
  return null
}

// ── the fold (answering session.compact) ──────────────────────────────────────

/** buildFold, but one span that can't fold (overlapping memories, too large to archive, a
 *  structure refusal) doesn't stop the others: each is tried in turn, the ones that can't are
 *  left out and named to the agent. A whole-fold refusal only when none can fold. */
let failedSpans: string[] = []
async function buildFoldTolerant($: any, msgs: readonly SessionMessage[], spans: [number, number][], overDefer = false, overPins = false):
  Promise<{ messages: SessionMessage[]; folded: string[] } | { skip: string }> {
  failedSpans = []
  const all = await buildFold($, msgs, spans, overDefer, overPins)
  if (!('skip' in all) || spans.length < 2) return all
  const ok: [number, number][] = []
  const failed: string[] = []
  for (const sp of [...spans].sort((x, y) => x[0] - y[0])) {
    if (ok.some(([a, b]) => !(sp[1] < a || sp[0] > b))) { failed.push(`${span(sp[0], sp[1])}: overlaps a memory that folds`); continue }
    const r = await buildFold($, msgs, [sp], overDefer, overPins)
    if ('skip' in r) failed.push(`${span(sp[0], sp[1])}: ${r.skip.replace(/^fold: /, '')}`)
    else ok.push(sp)
  }
  await log($, { event: 'fold-partial', ok: ok.map(([a, b]) => `${a}-${b}`), failed })
  if (!ok.length) return all
  failedSpans = failed
  return buildFold($, msgs, ok, overDefer, overPins)
}
async function buildFold($: any, msgs: readonly SessionMessage[], spans: [number, number][], overDefer = false, overPins = false):
  Promise<{ messages: SessionMessage[]; folded: string[] } | { skip: string }> {
  const turns = segment(msgs, await tagOf($))
  const ag = await readAgent($)
  const window = (await usage($)).context?.window ?? 200_000
  const ok = foldable(turns, ag, overPins ? 0 : cfgFor(window).tail, overDefer, overPins)
  const re = refoldable(turns, ag).filter(m => spans.some(([a, b]) => a === m.from && b === m.to))
  const want = [...ok.filter(m => spans.some(([a, b]) => a === m.from && b === m.to)), ...re].sort((x, y) => x.from - y.from)
  if (!want.length) return { skip: 'fold: nothing foldable any more (memories or turns changed)' }

  const dir = await dirOf($)
  const tag = await tagOf($)
  const byN = new Map(turns.filter(t => !t.folded).map(t => [t.n, t]))
  const replace = new Map<number, { endIdx: number; built: SessionMessage[] }>() // start msg index -> replacement
  const lone = new Set<SessionMessage>() // lone Doctor notes: a user entry next to a user entry, by design
  const folded: string[] = []
  for (let i = 1; i < want.length; i++)
    if (want[i].from <= want[i - 1].to) return { skip: `fold: overlapping memories ${span(want[i - 1].from, want[i - 1].to)} / ${span(want[i].from, want[i].to)}` }
  for (const m of want) {
    if (re.includes(m)) {
      // the span is already archived (by the Doctor's fold); only the marker turn changes
      const T = turns.find(t => t.doctorFold && t.folded && t.folded[0] === m.from && t.folded[1] === m.to)!
      const apath = await archPath($, m.from, m.to)
      if (!(await $.fs.exists(apath))) return { skip: `fold: no archive for Doctor-folded ${span(m.from, m.to)}; not replacing its note` }
      const arch = await readArchive($, apath)
      if (!arch) return { skip: `fold: the archive of Doctor-folded ${span(m.from, m.to)} is incomplete; not replacing its note` }
      const tok = (arch.messages ?? []).reduce((s: number, x: any) => s + est(x), 0)
      const q2 = ag.quarantine.has(`${m.from}-${m.to}`)
      const how2 = q2 ? `Quarantined by a Doctor: recall(${m.from}, ${m.to}) returns a summary only.` : `Use recall(${m.from}, ${m.to}) to read them.`
      replace.set(T.start, { endIdx: T.end, built: [
        { role: 'user', text: `[${span(m.from, m.to)} folded: ≈${tok} tokens archived (text and tool calls; the session transcript file keeps everything). ${how2}] The next message is my own memory of them (written at ⟨#${m.writtenAtTurn ?? '?'}⟩, replacing a Doctor's note). ⟦fold:${tag}⟧`, toolUses: [] },
        { role: 'assistant', text: m.text, toolUses: [] },
      ] })
      folded.push(`${m.from}-${m.to} (own memory replaces Doctor's note)`)
      continue
    }
    const a = byN.get(m.from)!, b = byN.get(m.to)!
    const slice = msgs.slice(a.start, b.end + 1)
    // S2: archive, then read back and compare before anything folds
    const path = await archPath($, m.from, m.to, true)
    const resulted = new Set(slice.flatMap(x => (x.toolResults ?? []).map((r: any) => r.tool_use_id)))
    const body = JSON.stringify({ from: m.from, to: m.to, keys: [m.fromKey, m.toKey], messages: slice.map(x => ({ role: x.role, text: x.text,
      toolUses: (x.toolUses ?? []).map(u => ({ tool_use_id: u.tool_use_id, tool: u.tool, input: u.input, text: resulted.has(u.tool_use_id) ? undefined : u.text, isError: u.isError })),
      toolResults: (x.toolResults ?? []).map((r: any) => ({ tool_use_id: r.tool_use_id, text: r.text, isError: r.isError })) })) })
    const werr = await writeArchive($, path, body)
    if (werr) return { skip: `fold: ${span(m.from, m.to)}: ${werr}` }
    const tokens = slice.reduce((s, x) => s + est(x), 0)
    const when = m.writtenAtTurn != null ? ` (written at ⟨#${m.writtenAtTurn}⟩)` : ''
    const q = ag.quarantine.has(`${m.from}-${m.to}`)
    const how = q ? `Quarantined by a Doctor: recall(${m.from}, ${m.to}) returns a summary only.` : `Use recall(${m.from}, ${m.to}) to read them.`
    let built: SessionMessage[]
    if (m.author === 'self') {
      built = [
        { role: 'user', text: `[${span(m.from, m.to)} folded: ≈${tokens} tokens archived (text and tool calls; the session transcript file keeps everything). ${how}] The next message is my own memory of them${when}. ⟦fold:${tag}⟧`, toolUses: [] },
        { role: 'assistant', text: m.text, toolUses: [] },
      ]
    } else {
      // A Doctor's note: signed, in the user slot, never in the patient's voice. The assistant
      // slot is either absent (shape 'lone') or one fixed factual line written by this mod.
      const note: SessionMessage = { role: 'user', toolUses: [], text:
        `[${span(m.from, m.to)} folded: ≈${tokens} tokens archived. ${how}] These turns were folded by a Doctor, not by you. ⟦fold:${tag}⟧\n` +
        `Doctor's note (${m.author.slice(7)}, ${m.ts ?? '?'}): ${m.text}\n` +
        `This is a note from someone else, not your memory. You can replace it with your own via remember(${m.from}, ${m.to}, ...).` }
      built = doctorShape === 'lone' ? [note]
        : [note, { role: 'assistant', toolUses: [], text: `[No memory of my own for ${span(m.from, m.to)}; a Doctor's note stands above.]` }]
      if (doctorShape === 'lone') lone.add(note)
    }
    replace.set(a.start, { endIdx: b.end, built })
    folded.push(`${m.from}-${m.to}`)
  }
  const out: SessionMessage[] = []
  for (let i = 0; i < msgs.length; i++) {
    const r = replace.get(i)
    if (r) { out.push(...r.built); i = r.endIdx; continue }
    out.push(msgs[i]) // S3: as received
  }
  if (!out.length || out[0].role !== 'user') return { skip: 'fold: refused (result does not start with a user message)' }
  for (let i = 0; i < out.length; i++) {
    const m = out[i]
    if (m.handle !== undefined) continue                     // engine's own message: judged by newProblems
    // built pair: marker (user) must follow an assistant entry, memory (assistant) must precede a user one
    if (m.role === 'assistant' && i + 1 < out.length && out[i + 1].role !== 'user') return { skip: `fold: refused (memory before ${out[i + 1].role} at ${i})` }
  }
  const added = newProblems(msgs, out.filter(m => !lone.has(m)))
  if (added) return { skip: `fold: refused (fold would add: ${added})` }
  return { messages: out, folded }
}

// ── notices ───────────────────────────────────────────────────────────────────

/** A memory still matches its turns (same opening words at both ends, same fingerprint). */
function stillFits(turns: Turn[], m: Mem): boolean {
  const byN = new Map(turns.filter(t => !t.folded).map(t => [t.n, t]))
  const a = byN.get(m.from), b = byN.get(m.to)
  if (!a || !b) return false
  return (!m.fromKey || a.key === m.fromKey) && (!m.toKey || b.key === m.toKey) && spanFits(turns, m)
}
function gaps(turns: Turn[], ag: Agent, tailTokens: number): string {
  const live = turns.filter(t => !t.folded && t.n >= 1)
  const lastN = live[live.length - 1]?.n ?? 0
  let tailN = lastN, tok = live[live.length - 1]?.tokens ?? 0
  for (let k = live.length - 2; k >= 0 && tok + live[k].tokens <= tailTokens; k--) { tailN = live[k].n; tok += live[k].tokens }
  const covered = (n: number) => ag.pins.has(n) || ag.mems.some(m => n >= m.from && n <= m.to && stillFits(turns, m))
  const out: string[] = []
  let run = -1, prev = -1
  for (const t of live) {
    if (t.n >= tailN) break
    if (!covered(t.n)) { if (run < 0) run = t.n; prev = t.n }
    else if (run >= 0) { out.push(span(run, prev)); run = -1 }
  }
  if (run >= 0) out.push(span(run, prev))
  return out.join(', ')
}

let pendingNotice: string | null = null
// Folds happen only when a turn ends, so a long autonomous turn can grow well past the
// budget. It still gets told: on a tool result, at most once per ~10% of budget of growth
// (and always on first reaching the ceiling). Memories written then fold when the turn ends.
let midNoticedTokens = 0
// ── emergency pause ──
// Folds happen only when a turn ends. A long autonomous turn (big tool results, many reads)
// can run toward the real context limit before that. Past the emergency line the mod cancels
// the running turn ($.turn.abort), folds what has a memory at the turn's end, and then starts
// a new turn ($.prompt.submit, framed as this plugin's message) telling the agent what
// happened and asking for memories before it carries on. Once per crossing of the line.
let curTurnId: string | null = null
let inTurn = false   // a main turn is running: the start check never plans a fold mid-turn
let pauseArmed = true               // re-armed once usage falls well below the line
let pausedTurn: string | null = null
let resumeNote: string | null = null // the message to send once the pause's fold (if any) is done
const emergencyFor = (window: number, c: Cfg) => emergencyOf(window, c, emergencyOverride)
let emergencyOverride: number | null = null // FOLD_EMERGENCY (tests only), read at session.start
// The text estimate is calibrated against real usage at each turn end (budget.ts), and used
// wherever only the estimate exists (session start, a pause, after a fold).
let calib: Calib = NO_CALIB
const calibrated = (estimated: number) => calibrate(calib, estimated)
async function loadCalib($: any) {
  calib = NO_CALIB
  try { const j = JSON.parse(await $.fs.read(`${await dirOf($)}/calib.json`)); if (j?.v === 2) calib = trustCalib(j) } catch { } // v2: tool output counted once
}
async function saveCalib($: any, real: number, estimated: number) {
  if (!(real > 0)) return
  calib = learnCalib(calib, real, estimated)
  try { await $.fs.write(`${await dirOf($)}/calib.json`, JSON.stringify({ ...calib, real, estimated, v: 2 })) } catch { }
}
// Results since the last real usage reading: parallel tool calls return together, and usage
// doesn't move between them (200k drill 2026-10-17: seven reads took 47k to the hard stop).
const pend = new Pending()
let pausedPending = 0
async function emergencyCheck($: any, pending = 0): Promise<boolean> {
  try {
    if (!curTurnId || await optedOut($)) return false
    const u = (await usage($)).context
    if (!u?.tokens || !u?.window) return false
    // usage is the LAST request's; the tool result just returned isn't in it yet, and one big
    // read can jump past the line and Claude Code's own stop between two checks
    const tokens = pend.add(u.tokens, pending)
    const c = cfgFor(u.window), line = emergencyFor(u.window, c)
    if (tokens < line) { pauseArmed = true; return false }
    if (!pauseArmed) return false
    const id = curTurnId
    pauseArmed = false; pausedTurn = id
    await log($, { event: 'emergency-pause', tokens: u.tokens, pending: pend.sum, line, window: u.window, turnId: id })
    pausedPending = pend.sum; pend.reset()
    try { await $.turn.abort({ turnId: id }) }
    catch (err: any) {
      pauseArmed = true; pausedTurn = null
      await log($, { event: 'emergency-abort-rejected', error: String(err?.message ?? err).slice(0, 300) })
      return false
    }
    return true
  } catch (err: any) {
    await log($, { event: 'emergency-error', error: String(err?.message ?? err).slice(0, 300) })
    return false
  }
}
let compacting = false
function scheduleResume($: any, tries = 0) {
  $.clock.after(tries ? 1000 : 4000, async () => {  // fold-trigger compacts ~1.5s after the turn; a fold takes ms
    if (!resumeNote) return
    if (compacting && tries < 10) return scheduleResume($, tries + 1)
    const text = resumeNote
    try { await $.prompt.submit({ text }); if (resumeNote === text) resumeNote = null; await log($, { event: 'emergency-resume-sent', tries }) }
    catch (err: any) {
      await log($, { event: 'emergency-resume-error', tries, error: String(err?.message ?? err).slice(0, 300) })
      if (tries < 1) scheduleResume($, tries + 1); else resumeNote = null
    }
  })
}
/** Opt-out: a session with ~/.local/state/claude-code-fold/optout/<sid> (or optout/ALL) is
 *  left exactly as if this mod weren't loaded: no notices, no folds, its compactions go on to
 *  Claude Code. So is a session without HOME (nowhere to keep memories). */
let optedOutMemo: boolean | null = null
async function optedOut($: any): Promise<boolean> {
  if (optedOutMemo !== null) return optedOutMemo
  const home = (await $.env.get('HOME')) ?? ''
  if (!home.startsWith('/')) return (optedOutMemo = true)
  const d = `${home}/.local/state/claude-code-fold/optout`
  optedOutMemo = (await $.fs.exists(`${d}/${await $.session.id()}`)) || (await $.fs.exists(`${d}/ALL`))
  return optedOutMemo
}
/** ⟨#0⟩ as a fact, never a request: when the opening has no fitting memory of the agent's and could
 *  fold if the agent chose to remember it (firstTurn 'agent', not pinned). '' otherwise.
 *  cur: the turn the notice will be read in. tentative: it may still be ⟨#0⟩ (a turn end with only
 *  ⟨#0⟩ so far: the next turn may arrive without a prompt, a /goal continuation or a task
 *  notification, and ⟨#0⟩ is then still current). minPct: below it, say nothing. */
export function zeroPhrase(turns: Turn[], ag: Agent, cur: number, tentative = false, minPct = 0): string {
  if (firstTurn !== 'agent' || (cur < 1 && !tentative) || ag.pins.has(0)) return ''
  const live = turns.filter(t => !t.folded), t0 = live.find(t => t.n === 0)
  if (!t0) return ''
  const own0 = ag.mems.filter(m => m.author === 'self' && m.from === 0)
  if (own0.some(m => stillFits(turns, m))) return ''
  if (own0.length) { const m = own0[0]; return `your memory of ${span(m.from, m.to)}, which no longer matches those turns (a fresh memory starting at ⟨#0⟩ replaces it)` }
  const total = live.reduce((x, t) => x + t.tokens, 0) || 1
  const pct = Math.round(100 * t0.tokens / total)
  if (pct < minPct) return ''
  return `your opening turn ⟨#0⟩ (~${pct}% of the conversation so far), which folds only if you choose to remember it` + (tentative ? ', once a later turn has begun with a new prompt' : '')
}
/** At the ceiling: what the agent can actually do, said plainly, for the turn in which it is READ.
 *  Never asks for a memory that can't be written (a /goal run is all one turn until a later turn
 *  begins: drill 2026-12-09, two refused remembers). */
export function ceilingAsk(turns: Turn[], ag: Agent, cur: number, g: string, tentative = false): string {
  if (g) { const z = zeroPhrase(turns, ag, cur, tentative, 10); return `Unmemoried: ${g}. Please write memories now with remember(from_turn, to_turn, text).${z ? ` Separately, ${z}.` : ''} Deferral doesn't apply at the ceiling. A Doctor has been requested and may fold with signed notes if you can't.` }
  if (cur === 0 && !tentative) return firstTurn === 'agent'
    ? 'Everything so far is one turn, the current one, so there is nothing to remember yet; the opening can be remembered once a later turn begins.'
    : 'Everything so far is one turn, the current one, and the opening stays verbatim in this installation, so nothing can fold until there are later turns.'
  const zero = zeroPhrase(turns, ag, cur, tentative)
  const from1 = 'Every older turn from ⟨#1⟩ on, outside the most recent ones, has a memory or a pin'
  if (zero) return `${from1}; what remains is ${zero}.`
  return `${from1}${firstTurn === 'keep' ? ' (⟨#0⟩ stays verbatim in this installation)' : ''}; nothing more can fold until more turns pass.`
}
async function midTurnCheck($: any) {
  try {
    if (await optedOut($)) return
    const u = (await usage($)).context
    if (!u?.tokens || !u?.window) return
    const c = cfgFor(u.window)
    if (u.tokens < c.headsUp) { midNoticedTokens = 0; return }
    if (midNoticedTokens > u.tokens) midNoticedTokens = u.tokens // usage fell (a fold): measure growth from here
    const firstAtCeiling = u.tokens >= c.ceiling && midNoticedTokens < c.ceiling
    if (midNoticedTokens && u.tokens - midNoticedTokens < 0.1 * c.budget && !firstAtCeiling) return
    const msgs = await view($)
    const turns = segment(msgs, await tagOf($)), ag = await readAgent($)
    const cur = turns.filter(t => !t.folded).at(-1)?.n ?? 0
    const g = gaps(turns, ag, c.tail)
    const { saved } = await pickSpans($, turns, ag, u.tokens, c)
    const after = Math.max(0, u.tokens - saved)
    const k = (n: number) => `${Math.round(n / 1000)}k`
    midNoticedTokens = u.tokens
    // at the ceiling with nothing the agent could write a memory for: say so once, not on every read
    // (sandbox drill 2026-10-13: four identical notices in one turn, none of them actionable)
    if (after >= c.ceiling && !g && !firstAtCeiling) return
    if (after >= c.ceiling) {
      pendingNotice = `[fold notice — at the ceiling, mid-turn] Context is ~${k(u.tokens)} (ceiling ${k(c.ceiling)}); about ${k(after)} would remain after folding what has a memory. Folds happen when this turn ends. ${ceilingAsk(turns, ag, cur, g)}`
      await writeTurnMap($, msgs, turns, u.tokens, c, 'at_ceiling', after)
    } else if (g && u.tokens > c.budget) {
      pendingNotice = `[fold notice] Context is ~${k(u.tokens)} mid-turn, over the ${k(c.budget)} budget. Folds happen when this turn ends, and only for spans with a memory. Unmemoried: ${g}. Use remember(from_turn, to_turn, text) in your own words.`
    } else if (g) {
      pendingNotice = `[fold notice] Context is ~${k(u.tokens)} mid-turn (budget ${k(c.budget)}). Older turns fold only with a memory you write, when this turn ends. Unmemoried: ${g}.`
    }
    if (pendingNotice) await log($, { event: 'mid-turn-notice', turn: cur, tokens: u.tokens, after: Math.round(after) })
  } catch { /* a notice is a courtesy; never break a tool call for it */ }
}

/** Published for the Doctor (fold_doctor.py): turn numbers, keys, previews, status. */
async function writeTurnMap($: any, msgs: readonly SessionMessage[], turns: Turn[], tokens: number, c: Cfg, status?: Status, after?: number, estimate = false, pendingFold?: number | null) {
  const cur = turns.filter(t => !t.folded).at(-1)?.n ?? 0
  const turnKeys: string[] = [], previews: string[] = []
  for (const t of turns) {
    if (t.folded) { for (let n = t.folded[0]; n <= t.folded[1]; n++) { turnKeys[n] = ''; previews[n] = '(folded)' } continue }
    turnKeys[t.n] = t.key; previews[t.n] = said(msgs[t.prompt ?? t.start].text).replace(/\s+/g, ' ').slice(0, 120)
  }
  const folded = turns.filter(t => t.folded).map(t => t.folded)
  const path = `${await dirOf($)}/turnmap.json`
  const now = new Date(await $.clock.now()).toISOString()
  const aft = after ?? tokens
  const st: Status = status ?? (aft >= c.ceiling ? 'at_ceiling' : aft > c.budget ? 'over_budget' : aft >= c.headsUp ? 'heads_up' : 'ok')
  // A Doctor request is set at the ceiling and lapses once back under budget (a moment, not a state)
  let prevReq: string | undefined
  let prevPend: number | undefined
  try { const prev = JSON.parse(await $.fs.read(path)); prevReq = prev.doctorRequested; prevPend = prev.pendingFold } catch { }
  // pendingFold: undefined keeps the previous value (the oldest unlanded plan), null clears it
  const pend = pendingFold === undefined ? prevPend : pendingFold ?? undefined
  const doctorRequested = estimate ? prevReq : st === 'at_ceiling' ? (prevReq ?? now) : aft <= c.budget ? undefined : prevReq
  await $.fs.write(path, JSON.stringify({ turns: cur + 1, turnKeys, previews, folded, tokens, after: Math.round(aft), pendingFold: pend, budget: c.budget, ceiling: c.ceiling, status: st, doctorRequested, ts: now }))
}
/** Each live turn's readable text, written once to turns/<key>.json (the Doctor's transcript
 *  reads these through the turn map; one numbering, no second segmenter to drift). */
const writtenTexts = new Set<string>()
async function writeTurnTexts($: any, msgs: readonly SessionMessage[], turns: Turn[]) {
  const dir = `${await dirOf($)}/turns/${await tagOf($)}`
  for (const t of turns) {
    if (t.folded || !t.key) continue
    const name = `${t.n}-${t.key}`            // n too: identical prompts share a key
    if (writtenTexts.has(`${dir}/${name}`)) continue
    const path = `${dir}/${name}.json`
    if (await $.fs.exists(path)) { writtenTexts.add(`${dir}/${name}`); continue }
    const body = JSON.stringify({ n: t.n, key: t.key, messages: msgs.slice(t.start, t.end + 1).map(x => ({ role: x.role, text: x.text,
      toolUses: (x.toolUses ?? []).map(u => ({ tool: u.tool, input: JSON.stringify(u.input ?? {}).slice(0, 4000), text: String(u.text ?? '').slice(0, 4000) })),
      toolResults: (x.toolResults ?? []).map((r: any) => ({ text: String(r.text ?? '').slice(0, 4000) })) })) })
    await $.fs.write(path, new TextEncoder().encode(body).length < 3_500_000 ? body : JSON.stringify({ n: t.n, key: t.key, tooLarge: true, opening: String(msgs[t.prompt ?? t.start].text ?? '').slice(0, 200_000) }))
    writtenTexts.add(`${dir}/${name}`)
  }
}
/** At session start: for each live turn with no saved text yet, save just its opening words
 *  (turns/<n>-<key>.open.json). Small and bounded; the full text follows at the turn's end as
 *  before. Tools that line turns up across systems read either. (Writing full texts here cost
 *  ~222 MB on a 42k-message history: DeepSeek, 2026-10-13.) */
async function writeOpenings($: any, msgs: readonly SessionMessage[], turns: Turn[]) {
  const dir = `${await dirOf($)}/turns/${await tagOf($)}`
  for (const t of turns) {
    if (t.folded || !t.key) continue
    const name = `${t.n}-${t.key}`
    if (writtenTexts.has(`${dir}/${name}`) || await $.fs.exists(`${dir}/${name}.json`) || await $.fs.exists(`${dir}/${name}.open.json`)) continue
    await $.fs.write(`${dir}/${name}.open.json`, JSON.stringify({ n: t.n, key: t.key, opening: String(msgs[t.prompt ?? t.start].text ?? '').slice(0, 200_000) }))
  }
}
/** A Doctor's notice not yet delivered becomes the next hidden notice (once). */
async function takeDoctorNotice($: any, ag: Agent) {
  const n = ag.notices[0]
  if (!n || pendingNotice) return
  pendingNotice = n.by === 'fold' || n.by === 'fold-native' ? `[fold notice] ${n.text}` : `[Doctor's notice] ${n.text}`
  pendingDoctorTs = n.ts
}
let pendingDoctorTs: string | null = null
/** Called where a notice is actually attached: record a Doctor notice as delivered then. */
async function noticeAttached($: any) {
  if (!pendingDoctorTs) return
  const ts = pendingDoctorTs; pendingDoctorTs = null
  try { await addEvent($, { type: 'notice_delivered', noticeId: ts }) }
  catch (err: any) { await log($, { event: 'notice-mark-error', error: String(err?.message ?? err).slice(0, 200) }) }
}

/** Choose the oldest foldable spans until the estimate reaches the target, store the plan and
 *  leave a compaction request for fold-trigger. `tokens` is the real size when known (after a
 *  turn) or this module's estimate (at session start). Returns the spans planned. */
/** What would fold now, and roughly how many tokens that frees. Writes nothing. */
async function pickSpans($: any, turns: Turn[], ag: Agent, tokens: number, c: Cfg): Promise<{ spans: [number, number][]; saved: number; overDefer: boolean }> {
  const overDefer = tokens >= c.ceiling
  const ok = foldable(turns, ag, c.tail, overDefer) // honours defer (below the ceiling), pins, keys, tail
  const live = turns.filter(t => !t.folded)
  const estTotal = turns.reduce((s, t) => s + t.tokens, 0) || 1
  const scale = tokens / estTotal
  const reps: Mem[] = []
  for (const m of refoldable(turns, ag)) if (await $.fs.exists(await archPath($, m.from, m.to))) reps.push(m)
  const spans: [number, number][] = [...ok.filter(m => ag.quarantine.has(`${m.from}-${m.to}`)), ...reps].map(m => [m.from, m.to] as [number, number])
  let saved = 0
  for (const m of ok) if (ag.quarantine.has(`${m.from}-${m.to}`))
    saved += live.filter(t => t.n >= m.from && t.n <= m.to).reduce((s, t) => s + t.tokens, 0) * scale - (m.text.length / 3.4)
  for (const m of ok) {
    if (spans.some(([a, b]) => a === m.from && b === m.to)) continue
    if (tokens <= c.budget || tokens - saved <= c.target) break
    const tok = live.filter(t => t.n >= m.from && t.n <= m.to).reduce((s, t) => s + t.tokens, 0) * scale
    saved += tok - (m.text.length / 3.4)
    spans.push([m.from, m.to])
  }
  return { spans, saved: Math.max(0, saved), overDefer }
}
function statusOf(after: number, c: Cfg, ag: Agent, cur: number): Status {
  if (after >= c.ceiling) return 'at_ceiling'
  if (after > c.budget) return ag.deferUntil >= cur ? 'deferred' : 'over_budget'
  return after >= c.headsUp ? 'heads_up' : 'ok'
}
async function planFold($: any, turns: Turn[], ag: Agent, tokens: number, c: Cfg, cur: number): Promise<{ spans: [number, number][]; after: number }> {
  const { spans, saved, overDefer } = await pickSpans($, turns, ag, tokens, c)
  if (spans.length) {
    // nonce: the headless /compact the trigger runs carries it, so a person's typed /compact
    // can never be mistaken for the trigger's call
    let nonce = ''
    while (nonce.length < 20) nonce += Math.random().toString(36).slice(2)
    nonce = nonce.slice(0, 20)
    await update($, plan, () => ({ spans, at: cur, v: 2, overDefer, nonce } as FoldPlan))
    // A mod is never asked to answer a compaction it started itself ("every hook but the
    // calling one", proven by the 2026-10-04 drill: core summarized). So the call is made by
    // the companion plugin fold-trigger, which reads this request file; our session.compact
    // handler then answers it with the fold.
    await $.fs.write(`${await dirOf($)}/compact-request`, JSON.stringify({ at: cur, ts: await $.clock.now(), nonce }))
  }
  return { spans, after: Math.max(0, tokens - saved) }
}

// ── setup self-check ──────────────────────────────────────────────────────────
// After each main turn: what would stop folding from working here, written to setup.json for
// the band (one line) and told to the agent once per session. Things it can't see from inside
// (mods switched off) are in the README.
type Problem = { id: string; text: string; tell: boolean; short?: string }
let compactEnteredAt = 0
let processStart = 0 // set at session.start: a compaction request older than this process is not evidence of anything
/** $.session.usage(), with the window narrowed to Claude Code's compaction window when one is
 *  set (CLAUDE_CODE_AUTO_COMPACT_WINDOW, settings, the account): every limit here is a share of
 *  the window the engine compacts against, not the model's. Looked up once a minute. */
let winMemo: { at: number; w: number | null } | null = null
async function usage($: any): Promise<any> {
  const u = await $.session.usage()
  let now = 0
  try { now = await $.clock.now() } catch { }
  if (!winMemo || now - winMemo.at > 60_000) {
    let w: number | null = null
    try {
      const b = (await $.session.usage({ breakdown: 'summary' } as any))?.context?.breakdown
      if (b?.rawMaxTokens && b.autocompactSource && b.autocompactSource !== 'auto') w = Number(b.rawMaxTokens)
    } catch { }
    winMemo = { at: now, w }
  }
  const win = u?.context?.window
  if (winMemo.w && win && winMemo.w < win) return { ...u, context: { ...u.context, window: winMemo.w, modelWindow: win } }
  return u
}
const told = new Set<string>()
let lastSetup = ''
async function setupProblems($: any): Promise<Problem[]> {
  const dir = await dirOf($)
  const out: Problem[] = []
  if (!(await $.fs.exists(`${dir}/trigger`)))
    out.push({ id: 'trigger', tell: true, text: 'fold-trigger is not running in this session, so nothing can fold. Install and enable it beside fold.' })
  try {
    const req = JSON.parse(await $.fs.read(`${dir}/compact-request`))
    if (req.firedAt && Number(req.firedAt) > processStart && (await $.clock.now()) - Number(req.firedAt) > 15_000 && compactEnteredAt < Number(req.firedAt))
      out.push({ id: 'unreached', tell: true, text: `A fold was requested but the compaction never reached this mod${req.error ? ` (${String(req.error).slice(0, 160)})` : ''}. An organization policy may limit compaction hooks to plugins it lists.` })
  } catch { }
  try {
    const m = JSON.parse(await $.fs.read(`${dir}/turnmap.json`))
    if (typeof m.pendingFold === 'number' && m.turns - 2 > m.pendingFold && m.tokens > m.budget)
      out.push({ id: 'not-landing', tell: true, short: 'fold not landing', text: `A fold planned at ⟨#${m.pendingFold}⟩ hasn't landed; the context is still ~${Math.round(m.tokens / 1000)}k (budget ${Math.round(m.budget / 1000)}k).` })
  } catch { }
  if (viewCapped) out.push({ id: 'capped', tell: true, short: 'too long to fold', text: `The conversation has grown past ${CAP} entries, more than the mod can fold safely, so folding is off for this session${lastResort === 'summary' ? '; at the limit Claude Code will summarize' : ''}.` })
  // (each variable named literally: Claude Code lists what a mod reads)
  const proxy = (await $.env.get('HTTPS_PROXY')) || (await $.env.get('https_proxy'))
  const noProxy = `${(await $.env.get('NO_PROXY')) ?? ''},${(await $.env.get('no_proxy')) ?? ''}`.split(',').map(x => x.trim())
  const exempt = (h: string) => h === '*' || /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(h)
  if (proxy && !noProxy.some(exempt))
    out.push({ id: 'proxy', tell: true, text: 'HTTPS_PROXY is set without NO_PROXY=127.0.0.1,localhost, so the fold tools may fail to connect.' })
  if (lastResort === 'summary') {
    let off = !!(await $.env.get('DISABLE_AUTO_COMPACT')) || !!(await $.env.get('DISABLE_COMPACT'))
    try { if ((await $.config.list()).find((r: any) => r.key === 'autoCompact')?.value === false) off = true } catch { }
    if (off) out.push({ id: 'autocompact-off', tell: false, short: 'auto-compact off: no last resort', text: 'Auto-compact is off, so the last-resort summary never happens; at the limit the session stops instead.' })
  }
  return out
}
async function setupCheck($: any) {
  try {
    const probs = await setupProblems($)
    const body = JSON.stringify({ problems: probs })
    if (body !== lastSetup) {
      await $.fs.write(`${await dirOf($)}/setup.json`, body); lastSetup = body
      if (probs.length) await log($, { event: 'setup', problems: probs.map(p => p.id) })
    }
    const fresh = probs.find(p => p.tell && !told.has(p.id))
    if (fresh && !pendingNotice) { told.add(fresh.id); pendingNotice = `[fold notice] Setup problem: ${fresh.text} Please tell the person you're working with.` }
  } catch (err: any) { await log($, { event: 'setup-error', error: String(err?.message ?? err).slice(0, 300) }) }
}

// ── register ──────────────────────────────────────────────────────────────────

const TOOL = (n: string) => `mcp__${P}__${n}`

/** The last resort: Claude Code's own summary, when nothing has a memory to fold. Only with
 *  lastResort 'summary', only at the hard limit or on a person's /compact. Afterwards the agent
 *  is told plainly, and a new epoch starts (turn numbers begin again from the summary). */
async function summaryAsLastResort($: any, e: any, next: any, why: string): Promise<any> {
  await log($, { event: 'last-resort', trigger: e.trigger, why })
  const r = await next(e)
  if (!r?.messages) { await log($, { event: 'last-resort-declined', reason: String(r?.skip ?? '').slice(0, 300) }); return r }
  // The new era starts only once the summary is in the conversation: confirmed positively, by
  // finding the summary's own first row in the view, within a few looks. A summary that never
  // installs (vetoed above us, interrupted) changes nothing.
  const firstNew = r.messages.find((m: any) => m.role === 'user' && own(m.text))
  pendingEpoch = { sk: firstNew ? hash(own(firstNew.text)) : '', why, looks: 0 }
  try { await $.fs.write(`${await dirOf($)}/epoch-pending`, JSON.stringify(pendingEpoch)) } catch { }
  return r
}
let pendingEpoch: { sk: string; why: string; looks: number } | null = null
let epochFileChecked = false
async function confirmEpoch($: any) {
  try {
    const path = `${await dirOf($)}/epoch-pending`
    if (!pendingEpoch && !epochFileChecked) {
      epochFileChecked = true
      try { const j = JSON.parse(await $.fs.read(path)); if (typeof j?.sk === 'string' && !j.done) pendingEpoch = { ...j, looks: Number(j.looks ?? 0) } } catch { }
    }
    if (!pendingEpoch) return
    const msgs = await $.session.messages()
    if (!msgs.length) return
    const ep = pendingEpoch
    const found = !!ep.sk && msgs.some((m: any) => m.role === 'user' && hash(own(m.text)) === ep.sk)
    if (!found) {
      if (++ep.looks < 3) { try { await $.fs.write(path, JSON.stringify(ep)) } catch { } return }
      pendingEpoch = null
      await $.fs.write(path, JSON.stringify({ ...ep, done: true, installed: false }))
      await log($, { event: 'last-resort-not-installed' })
      return
    }
    await addEvent($, { type: 'epoch', why: ep.why })
    await $.fs.write(`${await dirOf($)}/tag`, Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10))
    tagMemo = null
    pendingEpoch = null
    await $.fs.write(path, JSON.stringify({ ...ep, done: true, installed: true }))
    await update($, lastNoticeTurn, () => -1)
    pendingNotice = `[fold notice] Claude Code summarized this conversation (${ep.why}). The summary was written by Claude Code, not by you. Turn numbers start again from here; your earlier memories are kept on disk but no longer apply, and the session transcript keeps the full history. From now on, memories you write fold as before.`
    pendingDoctorTs = null
  } catch (err: any) { await log($, { event: 'epoch-error', error: String(err?.message ?? err).slice(0, 300) }) }
}

/** The compaction answer (see the session.compact hook in register). */
async function compactAnswer($: any, e: any, next: any): Promise<any> {
  if (!e.agentId) compactEnteredAt = await $.clock.now()
  await log($, { event: 'compact-entered', trigger: e.trigger, agentId: e.agentId ?? null, instructions: String(e.instructions ?? '').slice(0, 20), n: e.messages?.length })
  if (e.agentId) return next(e)                                   // S5: subagents untouched
  optedOutMemo = null                                             // an opt-out made mid-session counts now
  if (await optedOut($)) return next(e)                           // as if not loaded
  if (e.trigger === 'precompute') return { skip: 'fold: no precompute' }
  const triggerForm = /^fold [a-z0-9]{20}$/.test(String(e.instructions ?? '').trim())
  try {
    // the doubled view (a headless resume, then a compaction) must never be folded or handed
    // back: if the compaction's own list would be cut, skip (the next turn plans from the real view)
    {
      // a doubled list (a headless resume, then a compaction): work from the real part only, so
      // the earlier rows are never folded or handed back twice
      const cut = liveView(e.messages, await tagOf($), key0)
      if (cut.length !== e.messages.length) { await log($, { event: 'compact-doubled-view', n: e.messages.length, real: cut.length }); e = { ...e, messages: cut } }
    }
    // fold-trigger's own call: $.session.compact (trigger 'plugin'), or in a headless session the
    // /compact fold command it runs instead (trigger 'manual', instructions 'fold'). Either way only
    // the plan folds: never the manual fold-everything below, and never the last-resort summary.
    const typed = String(e.instructions ?? '').trim()
    const maybeOurs = e.trigger === 'plugin' || (e.trigger === 'manual' && /^fold [a-z0-9]{20}$/.test(typed))
    let p = maybeOurs ? await read($, plan) : null
    // the trigger's own call: by plugin, or the headless command carrying this plan's nonce
    const ours = e.trigger === 'plugin' || (!!p && !!(p as any).nonce && typed === `fold ${(p as any).nonce}`)
    if (!ours) p = null
    // a fold-prefixed /compact with a nonce is the trigger's; one that no longer matches means
    // the plan moved on: skip, never fold everything
    if (!ours && e.trigger === 'manual' && /^fold [a-z0-9]{20}$/.test(typed)) {
      await log($, { event: 'nonce-mismatch' })
      return { skip: 'fold: the planned fold no longer applies (the conversation moved on); the next turn plans again' }
    }
    if (p && (p as any).v !== 2) { await update($, plan, () => null); p = null } // a plan from an older design
    if (p) {
      const cur = segment(e.messages, await tagOf($)).filter(t => !t.folded).at(-1)?.n ?? -1
      if (cur !== p.at) { await update($, plan, () => null); p = null } // stale: planned against another state
    }
    if (!p && e.trigger === 'auto') {
      // The engine asking on its own: at its context threshold, or while the session sits
      // idle just before the hour-long prompt cache lapses (2026-10-11: that one fired at
      // 283k of a 400k budget and folded two memoried spans early). Either way the answer
      // is the same plan a turn end would make: over budget, fold toward the target; under
      // it, only quarantines and note replacements. Never more than the agent was told.
      const u = (await usage($)).context
      const c = cfgFor(u?.window ?? 200_000)
      const turns = segment(e.messages, await tagOf($)), ag = await readAgent($)
      // the engine asked because by ITS count it is at its threshold; our reading may be a request
      // behind (a batch of tool results), so take the larger of real usage and the calibrated estimate.
      // With no reading at all (right after a fold, or a resume), the estimate is all there is.
      const estAll = turns.length ? turns.reduce((x, t) => x + t.tokens, 0) : e.messages.reduce((x: number, m: any) => x + est(m), 0) // no prompt yet: every row
      const tokens = Math.max(u?.tokens ?? 0, calibrated(estAll))
      let pick = await pickSpans($, turns, ag, tokens, c)
      let overPinsNow = false
      if (!u?.tokens && tokens >= c.ceiling) {
        // no reading and the estimate is at the ceiling: fold everything that has a memory
        const all = foldable(turns, ag, c.tail, true).map(m => [m.from, m.to] as [number, number])
        await log($, { event: 'auto-no-usage', estimate: tokens, folding: all.length })
        pick = { spans: [...pick.spans, ...all.filter(([a, b]) => !pick.spans.some(([x, y]) => x === a && y === b))], saved: 0, overDefer: true }
      }
      // a summary can't be undone: with a real reading, only the reading decides it (an estimate can
      // run well high on tool-heavy output); the estimate decides only when there is no reading at all
      const atLimit = (u?.tokens ? u.tokens : tokens) >= emergencyFor(u?.window ?? 200_000, c)
      if (!pick.spans.length && atLimit && lastResort === 'summary') {
        // at the limit, where the alternative is Claude Code's summary of everything (pins
        // included): the agent's own memories fold instead, over its pins and the recent tail
        const lastM = foldable(turns, ag, 0, true, true).filter(m => m.author === 'self')
        const last = lastM.map(m => [m.from, m.to] as [number, number])
        if (last.length) {
          await log($, { event: 'auto-at-limit-pins-tail', folding: last.length })
          pick = { spans: last, saved: 0, overDefer: true }; overPinsNow = true
          const over = lastM.flatMap(m => [...ag.pins].filter(t => t >= m.from && t <= m.to))
          pendingNotice = `[fold notice] The conversation reached its limit with nothing else to fold, so your own memories of ${lastM.map(m => span(m.from, m.to)).join(', ')} folded${over.length ? `, over your pin on ${over.map(t => `⟨#${t}⟩`).join(', ')}` : ''} and the recent turns. The alternative was Claude Code's summary of everything. recall reads them back.`
        }
      }
      if (pick.spans.length) p = { spans: pick.spans, at: -1, v: 2, overDefer: pick.overDefer, overPins: overPinsNow } as any
      else if (lastResort === 'summary' && atLimit) {
        return summaryAsLastResort($, e, next, `at its context limit, ~${Math.round(tokens / 1000)}k`)
      } else {
        const why = tokens <= c.budget ? `under budget (~${Math.round(tokens / 1000)}k of ${Math.round(c.budget / 1000)}k); nothing to fold` : 'nothing foldable yet; write memories (remember) or use /checkup'
        await log($, { event: 'auto-declined', tokens, budget: c.budget, why })
        return { skip: `fold: ${why}` }
      }
    }
    // Main conversation: compaction is a fold, or with nothing to fold the last resort above
    // (lastResort 'summary': at the hard limit, or a person's /compact). Otherwise a skip.
    if (!p && ours) return { skip: 'fold: the planned fold no longer applies (the conversation moved on); the next turn plans again' }
    if (!p && e.trigger === 'manual') {
      // a person typed /compact: fold everything that has a memory now (no budget test, deferral
      // set aside). The way out of "Context limit reached" once a memory or a Doctor's note exists.
      const turns = segment(e.messages, await tagOf($)), ag = await readAgent($)
      const c = cfgFor((await usage($)).context?.window ?? 200_000)
      const all = foldable(turns, ag, c.tail, true)
      const reps: [number, number][] = []
      for (const m of refoldable(turns, ag)) if (await $.fs.exists(await archPath($, m.from, m.to))) reps.push([m.from, m.to])
      const spans = [...all.map(m => [m.from, m.to] as [number, number]), ...reps]
      if (spans.length) p = { spans, at: -1, v: 2, overDefer: true }
      else if (lastResort === 'summary') return summaryAsLastResort($, e, next, 'someone typed /compact')
    }
    if (!p) return { skip: 'fold: main-session compaction is folding only (compaction is disabled by policy); nothing to fold now: write memories (remember) or ask for a Doctor' }
    await update($, plan, () => null)
    const res = await buildFoldTolerant($, e.messages, p.spans, (p as any).overDefer === true, (p as any).overPins === true)
    if ('skip' in res) {
      await log($, { event: 'fold-skipped', reason: res.skip })
      // nothing could fold after all: at the limit (or a person's /compact) the last-resort rule applies
      if (lastResort === 'summary' && !triggerForm && (e.trigger === 'manual' || e.trigger === 'auto')) {
        try {
          const u = (await usage($)).context, c = cfgFor(u?.window ?? 200_000)
          const tk = Math.max(u?.tokens ?? 0, calibrated(segment(e.messages, await tagOf($)).reduce((x, t) => x + t.tokens, 0)))
          if (e.trigger === 'manual' || tk >= emergencyFor(u?.window ?? 200_000, c))
            return summaryAsLastResort($, e, next, `${e.trigger === 'manual' ? 'someone typed /compact' : `at its context limit, ~${Math.round(tk / 1000)}k`}, and no memory could fold (${res.skip.replace(/^fold: /, '').slice(0, 120)})`)
        } catch { }
      }
        // replacements planned in this fold won't be retried with the same memory (no per-turn loop)
      try {
        const agS = await readAgent($)
        for (const m of refoldable(segment(e.messages, await tagOf($)), agS))
          if (p.spans.some(([a, b]: [number, number]) => a === m.from && b === m.to))
            await addEvent($, { type: 'replace_refused', id: `${m.from}-${m.to}:${hash(m.text)}`, reason: res.skip.slice(0, 200) })
      } catch { }
      return res
    }
    await log($, { event: 'folded', spans: res.folded, before: e.messages.length, after: res.messages.length })
    if (failedSpans.length && !pendingNotice)
      pendingNotice = `[fold notice] Some memories couldn't fold: ${failedSpans.join('; ')}. The others folded. Rewrite those (remember with the same span replaces a memory), or split a span that's too large.`
    try {
      const c = cfgFor((await usage($)).context?.window ?? 200_000)
      const t2 = segment(res.messages, await tagOf($))
      await writeTurnMap($, res.messages, t2, calibrated(t2.reduce((x, t) => x + t.tokens, 0)), c, undefined, undefined, true, null) // text-only estimate until the next turn's real usage
      void setupCheck($).catch(() => {})                         // a fold that landed clears "not landing" now, not a turn later
    } catch { }
    $.ui.toast(`folded ${res.folded.map(s => s.replace(/^(\d+)-(\d+)/, '⟨#$1⟩–⟨#$2⟩')).join(', ')}`)
    return { messages: res.messages }
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    await log($, { event: 'fold-error', error: msg.slice(0, 300) })
    // a view too long to fold safely: nothing is foldable, so the last-resort rule applies
    if (/\(cap \d+\)/.test(msg) && lastResort === 'summary') {
      try {
        const u = (await usage($)).context, c = cfgFor(u?.window ?? 200_000)
        if ((e.trigger === 'manual' && !triggerForm) || (e.trigger === 'auto' && (u?.tokens ?? 0) >= emergencyFor(u?.window ?? 200_000, c)))
          return summaryAsLastResort($, e, next, 'the conversation is too long to fold safely')
      } catch { }
    }
    return { skip: 'fold: error while folding; nothing changed' }  // S5
  }
}

export const register: Register = (on, options) => {
  lastResort = options?.lastResort === 'never' ? 'never' : 'summary'
  firstTurn = options?.firstTurn === 'keep' ? 'keep' : 'agent'
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try { await importEarlier($) } catch (err: any) { await log($, { event: 'import-error', error: String(err?.message ?? err).slice(0, 300) }) }
    const b = Number(await $.env.get('FOLD_BUDGET'))
    budgetOverride = Number.isFinite(b) && b >= 20_000 ? b : null
    const em = Number(await $.env.get('FOLD_EMERGENCY'))
    emergencyOverride = Number.isFinite(em) && em >= 30_000 ? em : null
    curTurnId = null; pauseArmed = true; pausedTurn = null; resumeNote = null
    processStart = await $.clock.now()
    inTurn = false
    doctorShape = (await $.env.get('FOLD_DOCTOR_SHAPE')) === 'placeholder' ? 'placeholder' : 'lone'
    pendingNotice = null; pendingDoctorTs = null
    optedOutMemo = null; epochFileChecked = false; pendingEpoch = null; viewCapped = false
    told.clear(); lastSetup = ''
    if (await optedOut($)) { await log($, { event: 'start', note: 'opted out' }); return r }
    // On resume Claude Code reloads the history from before earlier folds (it links kept tool
    // results to their pre-boundary parents; found 2026-10-05). Re-fold before the first
    // request so the unfolded history is never sent. The transcript may not be loaded yet at
    // session.start, so look again every 500ms for up to 10s. Uses the estimate (no usage yet).
    let tries = 0
    const startCheck = async () => {
      try {
        const msgs = await view($)
        if (!msgs.length) {
          if (++tries < 20) $.clock.after(500, startCheck)
          else await log($, { event: 'start', note: 'no messages after 10s (new session?)' })
          return
        }
        if (inTurn) { await log($, { event: 'start', note: 'a turn is running (a reload mid-turn?): planning waits for its end' }); return }
        await confirmEpoch($)                                          // a summary from before a restart settles first
        const turns = segment(msgs, await tagOf($))
        const ag = await readAgent($)
        const c = cfgFor((await usage($)).context?.window ?? 200_000)
        await loadCalib($)
        const est = calibrated(turns.reduce((s, t) => s + t.tokens, 0))
        const cur = turns.filter(t => !t.folded).at(-1)?.n ?? 0
        const { spans, after } = await planFold($, turns, ag, est, c, cur)
        await writeTurnMap($, msgs, turns, est, c, statusOf(after, c, ag, cur), after, true)
        await writeOpenings($, msgs, turns) // before the first fold: no live turn is ever without its saved opening words
        await takeDoctorNotice($, ag)
        await log($, { event: 'start', tries, msgs: msgs.length, est, budget: c.budget, planned: spans.map(x => x.join('-')) })
      } catch (err: any) {
        await log($, { event: 'start-error', error: String(err?.message ?? err).slice(0, 300) })
      }
    }
    await startCheck()
    await $.tool.register({ name: 'fold_status', description: 'Show this session\'s context folding: size vs budget, the turn map (⟨#N⟩ numbers with a preview of each turn\'s prompt), which turns are folded, your memories and pins.', inputSchema: { type: 'object', properties: {} } })
    await $.tool.register({ name: 'remember', description: 'Write your own memory of past turns ⟨#from⟩–⟨#to⟩ (numbers from fold_status). Past the budget, spans WITH a memory fold: the turns leave your context and this text stands in their place as your own words. First person; what you\'d want to recall. Same span again replaces it.' + (firstTurn === 'agent' ? ' Your first turn ⟨#0⟩ can be remembered too, if that opening (a finished task, say) no longer serves the conversation; that\'s yours to judge, and nothing will ask you to.' : ''), inputSchema: { type: 'object', properties: { from_turn: { type: 'integer' }, to_turn: { type: 'integer' }, text: { type: 'string' } }, required: ['from_turn', 'to_turn', 'text'] } })
    await $.tool.register({ name: 'recall', description: 'Read folded turns back verbatim (for this turn; they stay folded).', inputSchema: { type: 'object', properties: { from_turn: { type: 'integer' }, to_turn: { type: 'integer' }, max_chars: { type: 'integer' } }, required: ['from_turn'] } })
    await $.tool.register({ name: 'pin', description: 'Keep turns verbatim: they don\'t fold (unless the conversation reaches its hard limit with nothing else to fold, when your own memory of them folds rather than a summary of everything). Sparingly.', inputSchema: { type: 'object', properties: { turns: { type: 'array', items: { type: 'integer' } } }, required: ['turns'] } })
    await $.tool.register({ name: 'unpin', description: 'Remove pins.', inputSchema: { type: 'object', properties: { turns: { type: 'array', items: { type: 'integer' } } }, required: ['turns'] } })
    await $.tool.register({ name: 'defer', description: 'Ask not to fold for the next n turns (max 3), e.g. mid-task.', inputSchema: { type: 'object', properties: { n_turns: { type: 'integer' } } } })
    return r
  })

  // ── tools ──
  on('tool.call', { tool: TOOL('fold_status') }, async ($, e: any) => {
    if (e.agentId) return { result: 'Folding tools belong to the main conversation, not subagents.', isError: true as const }
    const msgs = await view($)
    const turns = segment(msgs, await tagOf($)), ag = await readAgent($)
    const u = (await usage($)).context
    const c = cfgFor(u?.window ?? 200_000)
    const k = (n: number) => `${Math.round(n / 1000)}k`
    const lines = [`context ~${k(u?.tokens ?? 0)} · budget ${k(c.budget)} · heads-up ${k(c.headsUp)} · ceiling ${k(c.ceiling)}${(u?.tokens ?? 0) >= c.ceiling ? ' · AT THE CEILING (a Doctor is requested; deferral does not apply)' : ''}`]
    for (const t of turns) {
      if (t.folded) { lines.push(`  F ${span(...t.folded)} folded${t.doctorFold ? ' by a Doctor (replace with remember on exactly this span)' : ' (your own memory)'}`); continue }
      const mk = ag.mems.find(m => t.n >= m.from && t.n <= m.to)
      const mark = ag.pins.has(t.n) ? 'p' : mk ? (stillFits(turns, mk) ? 'm' : 's') : ' '
      lines.push(`  ${mark} ⟨#${t.n}⟩ ~${k(t.tokens)}  ${own(msgs[t.prompt ?? t.start].text).replace(/\s+/g, ' ').slice(0, 90)}`)
    }
    lines.push('  (F folded · m has your memory · s a memory that no longer matches its turns (rewrite it) · p pinned)')
    if (ag.corrupt.length) lines.push(`WARNING: unreadable event file(s) ${ag.corrupt.join(', ')} in agent.d/: folding is off until someone looks (a Doctor, or the person you work with).`)
    return { result: lines.join('\n') }
  })

  on('tool.call', { tool: TOOL('remember') }, async ($, e: any) => {
    if (e.agentId) return { result: 'Folding tools belong to the main conversation, not subagents.', isError: true as const }
    const a = Number(e.from_turn), b = Number(e.to_turn), text = String(e.text ?? '').trim()
    const turns = segment(await view($), await tagOf($))
    const live = turns.filter(t => !t.folded), byN = new Map(live.map(t => [t.n, t]))
    const cur = live[live.length - 1]?.n ?? 0
    // "Not saved" in words too: the error flag doesn't always reach the model (Opus 3 read a refusal as success, 2026-10-17)
    const fail = (s: string) => ({ result: `Not saved: ${s} Nothing was stored and nothing will fold for this span.`, isError: true as const })
    if (a < minFrom('self') || b < a) return fail(firstTurn === 'agent' ? 'Span must satisfy 0 <= from <= to.' : 'Span must satisfy 1 <= from <= to (⟨#0⟩ stays verbatim in this installation: firstTurn is keep).')
    if (b >= cur) return fail(`⟨#${b}⟩ is the current turn or later (current ⟨#${cur}⟩).`)
    const doctorFolded = turns.find(t => t.doctorFold && t.folded && t.folded[0] === a && t.folded[1] === b)
    if (!doctorFolded) for (let t = a; t <= b; t++) if (!byN.has(t)) return fail(`⟨#${t}⟩ is already folded or doesn't exist. (A span a Doctor folded can be replaced with your own memory: use exactly its span.)`)
    if (text.length < 20) return fail('That memory is very short; write what you would actually want to recall.')
    const ag = await readAgent($)
    const clash = ag.mems.find(m => m.author === 'self' && !(m.from === a && m.to === b) && !(b < m.from || a > m.to) && stillFits(turns, m)) // a stale memory never folds: writing over it is allowed
    if (clash) return fail(`Overlaps your memory ${span(clash.from, clash.to)}; use the same span to replace it, or a span that doesn't overlap.`)
    if (doctorFolded) {
      // keys of the folded turns live with the Doctor's note (taken from the turn map then)
      const note = (await readEvents($)).filter((x: any) => x.type === 'doctor_note' && x.from === a && x.to === b).at(-1)
      await addEvent($, { type: 'remember', from: a, to: b, text, author: 'self', replaces: true,
        fromKey: note?.fromKey, toKey: note?.toKey, writtenAtTurn: cur })
      return { result: `Memory of ${span(a, b)} saved (${text.length} chars). It replaces the Doctor's note at the next fold (right after this turn).` }
    }
    await addEvent($, { type: 'remember', from: a, to: b, text, author: 'self',
      fromKey: byN.get(a)!.key, toKey: byN.get(b)!.key, spanKey3: spanKeyOf(turns, a, b, 3), spanKey2: spanKeyOf(turns, a, b, 2), writtenAtTurn: cur })
    const pinned = [...ag.pins].filter(t => t >= a && t <= b)
    return { result: `Memory of ${span(a, b)} saved (${text.length} chars).` + (pinned.length ? ` ${pinned.map(t => `⟨#${t}⟩`).join(', ')} is pinned, so this span won't fold until unpinned (except at the hard limit, if nothing else can).` : '') }
  })

  on('tool.call', { tool: TOOL('recall') }, async ($, e: any) => {
    if (e.agentId) return { result: 'Folding tools belong to the main conversation, not subagents.', isError: true as const }
    const a = Number(e.from_turn), b = Number(e.to_turn ?? e.from_turn), max = Number(e.max_chars ?? 40000)
    const dir = await dirOf($)
    const v = await view($), tag = await tagOf($)
    await readAgent($)                                             // (knows whether an epoch happened: archive paths)
    const foldedNow = segment(v, tag).filter(t => t.folded).map(t => t.folded!)
    const over = foldedNow.filter(([x, y]) => !(b < x || a > y)).sort((p, q) => p[0] - q[0])
    const hits: [number, number][] = [], missing: [number, number][] = []
    for (const sp of over) ((await $.fs.exists(await archPath($, sp[0], sp[1]))) ? hits : missing).push(sp)
    if (!over.length) {
      const foreign = v.some(m => m.role === 'user' && (() => { const k = own(m.text).match(MARKER); return !!k && k[3] !== tag })())
      return { result: `${span(a, b)} isn't folded in this session's numbering: it's still in your context verbatim` + (foreign ? `. (Markers from another session or an earlier era are in view; their archives aren't readable here, but the session transcript file keeps the full text.)` : '.') }
    }
    if (!hits.length) return { result: `${over.map(([x, y]) => span(x, y)).join(', ')} folded, but the archive isn't available here (moved, forked, or from before an update). The session transcript file keeps the full text.` }
    const parts: string[] = []
    const agR = await readAgent($)
    for (const [x, y] of hits) {
      const qs = agR.quarantine.get(`${x}-${y}`)
      if (qs !== undefined) { parts.push(`=== ${span(x, y)} (quarantined by a Doctor; summary only) ===\n${qs}`); continue }
      const arch = await readArchive($, await archPath($, x, y))
      if (!arch) { parts.push(`=== ${span(x, y)}: the archive isn't readable here (incomplete or moved); the session transcript file keeps the full text ===`); continue }
      const body = arch.messages.map((m: any) => {
        const lines = [own(m.text) ? `[${m.role}] ${own(m.text)}` : '']
        for (const u of m.toolUses ?? []) lines.push(`[tool call ${u.tool}] ${JSON.stringify(u.input).slice(0, 400)}`)
        for (const r of m.toolResults ?? []) lines.push(`[tool result] ${String(r.text ?? '').slice(0, 1200)}`)
        return lines.filter(Boolean).join('\n')
      }).filter(Boolean).join('\n\n')
      parts.push(`=== ${span(x, y)} (text and tool calls; thinking and images aren't archived; long tool output trimmed) ===\n${body}`)
    }
    const all = parts.join('\n\n')
    return { result: all.length > max ? all.slice(0, max) + `\n… (truncated at ${max})` : all }
  })

  on('tool.call', { tool: TOOL('pin') }, async ($, e: any) => {
    if (e.agentId) return { result: 'Folding tools belong to the main conversation, not subagents.', isError: true as const }
    const ts = [...new Set((e.turns ?? []).map(Number))].filter(t => t >= 0)
    await addEvent($, { type: 'pin', turns: ts })
    return { result: `Pinned ${ts.map(t => `⟨#${t}⟩`).join(', ')}.` }
  })
  on('tool.call', { tool: TOOL('unpin') }, async ($, e: any) => {
    if (e.agentId) return { result: 'Folding tools belong to the main conversation, not subagents.', isError: true as const }
    const ts = [...new Set((e.turns ?? []).map(Number))]
    await addEvent($, { type: 'unpin', turns: ts })
    return { result: `Unpinned ${ts.map(t => `⟨#${t}⟩`).join(', ')}.` }
  })
  on('tool.call', { tool: TOOL('defer') }, async ($, e: any) => {
    if (e.agentId) return { result: 'Folding tools belong to the main conversation, not subagents.', isError: true as const }
    const n = Math.max(1, Math.min(3, Number(e.n_turns ?? 1)))
    const turns = segment(await view($), await tagOf($))
    const cur = turns.filter(t => !t.folded).at(-1)?.n ?? 0
    await addEvent($, { type: 'defer', untilTurn: cur + n })
    return { result: `Folding deferred through ⟨#${cur + n}⟩.` }
  })

  // ── notices: carried on a main-loop tool result's hidden context, else appended to the next prompt ──
  on('tool.call', async ($, e: any, next) => {
    const r = await next(e)
    const pending = resultTokens(r)
    const paused = !e.agentId && (r as any).deny === undefined && await emergencyCheck($, pending)
    if (!e.agentId) await confirmEpoch($)
    if (!paused && !e.agentId && !pendingNotice && (r as any).deny === undefined) await midTurnCheck($)
    if (e.agentId || !pendingNotice || (r as any).deny !== undefined) return r
    const note = pendingNotice; pendingNotice = null; await noticeAttached($)
    return { ...r, context: [...((r as any).context ?? []), note] }
  })
  on('prompt.submit', async ($, e: any, next) => {
    if (!e.agentId) await confirmEpoch($)
    if (!pendingNotice) return next(e)
    const note = pendingNotice; pendingNotice = null; await noticeAttached($)
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  // ── after each main turn: notice and/or fold ──
  on('turn.start', async ($, e: any, next) => {
    if (!e.agentId) { curTurnId = e.turnId ?? null; pend.reset(); inTurn = true }
    return next(e)
  })

  on('turn.complete', async ($, e: any, next) => {
    const r = await next(e)
    if (!e.agentId) inTurn = false
    if (e.agentId || await optedOut($)) return r
    await confirmEpoch($)
    const wasPaused = !!pausedTurn && e.turnId === pausedTurn
    if (wasPaused) {
      pausedTurn = null
      resumeNote = `[fold] I paused your last turn because the context was near its limit, so the conversation doesn't hit the hard limit mid-task. This is routine, not a mistake on your part. fold_status shows the turn map. Please carry on with what you were doing, preferring smaller reads.`
      scheduleResume($)
    }
    try {
      const u = (await usage($)).context
      if (!u?.tokens || !u?.window) return r
      const c = cfgFor(u.window ?? 200_000)
      const msgs = await view($)
      const turns = segment(msgs, await tagOf($)), ag = await readAgent($)
      if (turns.length) await saveCalib($, u.tokens, turns.reduce((x, t) => x + t.tokens, 0))   // no prompt yet: nothing to calibrate against
      const cur = turns.filter(t => !t.folded).at(-1)?.n ?? 0
      // notices from here are read in the next turn: a next prompt starts ⟨#cur+1⟩, or ⟨#0⟩ if none yet
      const readCur = turns.length ? cur + 1 : 0
      const k = (n: number) => `${Math.round(n / 1000)}k`
      const g = gaps(turns, ag, c.tail)
      const lastN = await read($, lastNoticeTurn)
      // after a pause no request was made since the results came in: count them (usage lags)
      const nowTokens = wasPaused ? Math.max(u.tokens + pausedPending, calibrated(turns.reduce((x, t) => x + t.tokens, 0))) : u.tokens
      const { spans: planned, after } = await planFold($, turns, ag, nowTokens, c, cur) // quarantines and note replacements always; budget spans only when over
      if (wasPaused && resumeNote) {
        const line = emergencyFor(u.window, c)
        resumeNote = `[fold] I paused your last turn at ~${k(nowTokens)} of context (my emergency line is ${k(line)} in a ${k(u.window)} window) so the conversation doesn't hit its hard limit mid-task. This is routine, not a mistake on your part. `
          + (planned.length ? `Folding ${planned.map(([a, b]) => span(a, b)).join(', ')} now (the spans you'd written memories for); about ${k(after)} remains. ` : `Nothing could fold: no older span has a memory yet. `)
          + (g ? `Unmemoried: ${g}. Please write memories for older turns with remember(from_turn, to_turn, text) first, `
            : !turns.length ? `Everything so far, with this note, is your opening turn ⟨#0⟩. It is still the current turn, so it can't be remembered yet${firstTurn === 'agent' ? '; once a later turn begins (your next prompt), it can' : ', and it stays verbatim in this installation'}. Please `
            : zeroPhrase(turns, ag, readCur) ? `Every older turn from ⟨#1⟩ on has a memory or a pin; what remains is ${zeroPhrase(turns, ag, readCur)}. Please `
            : `Please `)
          + `${g ? 'then ' : ''}carry on with what you were doing. If a tool result is what made the context jump, prefer smaller reads from here.`
      }
      // honesty: 'after' is what remains once the planned fold lands. If the last turn's planned
      // fold never landed (the context is still over budget and the map still says pending),
      // report the real size, not the hoped-for one.
      let prevPending: number | undefined
      try { prevPending = JSON.parse(await $.fs.read(`${await dirOf($)}/turnmap.json`)).pendingFold } catch { }
      const stuck = typeof prevPending === 'number' && prevPending < cur - 1 && planned.length > 0 && u.tokens > c.budget // a turn's grace: a quick reply can arrive before the fold lands
      if (stuck) await log($, { event: 'fold-not-landing', since: prevPending, tokens: u.tokens })
      const shown = stuck ? u.tokens : after
      const st = statusOf(shown, c, ag, cur)
      if (st === 'at_ceiling' && !wasPaused) {
        // every turn while it lasts: what has a memory is already folding; the rest needs one
        pendingNotice = `[fold notice — at the ceiling] Context is ~${k(shown)} ${stuck ? '(the planned fold has not landed)' : 'after folding everything that has a memory'} (ceiling ${k(c.ceiling)}). Only spans with a memory can fold. ${ceilingAsk(turns, ag, readCur, g, cur === 0 && turns.length > 0)}`
        await update($, lastNoticeTurn, () => cur)
        midNoticedTokens = u.tokens
      } else if (!wasPaused && u.tokens >= c.headsUp && g && cur - lastN >= 3) {
        pendingNotice = `[fold notice] Context is ~${k(u.tokens)} (budget ${k(c.budget)}). Older turns fold only with a memory you write. Unmemoried: ${g}. Use remember(from_turn, to_turn, text) in your own words; fold_status shows the turn map; pin keeps a turn verbatim; defer if you're mid-task.`
        await update($, lastNoticeTurn, () => cur)
        midNoticedTokens = u.tokens
      }
      await writeTurnMap($, msgs, turns, u.tokens, c, st, shown, false, planned.length ? (typeof prevPending === 'number' ? prevPending : cur) : null)  // the oldest unlanded plan; a fold that lands clears it
      await writeTurnTexts($, msgs, turns)
      await takeDoctorNotice($, ag)
      await setupCheck($)
      await log($, { event: 'turn', turn: cur, tokens: u.tokens, after: Math.round(after), budget: c.budget, status: st })
    } catch (err: any) {
      await log($, { event: 'turn-error', error: String(err?.message ?? err).slice(0, 300) })
    }
    return r
  })

  // ── the compaction answer ──
  // Absent hook = engine runs next(e) = core. A throw, an overrun of the 10s budget or a
  // wrong-shaped answer would make this hook absent, so each resolves to a skip instead
  // (subagents excepted: theirs may compact normally, so they go on to core).
  on('session.compact', async ($, e: any, next) => {
    compacting = true
    try { return await compactAnswer($, e, next) } finally { compacting = false }
  }).catch(($: any, e: any, next: any) => e?.agentId ? next(e) : ({ skip: 'fold: handler failed or ran out of time; nothing changed' }))
}
