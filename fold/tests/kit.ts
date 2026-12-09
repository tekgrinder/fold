import { mock } from 'claude-code/testing'
// Shared mocks for the engine-harness tests: an in-memory filesystem, a usage reading the
// test can move, an env map, and a record of the calls the mod makes beneath it.
export const u = (text: string) => ({ role: 'user', text, toolUses: [] })
export const a = (text: string) => ({ role: 'assistant', text, toolUses: [] })

export function kit(on: any, opts: { sid?: string; env?: Record<string, string>; window?: number; tokens?: number; messages?: any[] } = {}) {
  const st = {
    files: new Map<string, string>(),
    tokens: opts.tokens ?? 1_000,
    window: opts.window ?? 200_000,
    messages: opts.messages ?? [u('first prompt'), a('ok')],
    aborted: [] as string[],
    submitted: [] as string[],
    toasts: [] as string[],
    summarized: 0,
    clock: mock.clock(on, { now: 1_760_000_000_000 }),
  }
  mock.env(on, { HOME: '/tmp/fold-test-home', ...(opts.env ?? {}) })
  on('session.id', () => ({ value: opts.sid ?? '00000000-0000-0000-0000-0000000000ab' }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [], context: { tokens: st.tokens, window: st.window, percent: 0 } } }))
  on('session.messages', () => ({ value: st.messages }))
  on('fs.exists', ($: any, e: any) => ({ value: st.files.has(e.path) || [...st.files.keys()].some(k => k.startsWith(e.path + '/')) }))
  on('fs.read', ($: any, e: any) => st.files.has(e.path) ? { value: st.files.get(e.path) } : Promise.reject(new Error('ENOENT')))
  // the real fs caps a write at 4 MiB: so does the mock, or a test of large archives proves nothing
  on('fs.write', ($: any, e: any) => { if (new TextEncoder().encode(e.text).length > 4 * 1024 * 1024) return Promise.reject(new Error('EFBIG: over 4 MiB')); st.files.set(e.path, e.text); return { value: undefined } })
  on('fs.list', ($: any, e: any) => ({ value: [...new Set([...st.files.keys()].filter(k => k.startsWith(e.path + '/')).map(k => k.slice(e.path.length + 1).split('/')[0]))].map(name => ({ name, kind: 'file', size: 0, mtimeMs: 0, isLink: false })) }))
  on('turn.abort', ($: any, e: any) => { st.aborted.push(e.turnId); return { value: undefined } })
  on('prompt.submit', ($: any, e: any) => { st.submitted.push(e.text); return e })
  on('ui.toast', ($: any, e: any) => { st.toasts.push(String(e.text ?? e)); return { value: undefined } })
  on('tool.register', () => ({ value: undefined }))
  on('session.compact', () => { st.summarized++; return { messages: [u('SUMMARY BY CLAUDE CODE')] } })
  on('turn.start', ($: any, e: any) => e)
  on('turn.complete', ($: any, e: any) => ({ text: '' }))
  return st
}

export const log = (st: { files: Map<string, string> }) =>
  [...st.files.entries()].filter(([k]) => k.includes('/log.d/')).sort().map(([, v]) => JSON.parse(v))
