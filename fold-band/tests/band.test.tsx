import { test, expect, mock } from 'claude-code/testing'

const SID = '00000000-0000-0000-0000-0000000000cd'
const DIR = `/tmp/h/.local/state/claude-code-fold/${SID}`
function files(on: any, f: Record<string, string>) {
  mock.env(on, { HOME: '/tmp/h' })
  on('session.id', () => ({ value: SID }))
  on('fs.exists', ($: any, e: any) => ({ value: e.path in f }))
  on('fs.read', ($: any, e: any) => e.path in f ? { value: f[e.path] } : Promise.reject(new Error('ENOENT')))
  on('session.start', ($: any, e: any) => ({ cwd: '/' }))
}
const turnmap = JSON.stringify({ turns: 13, tokens: 352_000, budget: 400_000, folded: [[1, 4]], status: 'heads_up' })

test('band: the status line', async ($, on) => {
  files(on, { [`${DIR}/turnmap.json`]: turnmap })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as any)
  const ui = await $.ui.mount({ plugin: 'fold-band', surface: 'terminal', component: 'AbovePrompt', props: {} } as any)
  expect(await ui.find({ type: 'Text', text: /~352k · budget 400k · 1 folded · ⟨#12⟩ · heads up/ })).toBeDefined()
})

test('band: a setup problem takes the line', async ($, on) => {
  files(on, { [`${DIR}/turnmap.json`]: turnmap, [`${DIR}/setup.json`]: JSON.stringify({ problems: [
    { id: 'autocompact-off', tell: false, short: 'auto-compact off: no last resort', text: '...' },
    { id: 'trigger', tell: true, text: 'fold-trigger is not running in this session.' }] }) })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as any)
  const ui = await $.ui.mount({ plugin: 'fold-band', surface: 'terminal', component: 'AbovePrompt', props: {} } as any)
  expect(await ui.find({ type: 'Text', text: /fold-trigger is not running/ })).toBeDefined()
})

test('band: silent without fold state (passes the drawing on)', async ($, on) => {
  files(on, {})
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as any)
  const ui = await $.ui.mount({ plugin: 'fold-band', surface: 'terminal', component: 'AbovePrompt', props: {} } as any)
    .catch(() => null)                                            // older harnesses: nothing beneath to draw
  if (ui) expect(await ui.find({ type: 'Text', text: /fold/ })).toBeUndefined()
})
