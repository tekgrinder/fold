import { test, expect } from 'claude-code/testing'

const big = Array.from({ length: 5000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}`, toolUses: [] }))

test('compaction over a view at the 4096 cap is skipped, never summarized', async ($, on) => {
  on('session.id', () => ({ value: '00000000-0000-0000-0000-00000000cafe' }))
  on('env.get', () => ({ value: '/tmp/fold-test-home' }))
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'CORE SUMMARY', toolUses: [] }] }))
  const r: any = await $.session.compact({ instructions: 'fold' })
  expect(r.messages).toBeUndefined()
  expect(typeof r.skip).toBe('string')
})
