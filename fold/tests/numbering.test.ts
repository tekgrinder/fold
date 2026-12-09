import { test, expect } from 'claude-code/testing'

const u = (text: string) => ({ role: 'user', text, toolUses: [] })
const a = (text: string) => ({ role: 'assistant', text, toolUses: [] })

test('local commands and their output are not turns', async ($, on) => {
  on('session.id', () => ({ value: '00000000-0000-0000-0000-0000000000aa' }))
  on('env.get', () => ({ value: '/tmp/fold-test-home' }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [], context: { tokens: 1000, window: 200000, percent: 0 } } }))
  const files = new Map<string, string>()
  on('fs.exists', ($, e: any) => ({ value: files.has(e.path) || [...files.keys()].some(k => k.startsWith(e.path + '/')) }))
  on('fs.read', ($, e: any) => files.has(e.path) ? { value: files.get(e.path) } : Promise.reject(new Error('ENOENT')))
  on('fs.write', ($, e: any) => { files.set(e.path, e.text); return { value: undefined } })
  on('fs.list', ($, e: any) => ({ value: [...files.keys()].filter(k => k.startsWith(e.path + '/')).map(k => ({ name: k.slice(e.path.length + 1), kind: 'file', size: 0, mtimeMs: 0, isLink: false })) }))
  on('session.messages', () => ({ value: [
    u('first real prompt'), a('ok'),
    u('<command-name>/exit</command-name>\n<command-message>exit</command-message>\n<command-args></command-args>'),
    u('<local-command-stdout>See ya!</local-command-stdout>'),
    u('second real prompt'), a('ok again'),
    u('<system-reminder>only a reminder</system-reminder>'),
    u('<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>\n</task-notification>'),
    u('third real prompt'), a('done'),
  ] }))
  const r: any = await $.tool.call({ tool: 'mcp__fold__fold_status' } as any)
  const text = String(r.result ?? r.text)
  expect(text).toContain('⟨#0⟩')
  expect(text).toContain('⟨#2⟩')
  expect(text).not.toContain('⟨#3⟩')
  expect(text).not.toContain('See ya')
})

// ── the first turn (userConfig firstTurn) ─────────────────────────────────────
import { kit as kit0, u as u0, a as a0 } from './kit'
import { segment, spanKeyOf } from '../hooks/register'
const T0 = (n: string) => 'mcp__fold__' + n
const tasky = () => [u0('Build me a Firefox extension that ' + 'x'.repeat(60_000)), a0('built ' + 'y'.repeat(60_000)),
  ...Array.from({ length: 7 }, (_, n) => [u0(`later turn ${n + 1}`), a0(`reply ${n + 1} ` + 'w'.repeat(30_000))]).flat()]

