#!/usr/bin/env python3
"""relink.py — repair the links Claude Code writes after a fold, in a COPY of a transcript.

When a plugin answers a compaction (as fold does), Claude Code writes the kept messages again
after the compact boundary, as copies with new ids. But a copied tool result keeps pointing
at the ORIGINAL tool call, before the boundary, not at its copy. Claude Code's current loader
drops everything before the last boundary, so a resume follows that link into nothing and
keeps only the messages after the last kept tool result: the folded history (markers,
memories, pins, the first turn) disappears from view. Nothing is lost on disk.

Each such link is pointed at the copy of its parent (the same message, after the same
boundary). Nothing else changes.

  relink.py TRANSCRIPT.jsonl --check            only report what would be relinked
  relink.py --patch --session ID                patch in place, safe while the session runs: only
                                                the parentUuid bytes are overwritten (same length),
                                                each checked first; a log of every change goes to
                                                ~/.local/state/claude-code-fold/ID/relink.log
  relink.py TRANSCRIPT.jsonl --in-place         repair the file itself, after a backup beside it
                                                (<file>.relink-backup-<time>); refuses while the
                                                session is running. Run before resuming.
  relink.py TRANSCRIPT.jsonl [--state]          write a repaired copy under a new session id and
                                                print the id (--state: copy the fold state too)
"""
import argparse, glob, json, os, shutil, sys, time, uuid


def key(e):
    """What makes a copy recognisably the same entry. Claude Code's copies keep the original's
    timestamp and message id, so those join type, subtype, role and content: two different
    stop-hook or duration rows, or two identical replies at different times, never match."""
    m = e.get("message") or {}
    return json.dumps([e.get("type"), e.get("subtype"), bool(e.get("isSidechain")), e.get("timestamp"), m.get("id"), m.get("role"), m.get("content")], sort_keys=True)


def plan(rows):
    bounds = [i for i, r in enumerate(rows) if r.get("type") == "system" and r.get("subtype") == "compact_boundary"]
    pos = {}
    for i, r in enumerate(rows):
        if r.get("uuid"):
            pos[r["uuid"]] = i
    fixes = {}  # line -> new parent uuid
    unfixable = []
    for bi, b in enumerate(bounds):
        end = bounds[bi + 1] if bi + 1 < len(bounds) else len(rows)
        copies = {}  # content key -> uuid of the latest copy so far, inside this block
        prev = None  # the latest entry so far in this block
        for i in range(b + 1, end):
            r = rows[i]
            p = r.get("parentUuid")
            if p and p not in pos:
                # a parent the file doesn't hold at all: the chain breaks here on resume.
                # A bookkeeping row is glued through the entry before; anything else is reported.
                if r.get("type") == "system" and prev:
                    fixes[i] = prev
                else:
                    unfixable.append(i)
            elif p and pos[p] < b:  # links back across the boundary
                twin = copies.get(key(rows[pos[p]]))
                if not twin and rows[pos[p]].get("type") == "system" and prev:
                    # a bookkeeping row (stop-hook summary, turn duration) Claude Code didn't copy:
                    # keep the chain whole through the entry just before, in this block
                    twin = prev
                if twin:
                    fixes[i] = twin
                else:
                    unfixable.append(i)
            if r.get("uuid") and r.get("type") in ("user", "assistant", "attachment", "system"):
                copies[key(r)] = r["uuid"]
            if r.get("uuid"):
                prev = r["uuid"]
    return bounds, fixes, unfixable


def running(sid):
    """Claude Code registers each live session in ~/.claude/sessions/<pid>.json."""
    for p in glob.glob(os.path.expanduser("~/.claude/sessions/*.json")):
        try:
            with open(p) as f:
                r = json.load(f)
        except (OSError, ValueError):
            continue
        if r.get("sessionId") == sid and os.path.exists(f"/proc/{r.get('pid')}"):
            return r.get("pid")
    return None


def find_transcript(sid):
    root = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    hits = glob.glob(os.path.join(root, "projects", "*", f"{sid}.jsonl"))
    return hits[0] if len(hits) == 1 else None


