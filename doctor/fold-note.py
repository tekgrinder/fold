#!/usr/bin/env python3
"""fold-note — write a Doctor's signed note for a session folded by the fold mod.

A session whose agent can't write its own memories (it's at the hard limit, or stuck, or not
able to) can be helped by someone else: a person, or another session acting as its Doctor.
The Doctor reads the patient's turns and writes a note for a span. The note is signed, labelled
as not the patient's own memory, folds like a memory when the patient is over budget (or on
/compact), and the patient can replace it with its own memory at any time.

  fold-note.py show   SESSION                        status, memories, pins, turn previews
  fold-note.py read   SESSION FROM [TO]              the turns' text (what you write the note from)
  fold-note.py note   SESSION FROM TO --by NAME (--text "..." | --text-file F)
  fold-note.py notice SESSION --by NAME --text "..."  a message the patient sees once, hidden

SESSION is the session id, or a unique prefix of it. Notes never overwrite the patient's own
memory, never cover the current turn or ⟨#0⟩ (that one is the agent's alone), and never cover pinned or folded turns.
Python 3, standard library only. State: ~/.local/state/claude-code-fold/<session>/
"""
import argparse, glob, json, os, secrets, sys, time
from datetime import datetime, timezone

STATE = os.path.expanduser("~/.local/state/claude-code-fold")


def die(msg):
    print(f"fold-note: {msg}", file=sys.stderr)
    sys.exit(1)


def span(a, b):
    return f"⟨#{a}⟩" if a == b else f"⟨#{a}⟩–⟨#{b}⟩"


def resolve(sid):
    hits = [os.path.basename(p) for p in glob.glob(f"{STATE}/{sid}*") if os.path.isdir(p) and not p.endswith("/optout")]
    if len(hits) != 1:
        die(f"no session matches {sid!r}" if not hits else f"{sid!r} matches {len(hits)} sessions; give more of the id")
    return hits[0]


def turnmap(sid):
    try:
        with open(f"{STATE}/{sid}/turnmap.json") as f:
            return json.load(f)
    except (OSError, ValueError):
        die("no turn map yet (the mod writes it at session start and after each turn)")


def events(sid):
    """The patient's events since the last epoch (a Claude Code summary starts numbering over)."""
    out = []
    for p in sorted(glob.glob(f"{STATE}/{sid}/agent.d/*.json")):
        try:
            with open(p) as f:
                e = json.load(f)
        except (OSError, ValueError):
            die(f"unreadable event file {os.path.basename(p)}: the mod has stopped folding until someone looks")
        if e.get("type") == "epoch":
            out = []
        else:
            out.append(e)
    return out


def state(sid):
    mems, pins = {}, set()
    for e in events(sid):
        t = e.get("type")
        if t == "remember":
            mems[(e["from"], e["to"])] = ("own", e)
        elif t == "doctor_note" and mems.get((e["from"], e["to"]), ("",))[0] != "own":
            mems[(e["from"], e["to"])] = ("note", e)
        elif t == "pin":
            pins.update(e.get("turns", []))
        elif t == "unpin":
            pins.difference_update(e.get("turns", []))
    return mems, pins


