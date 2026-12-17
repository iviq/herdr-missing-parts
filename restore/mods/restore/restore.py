#!/usr/bin/env python3
"""Save a herdr core's agents and bring them back after a reboot, each in its own folder and Claude session.

  restore.py snapshot --core C [--window DIR]          save the core's agents, print a status line (JSON)
  restore.py plan     --core C                         what apply would do
  restore.py apply    --core C [--window DIR] [--force] [--ask PATH]

Terminals live in herdr-core and survive a closed window, not a reboot. `claude --resume <uuid>` finds a
session from any folder but keeps working in the folder it was started from: an agent resumed from the
repository root instead of its worktree edits the wrong branch, silently. So every agent is restored in a
tab whose folder is its own working folder. Snapshots: ${XDG_STATE_HOME:-~/.local/state}/herdr-missing-parts/<core>/.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shlex
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

KEEP = 96  # history copies: eight hours at one snapshot per five minutes
CLAUDE = Path.home() / ".claude"
UUID_RE = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
AGENT_KINDS = {"claude-code": "claude", "codex": "codex"}
# Flags a restored Claude keeps from the argv it ran with; session flags (--resume, --name, --worktree) never carry.
CARRY = {"--permission-mode": 1, "--model": 1, "--effort": 1, "--agent": 1, "--add-dir": 1,
         "--dangerously-skip-permissions": 0, "--allow-dangerously-skip-permissions": 0}


def state_dir(core: str) -> Path:
    base = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(base) / "herdr-missing-parts" / core


def window_home(core: str) -> str:
    """herdr-app's own folder naming: default is ~/.config/herdr-app, any other core ~/.config/herdr-app-<core>."""
    return str(Path.home() / ".config" / ("herdr-app" if core == "default" else f"herdr-app-{core}"))


def machine_config() -> dict:
    path = os.environ.get("HERDR_MISSING_PARTS_CONFIG") or os.path.join(
        os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config"), "herdr-missing-parts", "config.json")
    try:
        cfg = json.loads(Path(path).read_text())
        return cfg if isinstance(cfg, dict) else {}
    except (OSError, ValueError):
        return {}


class Core:
    def __init__(self, core: str, window: str | None):
        self.core, self.window = core, window or window_home(core)

    def env(self, app: bool = False) -> dict:
        env = dict(os.environ)
        # a terminal's own socket would send hc to the caller's core, not the one named
        for key in ("HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HERDR_APP_HOME"):
            env.pop(key, None)
        env["HC_SESSION"] = self.core
        if app:
            env["HERDR_APP_HOME"] = self.window
        return env

    def run(self, cmd: list[str], app: bool = False) -> str:
        r = subprocess.run(cmd, capture_output=True, text=True, env=self.env(app), timeout=60)
        if r.returncode != 0:
            raise RuntimeError(f"{' '.join(cmd[:3])} -> {(r.stderr or r.stdout).strip()[:300]}")
        return r.stdout

    def hc(self, *args: str) -> dict:
        return json.loads(self.run(["hc", *args]))

    def app(self, *args: str) -> dict:
        return json.loads(self.run(["herdr-app", *args], app=True))

    def do(self, command: str, **kw) -> dict:
        cmd = ["do", command]
        for key, val in kw.items():
            cmd += [f"--{key}", val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)]
        return self.app(*cmd)


# --- snapshot

def transcript_for(sid: str | None) -> str | None:
    hits = glob.glob(str(CLAUDE / "projects" / "*" / f"{sid}.jsonl")) if sid else []
    return hits[0] if hits else None


def transcript_title(path: Path) -> str | None:
    """The session's latest name, from the tail: transcripts reach tens of MB."""
    with path.open("rb") as f:
        f.seek(0, 2)
        f.seek(max(0, f.tell() - 400_000))
        tail = f.read().decode("utf-8", "ignore")
    names = re.findall(r'"(?:customTitle|agentName)":"([^"]*)"', tail)
    return names[-1] if names else None


def newer_same_name(sid: str, name: str | None) -> str | None:
    """Claude's pid file keeps the first sessionId when the process moves on to a new transcript (after /clear):
    take the newest transcript with the same session name in the same project, unless a live process holds it."""
    current = transcript_for(sid)
    if not name or not current:
        return None
    claimed = set()
    for f in (CLAUDE / "sessions").glob("*.json"):
        try:
            claimed.add(json.loads(f.read_text()).get("sessionId"))
        except (OSError, ValueError):
            pass
    current = Path(current)
    best, best_mtime = None, current.stat().st_mtime
    for f in current.parent.glob("*.jsonl"):
        if f != current and f.stem not in claimed and f.stat().st_mtime > best_mtime and transcript_title(f) == name:
            best, best_mtime = f.stem, f.stat().st_mtime
    return best


