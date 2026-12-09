import { test, expect } from 'claude-code/testing'
import { kit, u, a } from './kit'

// 200k window: budget 140.8k, ceiling 158.4k, emergency line 167.2k, tail 35.2k (budget.spec.ts)
const T = (n: number) => 'mcp__fold__' + n
// eight turns of ~14.7k tokens each (by the text estimate): the tail holds the last two
const big = () => Array.from({ length: 8 }, (_, n) => [u(`prompt number ${n}`), a(`reply ${n} ` + 'w'.repeat(50_000))]).flat()
async function compactWith($: any, st: any, trigger: 'auto' | 'manual') {
  return await $.session.compact({ trigger, messages: st.messages } as any)
}

test('at the hard limit with nothing to fold: Claude Code summarizes, and the agent is told', async ($, on) => {
  const st = kit(on, { tokens: 170_000, messages: big() })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  const r: any = await compactWith($, st, 'auto')
  expect(st.summarized).toBe(1)
  expect(r.messages?.[0]?.text).toBe('SUMMARY BY CLAUDE CODE')
  st.messages = r.messages                                          // the summary is now the conversation
  const next: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect((next.context ?? []).join('\n')).toContain('Claude Code summarized this conversation')
})

test('below the emergency line (an idle compaction, say): a skip, never a summary', async ($, on) => {
  const st = kit(on, { tokens: 100_000, messages: big() })
  const r: any = await compactWith($, st, 'auto')
  expect(st.summarized).toBe(0)
  expect(typeof r.skip).toBe('string')
})

test('lastResort never: a skip even at the hard limit', { options: { lastResort: 'never' } }, async ($, on) => {
  const st = kit(on, { tokens: 175_000, messages: big() })
  const r: any = await compactWith($, st, 'auto')
  expect(st.summarized).toBe(0)
  expect(typeof r.skip).toBe('string')
})

test('a person\'s /compact with nothing to fold summarizes; with never it refuses', async ($, on) => {
  const st = kit(on, { tokens: 20_000, messages: big() })
  await compactWith($, st, 'manual')
  expect(st.summarized).toBe(1)
})
test('/compact under never refuses', { options: { lastResort: 'never' } }, async ($, on) => {
  const st = kit(on, { tokens: 20_000, messages: big() })
  const r: any = await compactWith($, st, 'manual')
  expect(st.summarized).toBe(0)
  expect(typeof r.skip).toBe('string')
})

test('with a memory to fold, the hard limit folds it instead of summarizing', async ($, on) => {
  const st = kit(on, { tokens: 170_000, messages: big() })
  const w: any = await $.tool.call({ tool: T('remember'), from_turn: 1, to_turn: 3, text: 'I remember turns one to three, in my own words.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
  const r: any = await compactWith($, st, 'auto')
  expect(r.skip).toBeUndefined()
  expect(st.summarized).toBe(0)
  const texts = (r.messages ?? []).map((m: any) => m.text)
  expect(texts.some((t: string) => /^\[⟨#1⟩–⟨#3⟩ folded/.test(t))).toBe(true)
  expect(texts).toContain('I remember turns one to three, in my own words.')
})

test('after a summary, numbering starts over: old memories and pins no longer apply', async ($, on) => {
  const st = kit(on, { tokens: 170_000, messages: big() })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  await $.tool.call({ tool: T('remember'), from_turn: 1, to_turn: 3, text: 'A memory written before the summary.' } as any)
  await $.tool.call({ tool: T('pin'), turns: [2] } as any)
  // the turns the memory was written for are rewritten (its keys no longer match): nothing can fold
  st.messages = big().map((m: any, i: number) => i % 2 === 0 && i > 0 ? u(m.text + ' (edited)') : m)
  await compactWith($, st, 'auto')
  expect(st.summarized).toBe(1)
  st.messages = [u('SUMMARY BY CLAUDE CODE'), a('ok'), ...big().slice(2)]
  st.tokens = 120_000
  await $.tool.call({ tool: 'Read', file_path: '/x' } as any)        // the summary is confirmed from the view
  const s: any = await $.tool.call({ tool: T('fold_status') } as any)
  expect(String(s.result)).not.toMatch(/^\s+[mp] ⟨#/m)                // no memory or pin marks carried over
  const w: any = await $.tool.call({ tool: T('remember'), from_turn: 2, to_turn: 4, text: 'A memory of the new turns two to four.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)                       // not "overlaps your memory ⟨#1⟩–⟨#3⟩"
})

test('a view too long to fold: below the limit a skip, never a summary', async ($, on) => {
  const st = kit(on, { tokens: 100_000, messages: Array.from({ length: 5000 }, (_, i) => i % 2 ? a(`m${i}`) : u(`m${i}`)) })
  const r: any = await compactWith($, st, 'auto')
  expect(st.summarized).toBe(0)
  expect(typeof r.skip).toBe('string')
})
test('a view too long to fold, at the hard limit: the last resort applies (no wedge)', async ($, on) => {
  const st = kit(on, { tokens: 175_000, messages: Array.from({ length: 5000 }, (_, i) => i % 2 ? a(`m${i}`) : u(`m${i}`)) })
  await compactWith($, st, 'auto')
  expect(st.summarized).toBe(1)
})
test('a summary that never becomes the conversation changes nothing', async ($, on) => {
  const st = kit(on, { tokens: 170_000, messages: big() })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  await compactWith($, st, 'auto')
  expect(st.summarized).toBe(1)
  // the view still holds the old conversation (the summary was vetoed above us)
  const next: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect((next.context ?? []).join('\n')).not.toContain('Claude Code summarized')
  const w: any = await $.tool.call({ tool: T('remember'), from_turn: 1, to_turn: 2, text: 'Still the same conversation, so this memory applies.' } as any)
  expect(String(w.result)).toMatch(/^Memory of .* saved/)
})
test('with only a pinned memory at the hard limit, the memory folds rather than a summary', async ($, on) => {
  const st = kit(on, { tokens: 170_000, messages: big() })
  await $.tool.call({ tool: T('remember'), from_turn: 1, to_turn: 3, text: 'My own memory of one to three.' } as any)
  await $.tool.call({ tool: T('pin'), turns: [2] } as any)
  const r: any = await compactWith($, st, 'auto')
  expect(st.summarized).toBe(0)
  expect((r.messages ?? []).map((m: any) => m.text)).toContain('My own memory of one to three.')
})

test("fold-trigger's headless /compact fold <nonce> never summarizes, even with nothing planned", async ($, on) => {
  const st = kit(on, { tokens: 20_000, messages: big() })
  const r: any = await $.session.compact({ trigger: 'manual', instructions: 'fold stalenonce1234567890', messages: st.messages } as any)
  expect(st.summarized).toBe(0)
  expect(typeof r.skip).toBe('string')
})

test('a person typing /compact fold <words> gets a person\'s /compact', async ($, on) => {
  const st = kit(on, { tokens: 20_000, messages: big() })
  await $.session.compact({ trigger: 'manual', instructions: 'fold the deployment notes', messages: st.messages } as any)
  expect(st.summarized).toBe(1)
})
test('a summary is confirmed by finding it in the view, even after earlier rows (a doubled headless view)', async ($, on) => {
  const st = kit(on, { tokens: 170_000, messages: big() })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  const r: any = await compactWith($, st, 'auto')
  expect(st.summarized).toBe(1)
  st.messages = [...big(), ...r.messages]                           // old rows still in front
  const next: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect((next.context ?? []).join('\n')).toContain('Claude Code summarized this conversation')
})