def add_event(sid, ev):
    ev["ts"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    d = f"{STATE}/{sid}/agent.d"
    os.makedirs(d, exist_ok=True)
    # one file per event, named so it sorts by time with the mod's own; never rewrites anything
    with open(f"{d}/{int(time.time() * 1000):014d}-doctor-{secrets.token_hex(3)}.json", "x") as f:
        f.write(json.dumps(ev))


def cmd_show(a):
    sid = resolve(a.session)
    t = turnmap(sid)
    mems, pins = state(sid)
    k = lambda n: f"{round((n or 0) / 1000)}k"
    print(f"session {sid}: {t.get('status')} · ~{k(t.get('tokens'))} · budget {k(t.get('budget'))} · ceiling {k(t.get('ceiling'))}"
          + (f" · Doctor requested {t['doctorRequested']}" if t.get("doctorRequested") else ""))
    folded = [tuple(f) for f in t.get("folded", [])]
    for n, prev in enumerate(t.get("previews", [])):
        f = next(((x, y) for x, y in folded if x <= n <= y), None)
        if f:
            if f[0] == n:
                print(f"  F {span(*f)} folded")
            continue
        m = next((kind for (x, y), (kind, _) in mems.items() if x <= n <= y), None)
        mark = "p" if n in pins else {"own": "m", "note": "d"}.get(m, " ")
        print(f"  {mark} ⟨#{n}⟩ {prev}")
    print("  (F folded · m the patient's memory · d a Doctor's note · p pinned)")


def cmd_read(a):
    sid = resolve(a.session)
    t = turnmap(sid)
    keys = t.get("turnKeys", [])
    out = []
    for n in range(a.from_turn, (a.to_turn if a.to_turn is not None else a.from_turn) + 1):
        key = keys[n] if n < len(keys) else None
        if not key:
            out.append(f"=== ⟨#{n}⟩: folded or unknown"); continue
        tag = open(f"{STATE}/{sid}/tag").read().strip() if os.path.exists(f"{STATE}/{sid}/tag") else ""
        cands = [f"{STATE}/{sid}/turns/{tag}/{n}-{key}.json", f"{STATE}/{sid}/turns/{tag}/{n}-{key}.open.json",
                 f"{STATE}/{sid}/turns/{n}-{key}.json", f"{STATE}/{sid}/turns/{n}-{key}.open.json"]  # (older layout)
        path = next((p for p in cands if os.path.exists(p)), None)
        if not path:
            out.append(f"=== ⟨#{n}⟩: text not saved yet (the mod saves it when the turn ends)"); continue
        with open(path) as f:
            d = json.load(f)
        if "messages" not in d:
            out.append(f"=== ⟨#{n}⟩ (opening only)\n{d.get('opening', '')}"); continue
        out.append(f"=== ⟨#{n}⟩")
        for m in d["messages"]:
            if (m.get("text") or "").strip():
                out.append(f"[{m['role']}] {m['text']}")
            for u in m.get("toolUses") or []:
                out.append(f"[tool call {u.get('tool')}] {str(u.get('input'))[:400]}")
            for r in m.get("toolResults") or []:
                out.append(f"[tool result] {str(r.get('text', ''))[:800]}")
    text = "\n\n".join(out)
    print(text[:a.max_chars] + ("\n… (truncated)" if len(text) > a.max_chars else ""))


def cmd_note(a):
    check_by(a.by)
    sid = resolve(a.session)
    text = (open(a.text_file).read() if a.text_file else a.text or "").strip()
    if len(text) < 20:
        die("the note is very short; write what the patient would need to carry on")
    t = turnmap(sid)
    keys = t.get("turnKeys", [])
    cur = t.get("turns", 1) - 1
    if a.from_turn < 1 or a.to_turn < a.from_turn:
        die("span must satisfy 1 <= FROM <= TO (a Doctor never folds ⟨#0⟩; only the agent can)")
    if a.to_turn >= cur:
        die(f"{span(a.from_turn, a.to_turn)} reaches the current turn ⟨#{cur}⟩; only past turns")
    if any(not (keys[n] if n < len(keys) else None) for n in range(a.from_turn, a.to_turn + 1)):
        die(f"{span(a.from_turn, a.to_turn)} includes a turn that is folded or unknown")
    mems, pins = state(sid)
    for (x, y), (kind, _) in mems.items():
        if a.to_turn < x or a.from_turn > y:
            continue
        if kind == "own":
            die(f"{span(x, y)} has the patient's own memory; a Doctor never overwrites it")
        if (x, y) != (a.from_turn, a.to_turn):
            die(f"overlaps the Doctor's note {span(x, y)}; use exactly that span to replace it")
    pinned = [n for n in range(a.from_turn, a.to_turn + 1) if n in pins]
    if pinned:
        die(f"⟨#{pinned[0]}⟩ is pinned by the patient; a note there would never fold")
    add_event(sid, {"type": "doctor_note", "from": a.from_turn, "to": a.to_turn, "text": text, "doctor": a.by,
                    "fromKey": keys[a.from_turn], "toKey": keys[a.to_turn]})
    print(f"Note on {span(a.from_turn, a.to_turn)} recorded, signed {a.by}. It folds when the patient is over budget "
          "(or at the next /compact); the patient can replace it with remember() on exactly this span.")


RESERVED = {"fold", "fold-native", "fold-trigger", "claude", "claude code", "system", "user", "assistant"}


def check_by(by):
    if not by.strip() or by.strip().lower() in RESERVED:
        sys.exit(f"--by {by!r}: sign with your own name or session, not one the patient would read as the mod, the system, or itself")


def cmd_notice(a):
    check_by(a.by)
    sid = resolve(a.session)
    turnmap(sid)
    add_event(sid, {"type": "doctor_notice", "id": secrets.token_hex(8), "text": f"{a.text.strip()} (— {a.by})", "by": a.by})
    print("Notice queued: the patient sees it once, attached to its next request.")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("show"); p.add_argument("session"); p.set_defaults(fn=cmd_show)
    p = sub.add_parser("read"); p.add_argument("session"); p.add_argument("from_turn", type=int)
    p.add_argument("to_turn", type=int, nargs="?"); p.add_argument("--max-chars", type=int, default=60_000); p.set_defaults(fn=cmd_read)
    p = sub.add_parser("note"); p.add_argument("session"); p.add_argument("from_turn", type=int); p.add_argument("to_turn", type=int)
    p.add_argument("--by", required=True, help="who signs it (a name, or which session)")
    g = p.add_mutually_exclusive_group(required=True); g.add_argument("--text"); g.add_argument("--text-file")
    p.set_defaults(fn=cmd_note)
    p = sub.add_parser("notice"); p.add_argument("session"); p.add_argument("--by", required=True); p.add_argument("--text", required=True)
    p.set_defaults(fn=cmd_notice)
    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