def patch(src, sid):
    """Same-length overwrite of parentUuid values, verified byte for byte; never changes the
    file's length or identity, so it is safe while Claude Code is appending to it."""
    with open(src, "rb") as f:
        data = f.read()
    rows, offs, pos = [], [], 0
    for line in data.split(b"\n"):
        offs.append(pos); pos += len(line) + 1
        try:
            rows.append(json.loads(line) if line.strip() else {})
        except ValueError:
            rows.append({})            # a line still being written: left alone
    _, fixes, _ = plan(rows)
    done, skipped, log = 0, 0, []
    with open(src, "r+b") as f:
        for i, new in sorted(fixes.items()):
            old = rows[i].get("parentUuid") or ""
            line = data[offs[i]:offs[i] + (offs[i + 1] - offs[i] - 1 if i + 1 < len(offs) else len(data) - offs[i])]
            needle = b'"parentUuid":"' + old.encode() + b'"'
            if len(old) != len(new) or line.count(needle) != 1:
                skipped += 1; continue
            at = offs[i] + line.index(needle) + len(b'"parentUuid":"')
            f.seek(at)
            if f.read(len(old)) != old.encode():
                skipped += 1; continue  # the file changed under us: leave this one
            f.seek(at); f.write(new.encode()); done += 1
            log.append({"line": i, "offset": at, "old": old, "new": new})
    if log:
        st = os.path.expanduser(f"~/.local/state/claude-code-fold/{sid}")
        if os.path.isdir(st):
            with open(f"{st}/relink.log", "a") as f:
                f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "file": src, "changes": log}) + "\n")
    return done, skipped


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("transcript", nargs="?")
    ap.add_argument("--patch", action="store_true")
    ap.add_argument("--session")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--in-place", action="store_true")
    ap.add_argument("--quiet", action="store_true", help="say nothing unless something was repaired or refused")
    ap.add_argument("--control", action="store_true", help=argparse.SUPPRESS)  # same copy, no repair (for testing)
    ap.add_argument("--state", action="store_true", help="also copy ~/.local/state/claude-code-fold/<id> to the new id")
    a = ap.parse_args()
    if a.patch:
        src = a.transcript or (a.session and find_transcript(a.session))
        if not src or not os.path.exists(src):
            print("relink: no transcript found", file=sys.stderr); sys.exit(1)
        sid = a.session or os.path.basename(src)[:-len(".jsonl")]
        done, skipped = patch(os.path.abspath(src), sid)
        if done or skipped or not a.quiet:
            print(f"relink: patched {done} links in place" + (f", skipped {skipped} that didn't match" if skipped else ""))
        return
    src = os.path.abspath(a.transcript)
    rows = [json.loads(l) for l in open(src)]
    old = os.path.basename(src)[:-len(".jsonl")]
    bounds, fixes, unfixable = plan(rows)
    if not (a.quiet and not fixes):
        print(f"{len(bounds)} boundaries; {len(fixes)} links to repair; {len(unfixable)} crossing links with no copy to point at"
              + (f" (lines {unfixable[:8]})" if unfixable else ""))
    if a.control:
        fixes = {}
    elif a.check or not fixes:
        return
    if a.in_place:
        pid = running(old)
        if pid:
            print(f"relink: session {old} is running (pid {pid}); not touching its transcript", file=sys.stderr)
            sys.exit(2)
        backup = f"{src}.relink-backup-{time.strftime('%Y%m%dT%H%M%S')}"
        shutil.copy2(src, backup)
        tmp = os.path.join(os.path.dirname(src), f".{old}.relink-tmp")
        with open(tmp, "w") as f:
            for i, r in enumerate(rows):
                f.write(json.dumps(dict(r, parentUuid=fixes[i]) if i in fixes else r, ensure_ascii=False, separators=(",", ":")) + "\n")
        after = [json.loads(l) for l in open(tmp)]
        if len(after) != len(rows) or plan(after)[1]:
            os.remove(tmp)
            print("relink: the repaired file didn't check out; nothing changed", file=sys.stderr)
            sys.exit(1)
        if os.path.getmtime(src) > os.path.getmtime(backup) + 0.5 or running(old):
            os.remove(tmp)
            print("relink: the transcript changed while repairing; nothing changed", file=sys.stderr)
            sys.exit(1)
        os.replace(tmp, src)
        print(f"relink: repaired {len(fixes)} links after folds in {os.path.basename(src)} (backup: {os.path.basename(backup)})")
        return
    new = str(uuid.uuid4())
    out = os.path.join(os.path.dirname(src), new + ".jsonl")

    def rewrite(o):
        if isinstance(o, dict):
            return {k: (new if k in ("sessionId", "session_id") and v == old else rewrite(v)) for k, v in o.items()}
        if isinstance(o, list):
            return [rewrite(x) for x in o]
        return o

    with open(out, "x") as f:
        for i, r in enumerate(rows):
            if i in fixes:
                r = dict(r, parentUuid=fixes[i])
            f.write(json.dumps(rewrite(r), ensure_ascii=False, separators=(",", ":")) + "\n")
    if a.state:
        st = os.path.expanduser("~/.local/state/claude-code-fold")
        if os.path.isdir(f"{st}/{old}"):
            shutil.copytree(f"{st}/{old}", f"{st}/{new}", symlinks=True)
    print(new)


if __name__ == "__main__":
    main()