def session_id(info: dict) -> str | None:
    """Claude's own ~/.claude/sessions/<pid>.json first, then a claude_session label, then the argv."""
    pid = (info.get("foreground") or {}).get("pid")
    if pid:
        try:
            meta = json.loads((CLAUDE / "sessions" / f"{pid}.json").read_text())
            sid = meta.get("sessionId")
            if sid and UUID_RE.match(sid):
                return newer_same_name(sid, meta.get("name")) or sid
        except (OSError, ValueError):
            pass
    label = (info.get("labels") or {}).get("claude_session")
    if label and UUID_RE.match(label):
        return label
    argv = (info.get("foreground") or {}).get("argv") or []
    for i, arg in enumerate(argv):
        for flag in ("--resume", "-r", "--session-id"):
            if arg == flag and i + 1 < len(argv) and UUID_RE.match(argv[i + 1]):
                return argv[i + 1]
            if arg.startswith(flag + "=") and UUID_RE.match(arg.split("=", 1)[1]):
                return arg.split("=", 1)[1]
    return None


def carried_flags(argv: list[str]) -> list[str]:
    out, i = [], 0
    while i < len(argv):
        flag, _, inline = argv[i].partition("=")
        if flag in CARRY:
            if CARRY[flag] == 0:
                out.append(flag)
            elif inline:
                out.append(argv[i])
            elif i + 1 < len(argv):
                out += [flag, argv[i + 1]]
                i += 1
        i += 1
    return out


