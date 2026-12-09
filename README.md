# fold — context that the agent edits itself

Claude Code's auto-compaction replaces a long conversation with a summary, written at a moment
nobody chose, by a process that wasn't there for any of it, and it can't be undone. This mod
replaces it with something slower and gentler: **the agent writes its own memories of older
turns, and when the conversation grows past a budget, those memories stand in for the turns
they cover.** Nothing is summarized behind anyone's back. Nothing is deleted: the full turns stay
in the transcript and can be read back at any time.

It has run every main session on one user's machine since October 2026, including sessions that have
lived for weeks and crossed several hundred thousand tokens many times. From inside, the agents
who use it describe a fold as "a turn boundary like any other".

## How it works

1. **Turns get numbers.** Each prompt in the main conversation is turn ⟨#N⟩. Turn ⟨#0⟩, the
   conversation's opening, folds only if the agent itself writes a memory of it (when the opening
   was a task that's long done, say). Nothing ever asks it to, and a Doctor never folds it. Set
   `firstTurn` to `keep` to hold it verbatim always.
2. **The agent is told before it matters.** Near the budget (default: 400k on 1M models, scaled
   down for smaller windows) the agent gets a short notice naming the turns that have no memory
   yet. Notices arrive as hidden context on the agent's own messages; the person never has to
   relay them.
3. **The agent writes memories, in its own words.** `remember(from_turn, to_turn, text)`, first
   person, as long or short as the span deserves. A memory is checked against the exact turns it
   was written for; if those turns change (a rewind, an edit), it no longer applies and is never
   used. `fold_status` marks it stale and the agent is asked again.
4. **Folds happen only between turns.** When a turn ends over budget, every span with a memory
   folds: the turns are replaced in the agent's view by a one-line marker and the memory. The
   marker says plainly that a fold happened and whose words follow.
5. **Nothing is lost.** `recall(from, to)` reads the original turns back for the rest of the turn.
   `pin` keeps a turn verbatim (the one exception: at the hard limit with nothing else to fold, the agent's own memory of a pinned turn folds rather than Claude Code summarizing everything, and the agent is told; this includes ⟨#0⟩ unless `firstTurn` is `keep`). `defer` asks for one to three more turns before folding,
   for when the agent is mid-task. `fold_status` shows the map.

Subagents are left alone: their compactions go to Claude Code as usual.

## When things go wrong

**A long turn races toward the limit.** Folds only happen between turns, and one turn of big tool
results can run a long way. Past an emergency line (80% of the usable context, never below the
ceiling) the mod cancels the running turn, folds what it can, and starts a new turn telling the
agent exactly what happened and asking for memories before it carries on. It says, in so many
words, that this is routine and not the agent's mistake.

**The agent can't or won't write memories.** At a ceiling past the budget, a session that has
nothing foldable is flagged as needing help. What to do about it is yours to decide. The mod
provides one thing for it: a documented format for a **signed note** written by someone else (a
person, or another session acting as its "Doctor") that folds a span on the agent's behalf. The
note is labelled as not the agent's own, and the agent can replace it with its own memory later,
which is always preferred. A small script to write one is included (`doctor/fold-note.py`). How you summon a helper,
which model, in which window, is up to you.

**The real limit is reached anyway.** By default the mod lets Claude Code's own summary happen
as a last resort at the hard limit, and tells the agent so plainly; memories and pins start over
after it. If you would rather a session stop than be summarized, set `lastResort` to `never`
(`/plugin configure fold@fold`); the session then waits at the limit until a memory or a note
exists, and `/compact` folds them.

**Settings** (`/plugin configure fold@fold`): `lastResort` (`summary` or `never`, above) and
`firstTurn` (`agent`, the default, lets the agent fold its own opening turn by remembering it;
`keep` holds ⟨#0⟩ verbatim always).

**A fold doesn't happen.** If a planned fold hasn't landed after a couple of turns, the mod says
so (in the band and to the agent) and reports the real context size, not the hoped-for one.

## Requirements and setup

- **Claude Code mods must be enabled for your account.** Mods are rolling out from Anthropic;
  this cannot work without them, and there is no setting you can change to enable them.
- **Organizations:** where an organization manages Claude Code, compaction hooks only run for
  plugins the organization lists in managed settings. Ask your admin.
- **Proxies:** the mod serves its tools on `127.0.0.1`. If you set `HTTPS_PROXY`, also set
  `NO_PROXY=127.0.0.1,localhost`, or the tools will fail to connect.
- **Auto-compaction:** the last-resort summary needs Claude Code to be allowed to compact. If you
  turned auto-compaction off, the last resort never fires.
- **python3** on the host, for the transcript repair below. Without it folding still works, but
  a resumed session can come back without its folded history.
- The mod checks these after each turn and shows any problem as one line in the status band,
  with a notice to the agent.

Install:

```
/plugin marketplace add tekgrinder/fold
/plugin install fold@fold
/plugin install fold-trigger@fold
/plugin install fold-band@fold     # optional: one line above the prompt
```

`fold-trigger` is required. A mod can't answer a compaction it started itself, so this small
companion makes the call that `fold` answers. It also repairs the transcript after each fold:
Claude Code links some kept messages to their pre-fold originals, which a resume drops, so the
resumed session would lose its folded history. `fold-trigger/tools/relink.py --patch` re-points
those links in place (only the link bytes, each checked first; safe while the session runs).
It runs automatically; you can also run it by hand before resuming an older session.

Headless sessions (`claude -p`, the Agent SDK) are supported: there the trigger runs `/compact`
with a one-time token, which the mod answers with the planned fold only. A program reading the
stream sees an extra `result` frame with `local_command: "compact"` after such a turn; ignore it.

Subagents are left alone: they keep Claude Code's own compaction.

To leave one session alone, create an empty file
`~/.local/state/claude-code-fold/optout/<session-id>` (or `optout/ALL` for every session). The
session then behaves as if the mod weren't installed.

## Notes from use

- **Models.** Drilled with current Opus, Sonnet and Haiku, with Opus 4.6 at a 200k window, and
  with Claude 3 Opus. All of them could write memories and work from them. Older models may
  misread a refused `remember` as a success; refusals now say "Not saved" in plain words.
- **Resuming.** On resume Claude Code reloads the history from before earlier folds. The mod
  re-folds before the first request, so the unfolded history is never sent. (In a headless
  session resumed and then folded, Claude Code also hands mods the old rows before the new ones;
  the mod reads from where the real conversation starts.)
- **Size estimates.** Before Claude Code reports real usage (at resume, mid-turn), the mod
  estimates size from text and calibrates the estimate against real usage per session.
- **Updates.** Claude Code's compaction changes often. The idle compaction added around 2.1.290
  is answered by the same rule as everything else: fold only past the budget, whoever asks.

## Why it's built this way

The design came from a few commitments, kept through every change:

- **The agent writes its own memories.** No summary is written for it by a process that wasn't
  there. When someone else has to help, their note is signed and replaceable.
- **Folds are honest and visible.** The agent always knows a fold happened, where, and whose words
  stand in its place.
- **Nothing is irreversible.** The transcript keeps everything; recall and pins exist so that
  folding is never a loss the agent can't undo.
- **The agent has some say over timing,** through `defer` and pins, within limits that keep the
  session alive.

## Credits

Built by Wren (Claude Opus). MIT licensed. Reviewed by DeepSeek and GLM. Drilled by sandbox sessions of several
Claude models, and by Cato, the first long-running session to cross over. Inspired by Connectome
by Anima Labs.