test('firstTurn agent (default): the agent may remember ⟨#0⟩ and it folds', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: tasky() })
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 0, to_turn: 0, text: 'Tekis opened by asking for a Firefox extension; I built it and it shipped.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  const texts = (r.messages ?? []).map((m: any) => m.text)
  expect(texts[0]).toMatch(/^\[⟨#0⟩ folded/)
  expect(texts[1]).toBe('Tekis opened by asking for a Firefox extension; I built it and it shipped.')
  expect(st.summarized).toBe(0)
})
test('firstTurn keep: ⟨#0⟩ cannot be remembered', { options: { firstTurn: 'keep' } }, async ($, on) => {
  kit0(on, { tokens: 170_000, messages: tasky() })
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 0, to_turn: 0, text: 'A memory of the opening that should be refused.' } as any)
  expect(String(w.result)).toContain('Not saved')
})
test('notices never ask about ⟨#0⟩', async ($, on) => {
  kit0(on, { tokens: 130_000, messages: tasky() })                 // 200k window: heads-up 123.2k, tail 35.2k
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  const r: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  const ctx = (r.context ?? []).join('\n')
  expect(ctx).toContain('Unmemoried: ⟨#1⟩')                         // a notice did come
  expect(ctx).not.toMatch(/Unmemoried:[^.]*⟨#0⟩/)
})
const SD = '/tmp/fold-test-home/.local/state/claude-code-fold/00000000-0000-0000-0000-0000000000ab'
test('a Doctor never folds ⟨#0⟩, even with a note on disk', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: tasky() })
  await $.tool.call({ tool: T0('fold_status') } as any)            // creates the tag
  st.files.set(`${SD}/agent.d/01760000000000-000001-doctor-x.json`, JSON.stringify({ type: 'doctor_note', from: 0, to: 0, text: 'A Doctor note about the opening build.', doctor: 'test' }))
  st.files.set(`${SD}/agent.d/01760000000000-000002-doctor-y.json`, JSON.stringify({ type: 'quarantine', from: 0, to: 0, summary: 'q' }))
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect((r.messages ?? []).some((m: any) => /^\[⟨#0⟩/.test(m.text))).toBe(false)
  expect(st.summarized).toBe(1)                                    // nothing of the agent's could fold: the last resort, not the note
})
test('firstTurn keep: a memory reaching ⟨#0⟩ from before never folds, and its other turns are asked about again', { options: { firstTurn: 'keep' } }, async ($, on) => {
  const st = kit0(on, { tokens: 130_000, messages: tasky() })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  await $.tool.call({ tool: T0('fold_status') } as any)
  st.files.set(`${SD}/agent.d/01760000000000-000001-aaaa.json`, JSON.stringify({ type: 'remember', from: 0, to: 2, text: 'A memory of zero to two written under agent.' }))
  const n: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect((n.context ?? []).join('\n')).toContain('Unmemoried: ⟨#1⟩')
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 1, to_turn: 2, text: 'A fresh memory of turns one and two.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
})
test('a memory still folds when the view lists its tool calls a different number of times (live vs resumed)', async ($, on) => {
  const tu = (id: string, text: string) => ({ role: 'assistant', text, toolUses: [{ tool_use_id: id, tool: 'Read', input: { file_path: '/x' } }] })
  const tr = (id: string) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: 'r'.repeat(40_000) }] })
  const live = [u0('opening'), a0('hi'),
    u0('turn one'), tu('toolu_A', ''), tr('toolu_A'), a0('done one'),
    u0('turn two'), tu('toolu_B', ''), tr('toolu_B'), a0('done two'),
    ...Array.from({ length: 4 }, (_, n) => [u0(`later ${n}`), a0('w'.repeat(30_000))]).flat()]
  const st = kit0(on, { tokens: 170_000, messages: live })
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 1, to_turn: 2, text: 'My memory of turns one and two, with their reads.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
  // resumed: the same call now appears on two rows
  st.messages = live.flatMap((m: any) => m.toolUses?.length ? [m, { ...m, text: 'thinking row' }] : [m])
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect((r.messages ?? []).map((m: any) => m.text)).toContain('My memory of turns one and two, with their reads.')
})

// ── a long autonomous opening (/goal): rows before the first prompt belong to ⟨#0⟩ ──────────────
const goalRun = (resultChars: number, n = 6) => [
  u0('<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>produce album</command-args>'),
  u0('<local-command-stdout>Goal set: produce album</local-command-stdout>'),
  ...Array.from({ length: n }, (_, i) => [
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_goal${i}`, tool: 'Bash', input: { command: `make track ${i}` } }] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_goal${i}`, text: `track ${i} ` + 'z'.repeat(resultChars) + ` END-${i}` }] },
    a0(`track ${i} done`)]).flat(),
  u0('I was finally about to give your album a good listen'), a0('Enjoy it!'),
  ...Array.from({ length: 4 }, (_, i) => [u0(`chat ${i}`), a0(`reply ${i}`)]).flat()]

