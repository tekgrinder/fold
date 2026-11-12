# Bug: after a plugin-answered compaction, kept tool results link to the pre-boundary originals, and a resume loses the conversation

**Claude Code:** 2.1.311 – 2.1.318 (Linux). First seen on resume around 2.1.306; the links have
been written this way since at least 2.1.296.

## Summary

When a `session.compact` hook answers a compaction with `{ messages }` that keep some of the
engine's own messages (passed back with their `handle`), Claude Code writes those kept messages
again after the `compact_boundary`, as copies with new `uuid`s. Each copy's `parentUuid` is
re-pointed to the copy before it, **except for messages carrying a `tool_result`**: those keep
`parentUuid` = the uuid of the original `tool_use` message, which is before the boundary.

On resume, the loader starts from the last boundary and drops what is before it. Walking back
from the newest message, the chain reaches the first kept `tool_result`, follows its parent to
a uuid that is no longer loaded, and stops. Everything between the boundary and that tool
result is gone from the resumed conversation. The first visible line is
`[Orphaned tool result removed due to conversation resume]`.

Nothing is lost on disk, but the resumed session silently loses most of its kept history.

## Reproduce

1. A mod whose `session.compact` hook returns the incoming `e.messages` (handles kept) with some
   earlier span replaced by two built messages (user + assistant). Kept messages must include at
   least one assistant `tool_use` / user `tool_result` pair.
2. Trigger it (`$.session.compact()` from another plugin, or `/compact`).
3. In the transcript, after the new `compact_boundary`: find a copied user entry with a
   `tool_result` block. Its `parentUuid` names an assistant entry *before* the boundary, while an
   identical copy of that assistant entry exists right above it, after the boundary.
4. Exit and `claude --resume <id>`.

Expected: the resumed conversation is the compacted one (built messages + kept messages + what
followed).
Actual: only the messages after the last kept `tool_result`.

## Measured

One real session (68 MB transcript, 6 compactions): resumed unchanged, **70 messages**; with the
138 crossing `parentUuid`s re-pointed to their post-boundary copies, **944 messages** (the full
compacted view plus everything since). Same for a second session (110 crossing links).

## Fix

When writing the kept messages after the boundary, map `parentUuid` through the
original→copy uuid map for every entry, tool results included. (Workaround we ship: re-point
each crossing `parentUuid` to the copy of its parent in the same block, a same-length overwrite
of the uuid bytes.)

---

# Related: after a headless resume and a compaction, `$.session.messages()` holds the history twice

**Claude Code:** 2.1.318, headless (`-p --input-format stream-json`).

Resume a headless session (`--resume <id>`), then compact it (a plugin's `$.command.run({ command:
'compact' })` answered by a `session.compact` hook with a shorter list). Afterwards,
`$.session.messages()` returns the rows loaded at resume (the whole pre-compaction conversation)
followed by the compacted rows. `$.session.messages({ as: 'api' })` and the next request are
correct. Measured: rows 23 before; after compacting to 11, rows 44 against 16 API messages. Not seen
in interactive sessions, nor for a headless compaction without a prior resume.

Expected: the rows view is the compacted conversation, as the request sends it.
