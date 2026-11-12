import { test, expect } from 'claude-code/testing'
import { kit } from './kit'

const SID = '00000000-0000-0000-0000-0000000000ab'
const DIR = `/tmp/fold-test-home/.local/state/claude-code-fold/${SID}`
const problems = (st: any) => JSON.parse(st.files.get(`${DIR}/setup.json`) ?? '{"problems":[]}').problems.map((p: any) => p.id)
async function turnEnd($: any) {
  await $.turn.start({ text: 'hi', turnId: 't1' } as any)
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'done', durationMs: 10, isAborted: false } as any)
}

test('no fold-trigger: the band gets a line and the agent is told once', async ($, on) => {
  const st = kit(on)
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  await turnEnd($)
  expect(problems(st)).toEqual(['trigger'])
  const r1: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect((r1.context ?? []).join('\n')).toContain('fold-trigger is not running')
  await turnEnd($)
  const r2: any = await $.tool.call({ tool: 'Read', file_path: '/y' } as any)
  expect((r2.context ?? []).join('\n')).not.toContain('fold-trigger')
})

test('with the trigger\'s heartbeat and nothing else wrong: no problems', async ($, on) => {
  const st = kit(on)
  st.files.set(`${DIR}/trigger`, '{}')
  await turnEnd($)
  expect(problems(st)).toEqual([])
})

test('a proxy without NO_PROXY for 127.0.0.1 is a problem; with it, none', async ($, on) => {
  const st = kit(on, { env: { HTTPS_PROXY: 'http://proxy:3128' } })
  st.files.set(`${DIR}/trigger`, '{}')
  await turnEnd($)
  expect(problems(st)).toEqual(['proxy'])
})
test('a proxy with NO_PROXY=localhost is fine', async ($, on) => {
  const st = kit(on, { env: { HTTPS_PROXY: 'http://proxy:3128', NO_PROXY: 'example.com, localhost' } })
  st.files.set(`${DIR}/trigger`, '{}')
  await turnEnd($)
  expect(problems(st)).toEqual([])
})

test('a fold request that never reached the mod is reported', async ($, on) => {
  const st = kit(on)
  st.files.set(`${DIR}/trigger`, '{}')
  st.files.set(`${DIR}/compact-request`, JSON.stringify({ at: 3, ts: st.clock.now() - 20_000, done: true, firedAt: st.clock.now() - 18_000 }))
  await turnEnd($)
  expect(problems(st)).toEqual(['unreached'])
})

test('auto-compact off under the summary last resort: a band line, no notice', async ($, on) => {
  const st = kit(on, { env: { DISABLE_AUTO_COMPACT: '1' } })
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  st.files.set(`${DIR}/trigger`, '{}')
  await turnEnd($)
  expect(problems(st)).toEqual(['autocompact-off'])
  const r: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect((r.context ?? []).join('\n')).not.toContain('Setup problem')
})
test('auto-compact off under never: nothing to say', { options: { lastResort: 'never' } }, async ($, on) => {
  const st = kit(on, { env: { DISABLE_AUTO_COMPACT: '1' } })
  st.files.set(`${DIR}/trigger`, '{}')
  await turnEnd($)
  expect(problems(st)).toEqual([])
})