def git_branch(path: str) -> str | None:
    r = subprocess.run(["git", "-C", path, "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def collect(c: Core) -> dict:
    try:
        layout = c.app("ls")
    except (RuntimeError, ValueError):
        layout = {}  # window closed: names come from the core's `where`
    spaces = {s["id"]: s.get("name") for s in layout.get("spaces", [])}
    tabs = {t["id"]: t.get("name") for s in layout.get("spaces", []) for t in s.get("tabs", [])}
    agents = []
    for t in c.hc("ls", "--json").get("terminals", []):
        if t.get("agent") not in AGENT_KINDS:
            continue
        info = c.hc("get", t["address"], "--json")
        labels = info.get("labels") or {}
        where = (t.get("where") or labels.get("where") or "").split(" / ", 1)
        fg = info.get("foreground") or {}
        work = fg.get("cwd") or info.get("cwd")
        sid = session_id(info)
        space, tab = labels.get("herdr.space"), labels.get("herdr.tab")
        agents.append({
            "terminal": info["address"],
            "kind": AGENT_KINDS[t["agent"]],
            "status": t.get("status"),
            "space_id": space,
            "space": spaces.get(space) or (where[0] or None),
            "tab": tabs.get(tab) or (where[1] if len(where) > 1 else None),
            "title": info.get("title"),
            "folder": work,
            "start_folder": info.get("cwd"),
            "branch": git_branch(work) if work else None,
            "session_id": sid,
            "transcript": transcript_for(sid),
            "flags": carried_flags(fg.get("argv") or []),
        })
    return {"captured_at": datetime.now().astimezone().isoformat(timespec="seconds"), "core": c.core, "agents": agents}


def markdown(snap: dict) -> str:
    """The same snapshot for a person: what to run by hand if Herdr itself will not start."""
    lines = [f"# Herdr agents of core `{snap['core']}`", "", f"Saved {snap['captured_at']}, {len(snap['agents'])} agents.", ""]
    for a in snap["agents"]:
        resume = f" --resume {a['session_id']}" if a["session_id"] else ""
        lines += [f"## {a['space']} / {a['tab'] or a['title']}", "", f"- folder `{a['folder']}`, branch `{a['branch']}`",
                  "", "```sh", f"cd {shlex.quote(a['folder'] or '.')}",
                  " ".join([a["kind"], *map(shlex.quote, a["flags"])]) + resume, "```", ""]
    return "\n".join(lines)


def write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


def cmd_snapshot(c: Core, args) -> int:
    out = state_dir(c.core)
    out.mkdir(parents=True, exist_ok=True)
    status_path = out / "status.json"
    try:
        prev = json.loads(status_path.read_text())
    except (OSError, ValueError):
        prev = {}
    status = {"at": int(time.time()), "saved_at": prev.get("saved_at"), "saved_agents": prev.get("saved_agents", 0)}
    try:
        snap = collect(c)
    except (RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
        status.update(result="down", error=str(exc))
    else:
        if not snap["agents"]:
            # right after a reboot the core is empty: keep the snapshot to restore from
            status.update(result="empty", agents=0)
        else:
            text = json.dumps(snap, ensure_ascii=False, indent=2) + "\n"
            write_atomic(out / "latest.json", text)
            (out / "history").mkdir(exist_ok=True)
            (out / "history" / f"{datetime.now():%Y%m%d-%H%M%S}.json").write_text(text)
            for old in sorted((out / "history").glob("2*.json"))[:-KEEP]:
                old.unlink()
            write_atomic(out / "latest.md", markdown(snap))
            n = len(snap["agents"])
            status.update(result="written", agents=n, saved_at=status["at"], saved_agents=n)
    write_atomic(status_path, json.dumps(status, ensure_ascii=False) + "\n")
    print(json.dumps(status, ensure_ascii=False))
    return 0 if status["result"] != "down" else 1


# --- restore

def tab_name(a: dict) -> str:
    name = (a.get("tab") or "").strip()
    return name if name and not name.isdigit() else (a.get("title") or a.get("terminal") or "agent")[:40]


def is_lead(name: str, cfg: dict) -> bool:
    root, prefix = cfg.get("root_session"), cfg.get("lead_prefix")
    return bool((root and name == root) or (prefix and name.startswith(prefix)))


def plan(snap: dict, cfg: dict) -> list[dict]:
    """One step per space, in snapshot order; a lead (root_session, lead_prefix) is its space's first tab."""
    spaces: dict[str, list[dict]] = {}
    for a in snap["agents"]:
        spaces.setdefault(a.get("space_id") or a.get("space") or "?", []).append(a)
    steps = []
    for agents in spaces.values():
        agents.sort(key=lambda a: 0 if is_lead(tab_name(a), cfg) else 1)
        steps.append({"space": agents[0].get("space") or "restored", "agents": [{
            "tab": tab_name(a),
            "folder": a.get("folder"),
            "session_id": a.get("session_id"),
            "argv": [a["kind"], *a.get("flags", [])]
                    + (["--resume", a["session_id"]] if a["kind"] == "claude" and a.get("session_id") and a.get("transcript") else []),
            "problem": ("no folder " + str(a.get("folder"))) if not a.get("folder") or not Path(a["folder"]).is_dir()
                       else None,
            "fresh": not (a["kind"] == "claude" and a.get("session_id") and a.get("transcript")),
        } for a in agents]})
    return steps


def load_snapshot(core: str) -> dict | None:
    try:
        return json.loads((state_dir(core) / "latest.json").read_text())
    except (OSError, ValueError):
        return None


def cmd_plan(c: Core, args) -> int:
    snap = load_snapshot(c.core)
    if not snap:
        print(f"no snapshot in {state_dir(c.core)}")
        return 1
    print(f"snapshot of {snap['captured_at']}, {len(snap['agents'])} agents")
    for step in plan(snap, machine_config()):
        print(f"\nspace {step['space']!r}")
        for a in step["agents"]:
            note = f"  [{a['problem']}]" if a["problem"] else "  [new session: no transcript]" if a["fresh"] else ""
            print(f"  {a['tab']!r} in {a['folder']}: {shlex.join(a['argv'])}{note}")
    return 0


def live(c: Core) -> tuple[int, set[str]]:
    count, ids = 0, set()
    for t in c.hc("ls", "--json").get("terminals", []):
        if t.get("agent") in AGENT_KINDS:
            count += 1
            sid = session_id(c.hc("get", t["address"], "--json"))
            if sid:
                ids.add(sid)
    return count, ids


def idle_shells(c: Core) -> dict[tuple[str, str], str]:
    """(space, tab) -> terminal: tabs a core brought back after a reboot as a bare shell with no agent."""
    out = {}
    for t in c.hc("ls", "--json").get("terminals", []):
        where = (t.get("where") or "").split(" / ", 1)
        if t.get("agent") not in AGENT_KINDS and len(where) == 2:
            out.setdefault((where[0], where[1]), t["address"])
    return out


def label(c: Core, terminal: str | None, a: dict) -> None:
    """bin/ask finds an agent's owner by these labels; a new terminal has none."""
    if terminal and a["session_id"]:
        subprocess.run(["hc", "label", terminal, f"claude_session={a['session_id']}", f"session={a['tab']}"],
                       capture_output=True, text=True, env=c.env())


def space_of(c: Core, terminal: str) -> str | None:
    for s in c.app("ls").get("spaces", []):
        for t in s.get("tabs", []):
            if any(x.get("terminal") == terminal for x in t.get("terminals", [])):
                return s["id"]
    return None


def cmd_apply(c: Core, args) -> int:
    snap = load_snapshot(c.core)
    result = {"restored": 0, "failed": 0, "skipped": 0, "error": None}

    def done(code: int) -> int:
        print(json.dumps(result))
        return code

    if not snap:
        result["error"] = f"no snapshot in {state_dir(c.core)}"
        return done(1)
    try:
        c.hc("server", "status", "--json")
        c.app("ls")
        count, live_ids = live(c)
    except (RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
        result["error"] = f"core or window not answering: {exc}"
        return done(1)
    if count and not args.force:
        result["error"] = f"{count} agents already running, so nothing was restored (no doubles); restore.py apply --force adds the rest"
        return done(1)
    shells = idle_shells(c)
    for step in plan(snap, machine_config()):
        todo = []
        for a in step["agents"]:
            if a["session_id"] and a["session_id"] in live_ids:
                result["skipped"] += 1
                print(f"skip {a['tab']!r}: session already running")
            elif a["problem"]:
                result["failed"] += 1
                print(f"skip {a['tab']!r}: {a['problem']}")
            elif (shell := shells.pop((step["space"], a["tab"]), None)):
                cmd = f"cd {shlex.quote(a['folder'])} && {shlex.join(a['argv'])}"
                r = subprocess.run(["hc", "send", shell, cmd], capture_output=True, text=True, env=c.env())
                if r.returncode == 0:
                    label(c, shell, a)
                    result["restored"] += 1
                    print(f"{a['tab']!r} -> {shell} (the tab the core brought back)")
                else:
                    todo.append(a)
            else:
                todo.append(a)
        if not todo:
            continue
        first = todo[0]
        try:
            res = c.do("space.new", name=step["space"], folder=first["folder"], tab=first["tab"], argv=first["argv"], focus=False)
        except (RuntimeError, ValueError) as exc:
            result["failed"] += len(todo)
            print(f"space {step['space']!r} failed: {exc}")
            continue
        label(c, res.get("terminal"), first)
        result["restored"] += 1
        print(f"{first['tab']!r} -> {res.get('terminal')} in new space {step['space']!r}")
        space = res.get("space") or (space_of(c, res["terminal"]) if res.get("terminal") else None)
        if not space:
            result["failed"] += len(todo) - 1
            print("new space id unknown: its other tabs not created")
            continue
        for a in todo[1:]:
            try:
                res = c.do("tab.new", space=space, name=a["tab"], folder=a["folder"], argv=a["argv"], focus=False)
                label(c, res.get("terminal"), a)
                result["restored"] += 1
                print(f"{a['tab']!r} -> {res.get('terminal')}")
            except (RuntimeError, ValueError) as exc:
                result["failed"] += 1
                print(f"{a['tab']!r} failed: {exc}")
    if args.ask and os.access(args.ask, os.X_OK) and (machine_config().get("root_session") or machine_config().get("lead_prefix")):
        # `parent` labels die with the terminals; the Asks panel's tree hangs on them
        subprocess.run([args.ask, "--core", c.core, "label-parents", "--apply"], capture_output=True, text=True, env=c.env())
    return done(1 if result["failed"] else 0)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["snapshot", "plan", "apply"])
    ap.add_argument("--core", required=True)
    ap.add_argument("--window", help="the core's herdr-app folder (default: ~/.config/herdr-app[-<core>])")
    ap.add_argument("--force", action="store_true", help="apply even with agents running (live sessions are skipped)")
    ap.add_argument("--ask", help="bin/ask, to rebuild `parent` labels after a restore")
    args = ap.parse_args()
    c = Core(args.core, args.window)
    return {"snapshot": cmd_snapshot, "plan": cmd_plan, "apply": cmd_apply}[args.command](c, args)


if __name__ == "__main__":
    sys.exit(main())