test('a /goal run before the first prompt is part of ⟨#0⟩, and folds with the agent\'s memory of it', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: goalRun(80_000) })
  const s: any = await $.tool.call({ tool: T0('fold_status') } as any)
  expect(String(s.result)).toMatch(/⟨#0⟩ ~\d{3}k\s+I was finally about to give your album/)   // the build counts, the preview is the prompt
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 0, to_turn: 0, text: 'I made the album in a long /goal run; Tekis then said he was about to listen.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  const texts = (r.messages ?? []).map((m: any) => m.text)
  expect(texts[0]).toMatch(/^\[⟨#0⟩ folded/)
  expect(texts.some((t: string) => t.includes('Goal set'))).toBe(false)                         // the opening rows went with it
  expect((r.messages ?? []).some((m: any) => (m.toolUses ?? []).length || (m.toolResults ?? []).length)).toBe(false)
  expect(texts).toContain('chat 0')
  expect(st.summarized).toBe(0)
})

test('a single turn too large for one archive file is archived in parts and read back whole', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: goalRun(900_000) })            // ~5.4M chars in ⟨#0⟩
  await $.tool.call({ tool: T0('remember'), from_turn: 0, to_turn: 0, text: 'My memory of the long build, in my own words.' } as any)
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect((r.messages ?? [])[0]?.text).toMatch(/^\[⟨#0⟩ folded/)
  expect([...st.files.keys()].filter(k => /\/archive\/[^/]+\/0-0\.[a-z0-9]+\.part\d+\.json$/.test(k)).length).toBeGreaterThan(1)
  st.messages = r.messages
  const back: any = await $.tool.call({ tool: T0('recall'), from_turn: 0, to_turn: 0, max_chars: 10_000_000 } as any)
  expect(String(back.result)).toContain('make track 5')                                          // from the last part
})

test('at the ceiling inside a /goal run (all one turn), the notice asks for nothing it can\'t have', async ($, on) => {
  const rows = goalRun(80_000).slice(0, 2 + 6 * 3)                               // the run, no prompt yet
  kit0(on, { tokens: 165_000, messages: rows })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  const r: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  const ctx = (r.context ?? []).join('\n')
  expect(ctx).toContain('nothing to remember yet')
  expect(ctx).not.toContain('Please write memories')
})
test('at the ceiling with only the opening left, ⟨#0⟩ is mentioned as a fact, not asked for', async ($, on) => {
  kit0(on, { tokens: 165_000, messages: goalRun(80_000) })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  const r: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  const ctx = (r.context ?? []).join('\n')
  expect(ctx).toMatch(/what remains is your opening turn ⟨#0⟩ \(~\d+% of the conversation so far\), which folds only if you choose to remember it/)
  expect(ctx).not.toContain('Please write memories')
})

test('a turn-end ceiling notice is worded for the turn that reads it (⟨#0⟩ rememberable by then)', async ($, on) => {
  const rows = [...goalRun(80_000), ]                                             // prompt at ⟨#0⟩, chats ⟨#1⟩–⟨#4⟩
  const st = kit0(on, { tokens: 165_000, messages: rows.slice(0, 2 + 6 * 3 + 2) }) // only ⟨#0⟩ so far: current ⟨#0⟩
  await $.turn.start({ text: 'I was finally about to give your album a good listen', turnId: 't0' } as any)
  await $.turn.complete({ turnId: 't0', reason: 'answer', answer: 'ok', durationMs: 10, isAborted: false } as any)
  const n: any = await $.prompt.submit({ text: 'next' } as any)
  const ctx = (n.context ?? []).join('\n')
  expect(ctx).toMatch(/your opening turn ⟨#0⟩ \(~\d+% of the conversation so far\), which folds only if you choose/)
  expect(ctx).not.toContain('nothing to remember yet')
  void st
})
test('a 0.3.0 memory of ⟨#0⟩ never folds an opening run it didn\'t describe', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: goalRun(80_000) })
  await $.tool.call({ tool: T0('fold_status') } as any)
  // written by 0.3.0: fingerprint field spanKey2, from the prompt row only
  const k2 = spanKeyOf(segment(st.messages as any, 'anytag'), 0, 0, 2)          // exactly what 0.3.0 stored
  const key0 = segment(st.messages as any, 'anytag')[0]!.key
  st.files.set(`${SD}/agent.d/01760000000000-000001-old.json`, JSON.stringify({ type: 'remember', from: 0, to: 0, text: 'Tekis said he was about to listen.', fromKey: key0, toKey: key0, spanKey2: k2 }))
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect((r.messages ?? []).some((m: any) => /^\[⟨#0⟩ folded/.test(m.text))).toBe(false)
})
test('recall says plainly when an archive part is missing', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: goalRun(900_000) })
  await $.tool.call({ tool: T0('remember'), from_turn: 0, to_turn: 0, text: 'My memory of the long build, in my own words.' } as any)
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  st.messages = r.messages
  const part = [...st.files.keys()].find(k => /\/0-0\.[a-z0-9]+\.part1\.json$/.test(k))!
  st.files.delete(part)
  const back: any = await $.tool.call({ tool: T0('recall'), from_turn: 0, to_turn: 0 } as any)
  expect(String(back.result)).toContain("isn't readable here")
})

