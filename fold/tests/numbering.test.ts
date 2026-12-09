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
const T0 = (n: string) => 'mcp__fold__' + n
const tasky = () => [u0('Build me a Firefox extension that ' + 'x'.repeat(60_000)), a0('built ' + 'y'.repeat(60_000)),
  ...Array.from({ length: 7 }, (_, n) => [u0(`later turn ${n + 1}`), a0(`reply ${n + 1} ` + 'w'.repeat(30_000))]).flat()]

test('firstTurn agent (default): the agent may remember ⟨#0⟩ and it folds', async ($, on) => {
  const st = kit0(on, { tokens: 170_000, messages: tasky() })
  const w: any = await $.tool.call({ tool: T0('remember'), from_turn: 0, to_turn: 0, text: 'Tekis opened by asking for a Firefox extension; I built it and it shipped.' } as any)
  expect(String(w.result)).toContain('saved')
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
  expect(String(w.result)).toContain('saved')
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
  expect(String(w.result)).toContain('saved')
  // resumed: the same call now appears on two rows
  st.messages = live.flatMap((m: any) => m.toolUses?.length ? [m, { ...m, text: 'thinking row' }] : [m])
  const r: any = await $.session.compact({ trigger: 'auto', messages: st.messages } as any)
  expect((r.messages ?? []).map((m: any) => m.text)).toContain('My memory of turns one and two, with their reads.')
})
