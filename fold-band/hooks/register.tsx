import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'
import type { FoldView } from '../types'

// One line under the prompt with this session's folding state, read from what the fold mod
// publishes (turnmap.json, setup.json in its state folder). A setup problem, if any, takes
// the line's place. Silent when the session has no fold state. Only the person sees it.
const view = atom({ plugin: 'fold-band', key: 'view' } as const, null)

async function refresh($: any) {
  try {
    const home = (await $.env.get('HOME')) ?? ''
    const dir = `${home}/.local/state/claude-code-fold/${await $.session.id()}`
    if (!(await $.fs.exists(`${dir}/turnmap.json`))) { await update($, view, () => null); return }
    const t = JSON.parse(await $.fs.read(`${dir}/turnmap.json`))
    let problems: { text: string; tell?: boolean; short?: string }[] = []
    try { problems = JSON.parse(await $.fs.read(`${dir}/setup.json`)).problems ?? [] } catch { }
    const v: FoldView = {
      status: String(t.status ?? 'ok'), tokens: Number(t.tokens ?? 0), budget: Number(t.budget ?? 0),
      folded: (t.folded ?? []).length, turn: Number(t.turns ?? 1) - 1, doctor: !!t.doctorRequested,
      problem: problems.find(p => p.tell !== false)?.text, more: Math.max(0, problems.filter(p => p.tell !== false).length - 1),
      note: problems.find(p => p.tell === false)?.short,
    }
    await update($, view, () => v)
  } catch {
    await update($, view, () => null)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => { const r = await next(e); await refresh($); return r })
  on('turn.complete', async ($, e, next) => { const r = await next(e); await refresh($); return r })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, view)
    if (v === null || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const k = (n: number) => `${Math.round(n / 1000)}k`
    if (v.problem) return (
      <Box paddingX={1}>
        <Text color="yellow">⚠ fold: </Text>
        <Text>{v.problem}{v.more ? ` (+${v.more} more in setup.json)` : ''}</Text>
      </Box>
    )
    const color = v.status === 'ok' ? 'gray' : v.status === 'heads_up' ? 'cyan' : v.status === 'at_ceiling' ? 'red' : 'yellow'
    return (
      <Box paddingX={1}>
        <Text color={color}>⟨fold⟩ </Text>
        <Text dimColor>
          ~{k(v.tokens)} · budget {k(v.budget)} · {v.folded} folded · ⟨#{v.turn}⟩ · {v.status.replace('_', ' ')}
          {v.doctor ? ' · Doctor requested' : ''}
          {v.note ? ` · ${v.note}` : ''}
        </Text>
      </Box>
    )
  })
}