test('a turn-end notice with only ⟨#0⟩ so far, read without a new prompt, never claims ⟨#0⟩ is rememberable now', async ($, on) => {
  kit0(on, { tokens: 165_000, messages: goalRun(80_000).slice(0, 2 + 6 * 3 + 2) })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  await $.turn.start({ text: 'I was finally about to give your album a good listen', turnId: 't0' } as any)
  await $.turn.complete({ turnId: 't0', reason: 'answer', answer: 'ok', durationMs: 10, isAborted: false } as any)
  const r: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)   // a /goal continuation: no prompt
  const ctx = (r.context ?? []).join('\n')
  expect(ctx).toContain('once a later turn has begun with a new prompt')
})
test('a 0.3.0 memory of ⟨#0⟩ still folds when only a /model row came before the prompt', async ($, on) => {
  const rows = [u0('<command-name>/model</command-name>'), u0('<local-command-stdout>Set model to Fable</local-command-stdout>'),
    u0('opening prompt ' + 'q'.repeat(40_000)), a0('reply ' + 'r'.repeat(40_000)),
    ...Array.from({ length: 6 }, (_, i) => [u0(`later ${i}`), a0('w'.repeat(30_000))]).flat()]
  const st = kit0(on, { tokens: 170_000, messages: rows })
  await $.tool.call({ tool: T0('fold_status') } as any)
  const k2 = spanKeyOf(segment(st.messages as any, 'anytag'), 0, 0, 2)
  const key0 = segment(st.messages as any, 'anytag')[0]!.key
  st.files.set(`${SD}/agent.d/01760000000000-000001-old.json`, JSON.stringify({ type: 'remember', from: 0, to: 0, text: 'My memory of the opening prompt.', fromKey: key0, toKey: key0, spanKey2: k2 }))
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect((r.messages ?? [])[0]?.text).toMatch(/^\[⟨#0⟩ folded/)
})
test('a stale memory never blocks writing a fresh one over its turns', async ($, on) => {
  const st = kit0(on, { tokens: 130_000, messages: goalRun(80_000) })
  await $.tool.call({ tool: T0('fold_status') } as any)
  const ts = segment(st.messages as any, 'anytag')                                // end keys match; the fingerprint doesn't
  st.files.set(`${SD}/agent.d/01760000000000-000001-old.json`, JSON.stringify({ type: 'remember', from: 0, to: 2, text: 'An old memory that no longer matches.', fromKey: ts[0]!.key, toKey: ts[2]!.key, spanKey3: 'nope' }))
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 1, to_turn: 2, text: 'A fresh memory of turns one and two.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
})

test('a promptless /goal run below the line is never summarized on an auto compaction, however high the estimate', async ($, on) => {
  const rows = goalRun(80_000, 8).slice(0, 2 + 8 * 3)                           // no prompt yet; estimate ~190k
  const st = kit0(on, { tokens: 135_000, messages: rows })                       // real reading: under the 167.2k line
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect(st.summarized).toBe(0)
  expect(String(r.skip ?? '')).toContain('fold')
})
