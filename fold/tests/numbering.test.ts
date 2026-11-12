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
