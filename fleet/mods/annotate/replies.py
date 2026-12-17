#!/usr/bin/env python3
"""Print a Claude Code agent's recent replies as JSON [{"ts", "text"}], oldest first.

Usage: replies.py <claude pid> [--last N]
Exits non-zero with a message on stderr when the session or its transcript can't be read.
One reply per turn: the text after the turn's last tool call.
"""
import argparse
import json
import os
import re
import sys


def transcript(pid):
    """Transcript files of the session, oldest first, following `continued-in` hand-offs."""
    s = json.load(open(os.path.expanduser(f"~/.claude/sessions/{pid}.json")))
    proj = re.sub(r"[^A-Za-z0-9]", "-", s["cwd"])
    base = os.path.expanduser(f"~/.claude/projects/{proj}/")
    paths, sid = [], s["sessionId"]
    while sid and len(paths) < 20:
        path = f"{base}{sid}.jsonl"
        if not os.path.exists(path):
            break
        paths.append(path)
        sid = None
        for line in open(path, encoding="utf-8", errors="replace"):
            if '"continued-in"' in line:
                try:
                    sid = json.loads(line).get("continuedInSessionId")
                except ValueError:
                    pass
    return paths


def replies(paths):
    out, texts, ts = [], [], None

    def close():
        if texts:
            out.append({"ts": ts, "text": "\n\n".join(texts)})

    for line in (l for p in paths for l in open(p, encoding="utf-8", errors="replace")):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("isSidechain") or d.get("type") not in ("user", "assistant"):
            continue
        c = d.get("message", {}).get("content")
        blocks = c if isinstance(c, list) else [{"type": "text", "text": c or ""}]
        if d["type"] == "user":
            if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in blocks):
                continue
            close()
            texts, ts = [], None
            continue
        for b in blocks:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_use":
                texts = []
            elif b.get("type") == "text" and b.get("text", "").strip():
                texts.append(b["text"].strip())
                ts = d.get("timestamp")
    close()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pid")
    ap.add_argument("--last", type=int, default=30)
    a = ap.parse_args()
    try:
        paths = transcript(a.pid)
    except (OSError, KeyError, ValueError) as e:
        sys.exit(f"no Claude session for pid {a.pid}: {e}")
    if not paths:
        sys.exit("the session has no transcript yet")
    json.dump(replies(paths)[-a.last:], sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
