import type { Register } from 'claude-code'

// fold-trigger: makes the compaction call that fold answers with a fold (a mod is never asked
// to answer a compaction it started itself), and keeps the transcript resumable afterwards.
//
// 1. After each main turn, if fold left a fresh compaction request for this session, call
//    $.session.compact(); in a headless session (-p / SDK), where that isn't available, run
//    the /compact command instead, with the instructions 'fold' (fold answers it by its plan
//    only, never with a summary). If fold isn't loaded there is no request, so nothing happens.
// 2. After a fold, Claude Code writes the kept messages again, but links each kept tool result
//    to the original before the boundary, which a resume drops; the resume then loses the
//    folded history. tools/relink.py --patch points those links at the copies, overwriting
//    only the uuid bytes (same length, each checked first), so it's safe while the session
//    runs. It needs python3; without it a resume can still be repaired by hand (README).
// 3. It leaves a heartbeat at session start and records when it fired, so fold's self-check
//    can tell when it's missing or its call never arrives.

async function stateDir($: any): Promise<string> {
  const home = (await $.env.get('HOME')) ?? ''
  if (!home.startsWith('/')) throw new Error('HOME is not set')
  return `${home}/.local/state/claude-code-fold/${await $.session.id()}`
}

/** Repair the links a fold left in the transcript, a moment after it (or at start, for older folds). */
function relink($: any, delay: number) {
  $.clock.after(delay, async () => {
    const dir = await stateDir($).catch(() => '')
    if (!dir) return
    try {
      const r = await $.process.run(['python3', `${$.plugin.root}/tools/relink.py`, '--patch', '--quiet', '--session', await $.session.id()], { timeoutMs: 60_000 })
      await $.fs.write(`${dir}/relink-last`, JSON.stringify({ ts: await $.clock.now(), exitCode: r.exitCode, out: r.stdout.slice(0, 300), err: r.stderr.slice(0, 300) }))
    } catch (err: any) {
      await $.fs.write(`${dir}/relink-last`, JSON.stringify({ ts: await $.clock.now(), error: String(err?.message ?? err).slice(0, 300) })).catch(() => {})
    }
  })
}

/** Look for a fresh request at each delay in turn: fold may finish planning after the first look
 *  (hook order), and a call can be refused while a turn runs. Only the last failure is reported. */
function fire($: any, delays: number[] = [1500, 4000, 9000]) {
  const [delay, ...rest] = delays
  $.clock.after(delay, async () => {
    try {
      const path = `${await stateDir($)}/compact-request`
      if (!(await $.fs.exists(path))) { if (rest.length) fire($, rest); return }
      const req = JSON.parse(await $.fs.read(path))
      // an old or answered request: this turn's may not be written yet, so look again later
      if (req.done || (await $.clock.now()) - Number(req.ts) > 30_000) { if (rest.length) fire($, rest); return }
      const fired = { ...req, done: true, firedAt: await $.clock.now() }
      await $.fs.write(path, JSON.stringify(fired))
      try {
        await $.session.compact({ instructions: 'fold' })
        relink($, 2000)
      } catch (err: any) {
        const msg = String(err?.message ?? err)
        if (/headless/i.test(msg)) {
          if (!req.nonce) { await $.fs.write(path, JSON.stringify({ ...fired, error: 'headless: the request carries no nonce (fold and fold-trigger versions differ?); not running /compact' })); return }
          try {
            await $.command.run({ command: 'compact', args: `fold ${req.nonce}` })
            await $.fs.write(path, JSON.stringify({ ...fired, via: 'command' }))
            relink($, 2000)
          } catch (err2: any) {
            if (rest.length) { await $.fs.write(path, JSON.stringify({ ...req, lastError: String(err2?.message ?? err2).slice(0, 250) })); fire($, rest); return }
            await $.fs.write(path, JSON.stringify({ ...fired, error: `headless /compact: ${String(err2?.message ?? err2).slice(0, 250)}` }))
          }
          return
        }
        if (rest.length) { await $.fs.write(path, JSON.stringify({ ...req, lastError: msg.slice(0, 250) })); fire($, rest); return }
        await $.fs.write(path, JSON.stringify({ ...fired, error: msg.slice(0, 300) }))
      }
    } catch { /* the next turn tries again */ }
  })
}

export const register: Register = on => {
  on('turn.complete', async ($, e: any, next) => {
    const r = await next(e)
    if (!e.agentId) fire($)
    return r
  })
  // On a resume, fold plans a re-fold at session start; its start check may need a few seconds
  // (the transcript loads after start), so look several times. A request done or stale is ignored.
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try { await $.fs.write(`${await stateDir($)}/trigger`, JSON.stringify({ ts: await $.clock.now() })) } catch { }
    fire($, [1500, 3000, 5000, 8000, 11000])
    relink($, 15_000)   // links left by folds before this version
    return r
  })
}
