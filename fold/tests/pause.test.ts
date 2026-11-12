import { test, expect } from 'claude-code/testing'
import { kit, log } from './kit'

// 200k window: the emergency line is 167.2k (tests/budget.spec.ts)
const read = (chars: number) => { const t = 'x'.repeat(chars); return { result: t, text: t } }

test('parallel reads that return together are summed: the turn pauses before the hard stop', async ($, on) => {
  const st = kit(on, { tokens: 120_000 })
  on('tool.call', () => read(7_000 * 3.5)) // each ~7k tokens
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  for (let i = 0; i < 6; i++) await $.tool.call({ tool: 'Read', file_path: `/f${i}` } as any)
  expect(st.aborted).toEqual([])                 // 120k + 6·7k = 162k: under the line
  await $.tool.call({ tool: 'Read', file_path: '/f6' } as any)
  expect(st.aborted).toEqual(['t1'])             // 169k: over 167.2k
  await $.tool.call({ tool: 'Read', file_path: '/f7' } as any)
  expect(st.aborted).toEqual(['t1'])             // once per crossing
  expect(log(st).some(l => l.event === 'emergency-pause' && Math.abs(l.pending - 49_000) < 20)).toBe(true)
})

test('a new usage reading replaces the pending sum instead of adding to it', async ($, on) => {
  const st = kit(on, { tokens: 120_000 })
  on('tool.call', () => read(7_000 * 3.5))
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  for (let i = 0; i < 5; i++) await $.tool.call({ tool: 'Read', file_path: `/f${i}` } as any)
  st.tokens = 155_000                            // the request after them: they're in usage now
  await $.tool.call({ tool: 'Read', file_path: '/g' } as any)
  expect(st.aborted).toEqual([])                 // 155k + 7k, not 155k + 42k
})

test('an image read counts what the model reads, not its base64', async ($, on) => {
  const st = kit(on, { tokens: 150_000 })
  on('tool.call', () => ({ result: { type: 'image', source: { type: 'base64', data: 'A'.repeat(1_500_000) } } }))
  await $.turn.start({ text: 'look', turnId: 't1' } as any)
  await $.tool.call({ tool: 'Read', file_path: '/shot.png' } as any)
  expect(st.aborted).toEqual([])
})

test('subagent tool results never pause the main turn', async ($, on) => {
  const st = kit(on, { tokens: 160_000 })
  on('tool.call', () => read(20_000 * 3.5))
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  await $.tool.call({ tool: 'Read', file_path: '/f', agentId: 'sub1' } as any)
  expect(st.aborted).toEqual([])
})

test('an opted-out session is never paused', async ($, on) => {
  const st = kit(on, { tokens: 170_000 })
  st.files.set('/tmp/fold-test-home/.local/state/claude-code-fold/optout/00000000-0000-0000-0000-0000000000ab', '')
  on('tool.call', () => read(10_000))
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  await $.tool.call({ tool: 'Read', file_path: '/f' } as any)
  expect(st.aborted).toEqual([])
})
