// norm.ts — pure text helpers: what counts as a turn's own words, and the fold marker.

export const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g
/** A fold marker written by this mod: first line of a marker turn, with the session's tag. */
export const MARKER = /^\[⟨#(\d+)⟩(?:–⟨#(\d+)⟩)? folded:[^\]]*\] [^\n]*⟦fold:([a-z0-9]+)⟧/
export const own = (t: string) => (t ?? '').replace(REMINDER, '').trim()
// Local slash commands (/exit, /model, ...) and their output are logged as user entries but
// aren't turns anyone said anything in (patient feedback 2026-10-05): they never start a turn.
export const LOCAL_CMD = /<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/\1>/g
// Task notifications (a background agent or command finished) are system events, not anyone's
// turn: they never start one either (the conversation view shows them raw).
export const TASK_NOTE = /<task-notification>[\s\S]*?<\/task-notification>/g
export const said = (t: string) => own(t).replace(LOCAL_CMD, '').replace(TASK_NOTE, '').trim()
