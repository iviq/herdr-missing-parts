"""Shared core of bin/ask and bin/decide: per-core JSON records owned by herdr-core agent terminals.

Stdlib only, Python >= 3.9 (herdr-app mods may run the CLIs with the system /usr/bin/python3).
The owner guard stops honest mistakes only: an agent that clears HC_TERMINAL_* or files a record
with a made-up --parent gets past it.
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable



def config_path() -> Path:
    if os.environ.get("HERDR_MISSING_PARTS_CONFIG"):
        return Path(os.environ["HERDR_MISSING_PARTS_CONFIG"])
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(Path.home(), ".config")
    return Path(base) / "herdr-missing-parts" / "config.json"


def load_config() -> dict:
    try:
        c = json.loads(config_path().read_text())
    except (OSError, ValueError):
        return {}
    return c if isinstance(c, dict) else {}


CONFIG = load_config()
PERSON = CONFIG.get("person") or "the user"
# Optional hierarchy: the session that sees every ask, and the name prefix of feature coordinators.
ROOT_SESSION = CONFIG.get("root_session") or None
LEAD_PREFIX = CONFIG.get("lead_prefix") or None


def is_lead(session: str | None) -> bool:
    return bool(LEAD_PREFIX) and (session or "").startswith(LEAD_PREFIX)

MAX_ID = 999  # numbers go round 1..MAX_ID; the record holding the next number goes to the archive
CORE_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
LIST_DEADLINE_S = 2.0
# Env that can point hc at another core's endpoint; always replaced by a pinned socket.
HC_ENDPOINT_VARS = ("HC_SOCKET", "HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE",
                    "HC_SESSION", "XDG_RUNTIME_DIR")
OWNER_KEYS = ("session", "terminal", "claude_session", "space", "tab", "where")


class RecordError(Exception):
    pass


# ---------- core and paths ----------

def resolve_core(explicit: str | None) -> str:
    """Same order as hc: --core > HC_SESSION > HC_TERMINAL_SOCKET path > default."""
    core = explicit or os.environ.get("HC_SESSION")
    if not core:
        m = re.search(r"/herdr-core/([^/]+)/", os.environ.get("HC_TERMINAL_SOCKET", ""))
        core = m.group(1) if m else "default"
    if not CORE_RE.match(core) or core in (".", ".."):
        raise RecordError(f"bad core name: {core!r}")
    return core


def env_core() -> str | None:
    """Core of the terminal this process runs in: from its socket path only, never HC_SESSION."""
    if not os.environ.get("HC_TERMINAL_ID"):
        return None
    m = re.search(r"/herdr-core/([^/]+)/", os.environ.get("HC_TERMINAL_SOCKET", ""))
    return m.group(1) if m else None


def in_agent_terminal() -> bool:
    return bool(os.environ.get("HC_TERMINAL_ID") or os.environ.get("HC_TERMINAL_SOCKET"))


def data_root() -> Path:
    if os.environ.get("HERDR_ASKS_DIR"):
        return Path(os.environ["HERDR_ASKS_DIR"])
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(Path.home(), ".local", "share")
    return Path(base) / "herdr-asks"


def state_root() -> Path:
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(Path.home(), ".local", "state")
    return Path(base) / "herdr-core"


# ---------- hc access ----------

class Herdr:
    """Read-only view of one core's terminals, fetched at most once per invocation."""

    def __init__(self, core: str, deadline_s: float = LIST_DEADLINE_S):
        self.core = core
        self.deadline = time.monotonic() + deadline_s
        self._terms: list[dict] | None = None
        self._unknown: set[str] = set()   # listed, but labels not fetched in time
        self.complete = False              # `hc ls` answered in time
        self.reachable = False             # socket accepted a connection at scan time
        self.memo: dict = {}

    def socket_path(self) -> Path:
        return state_root() / self.core / f"{self.core}.sock"

    def available(self) -> bool:
        """The core's socket accepts a connection right now (probed on every call, not cached)."""
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(max(0.01, min(0.3, self.deadline - time.monotonic())))
        try:
            s.connect(str(self.socket_path()))
            return True
        except OSError:
            return False
        finally:
            s.close()

    def run(self, *args: str) -> subprocess.CompletedProcess | None:
        # hc starts a core it cannot reach, so probe right before every call.
        if self.deadline <= time.monotonic() or not self.available():
            return None
        left = self.deadline - time.monotonic()
        if left <= 0:
            return None
        env = {k: v for k, v in os.environ.items() if k not in HC_ENDPOINT_VARS}
        env["HC_SESSION"] = self.core
        env["HC_SOCKET"] = str(self.socket_path())
        cmd = os.environ.get("HERDR_ASKS_HC", "hc")
        try:
            return subprocess.run([cmd, *args, "--json"], env=env, capture_output=True,
                                  text=True, timeout=left)
        except (OSError, subprocess.TimeoutExpired):
            return None

    def _hc(self, *args: str) -> dict | None:
        p = self.run(*args)
        if not p or p.returncode != 0:
            return None
        try:
            out = json.loads(p.stdout)
        except ValueError:
            return None
        return out if isinstance(out, dict) else None

    def get(self, address: str) -> dict | None:
        got = self._hc("get", address)
        if not got or got.get("state", "live") != "live":
            return None
        labels = got.get("labels") if isinstance(got.get("labels"), dict) else {}
        where = labels.get("where")
        status = got.get("status") if isinstance(got.get("status"), dict) else {}
        fg = (got.get("foreground") or {}).get("argv") if isinstance(got.get("foreground"), dict) else None
        claude = status.get("app") == "claude-code" or bool(
            isinstance(fg, list) and fg and isinstance(fg[0], str) and os.path.basename(fg[0]) == "claude")
        return {"address": address, "labels": labels, "where": where, "claude": claude,
                "session": labels.get("session") or tab_name(where)}

    def terminals(self) -> list[dict]:
        """Live terminals with labels: [{address, agent, labels, where, session}]."""
        if self._terms is not None:
            return self._terms
        self._terms = []
        self.reachable = self.available()
        ls = self._hc("ls") if self.reachable else None
        if not ls or not isinstance(ls.get("terminals"), list):
            return self._terms
        self.complete = True
        rows = [r for r in ls["terminals"] if isinstance(r, dict) and r.get("address")]
        pool = ThreadPoolExecutor(max_workers=8)
        futs = {pool.submit(self.get, r["address"]): r for r in rows}
        wait(futs, timeout=max(0.0, self.deadline - time.monotonic()))
        for fut, row in futs.items():
            got = fut.result() if fut.done() else None
            if got is None:
                if not fut.done() or fut.exception() is None:
                    self._unknown.add(row["address"])
                continue
            if not got["where"]:
                got["where"] = row.get("where")
                got["session"] = got["session"] or tab_name(got["where"])
            got["agent"] = row.get("agent")
            got["claude"] = got["claude"] or row.get("agent") == "claude-code"
            self._terms.append(got)
        # Calls in flight end by the deadline (their timeout), so this cannot hang.
        pool.shutdown(wait=False)
        return self._terms

    def terminal(self, address: str) -> dict | None:
        return next((t for t in self.terminals() if t["address"] == address), None)

    def claudes(self) -> list[dict]:
        """Live Claude terminals only: after a reboot the core brings old tabs back as shells with their old labels."""
        return [t for t in self.terminals() if t["claude"]]

    def space_coordinator(self, space: str | None, exclude: str | None = None) -> str | None:
        """Session of the one live coordinator (LEAD_PREFIX) Claude in this space (not `exclude`); None if none or several."""
        if not space:
            return None
        pms = {t["session"] for t in self.claudes()
               if t["labels"].get("herdr.space") == space and is_lead(t["session"])
               and t["session"] != exclude}
        return pms.pop() if len(pms) == 1 else None

    def owner_terminals(self, owner: dict) -> list[dict]:
        """Live Claude terminals of a record's owner: by Claude session, by session name only without one."""
        cs, name = owner.get("claude_session"), owner.get("session")
        if cs:
            return [t for t in self.claudes() if t["labels"].get("claude_session") == cs]
        return [t for t in self.claudes() if name and t["session"] == name]

    def recheck(self, address: str) -> tuple[str, dict | None]:
        """Fresh read: ("live", terminal), ("gone", None) only when hc confirms it, else ("error", None)."""
        got = self.get(address)
        if got:
            return "live", got
        ls = self._hc("ls")
        if not ls or not isinstance(ls.get("terminals"), list):
            return "error", None
        listed = any(isinstance(r, dict) and r.get("address") == address for r in ls["terminals"])
        return ("error", None) if listed else ("gone", None)


def tab_name(where: str | None) -> str | None:
    """Session name fallback: by convention the tab label equals the session name."""
    if not where or " / " not in where:
        return None
    return where.rsplit(" / ", 1)[1].strip() or None


def self_terminal(core: str, hz: Herdr) -> dict | None:
    """This process's own terminal, only when it belongs to the target core."""
    tid = os.environ.get("HC_TERMINAL_ID")
    if not tid or env_core() != core:
        return None
    if "self" not in hz.memo:  # one read per invocation, even when several records are changed
        hz.memo["self"] = hz.get(tid)
    return hz.memo["self"]


def current_session(core: str, hz: Herdr) -> str | None:
    t = self_terminal(core, hz)
    return t["session"] if t else None


def owner_of_caller(core: str, hz: Herdr, as_session: str | None, parent: str | None,
                    noun: str) -> tuple[dict, str | None]:
    """(owner, parent) for a new record: from the caller's own terminal labels, or --as/--parent."""
    t = None if as_session else self_terminal(core, hz)
    if not as_session and not (t and t["session"]):
        here = env_core()
        why = (f"this terminal belongs to core {here}, not {core}" if here and here != core
               else "cannot tell which agent session this is")
        raise RecordError(f"{why}; pass --as SESSION to file {noun} with no owner terminal")
    labels = t["labels"] if t else {}
    owner = {
        "session": as_session or (t["session"] if t else None),
        "claude_session": labels.get("claude_session") if not as_session else None,
        "terminal": t["address"] if t and not as_session else None,
        "space": labels.get("herdr.space") if not as_session else None,
        "tab": labels.get("herdr.tab") if not as_session else None,
        "where": (labels.get("where") or t.get("where")) if t and not as_session else None,
    }
    if parent is None:
        parent = labels.get("parent") or (None if as_session else hz.space_coordinator(owner["space"], owner["session"]))
    return owner, parent


# ---------- storage ----------

class Kind:
    """One record type: id prefix, folder, counter location, validator and the CLI name for messages."""

    def __init__(self, prefix: str, noun: str, prog: str, subdir: str, seq_dir: str,
                 statuses: tuple[str, ...], check: Callable[[dict], str | None],
                 finished: Callable[[dict, datetime], bool] = lambda r, now: False):
        self.prefix, self.noun, self.prog = prefix, noun, prog
        self.subdir, self.seq_dir, self.statuses, self.check = subdir, seq_dir, statuses, check
        self.finished = finished  # may this record give its number to a new one
        self.id_re = re.compile(rf"^{prefix}?(\d+)$", re.I)

    def norm_id(self, rec_id: str) -> str:
        m = self.id_re.match(rec_id.strip())
        if not m:
            raise RecordError(f"bad {self.noun} id: {rec_id!r} (expected {self.prefix}<N>)")
        return f"{self.prefix}{int(m.group(1))}"

    def num(self, rec_id: str) -> int:
        m = self.id_re.match(rec_id)
        return int(m.group(1)) if m else 0

    def invalid(self, rec, stem: str) -> str | None:
        """Why a decoded record cannot be used, or None if it can."""
        if not isinstance(rec, dict):
            return "not a JSON object"
        if rec.get("id") != stem or not re.match(rf"^{self.prefix}\d+$", stem):
            return f"id {rec.get('id')!r} does not match file name"
        if rec.get("status") not in self.statuses:
            return f"bad status {rec.get('status')!r}"
        if not isinstance(rec.get("title"), str):
            return "title is not a string"
        if not isinstance(rec.get("owner") or {}, dict):
            return "owner is not an object"
        for k in OWNER_KEYS:
            v = (rec.get("owner") or {}).get(k)
            if v is not None and not isinstance(v, str):
                return f"owner.{k} is not a string"
        if rec.get("parent") is not None and not isinstance(rec["parent"], str):
            return "parent is not a string"
        return self.check(rec)


def bad_strings(rec: dict, keys: tuple[str, ...]) -> str | None:
    for k in keys:
        if rec.get(k) is not None and not isinstance(rec[k], str):
            return f"{k} is not a string"
    return None


def bad_timestamps(rec: dict, keys: tuple[str, ...]) -> str | None:
    for k in keys:
        v = rec.get(k)
        if v is None:
            continue
        try:
            t = parse_ts(v) if isinstance(v, str) and v.strip() else None
            ok = t is not None and t.tzinfo is not None
        except ValueError:
            ok = False
        if not ok:
            return f"{k} is not an ISO timestamp with a zone"
    return None


class Store:
    def __init__(self, core: str, kind: Kind):
        self.core, self.kind = core, kind
        self.dir = data_root() / core
        self.recs = self.dir / kind.subdir
        self.recs.mkdir(parents=True, exist_ok=True)
        self.archive = self.recs / "archive"
        self.seq_dir = self.dir / kind.seq_dir if kind.seq_dir else self.dir

    def lock(self):
        return _Flock(self.seq_dir / "seq.lock")

    def path(self, rec_id: str) -> Path:
        return self.recs / f"{self.kind.norm_id(rec_id)}.json"

    def create(self, rec: dict) -> dict:
        with self.lock():
            return self.create_locked(rec)

    def create_locked(self, rec: dict, keep: tuple[str, ...] = ()) -> dict:
        """Take the next number after the last one issued, going round 1..MAX_ID: a free number, or one whose
        record the kind lets go (moved to the archive first; ask and decide let any go). `keep` ids are never taken."""
        p = self.kind.prefix
        seq_file = self.seq_dir / "seq"
        try:
            last = int(seq_file.read_text().strip())
        except (OSError, ValueError):
            last = self._newest_number()  # seq lost: carry on after the newest record
        now = datetime.now(timezone.utc)
        for step in range(1, MAX_ID + 1):
            n = (last + step - 1) % MAX_ID + 1
            rid = f"{p}{n}"
            path = self.recs / f"{rid}.json"
            if rid in keep:
                continue
            if path.exists():
                try:
                    old = json.loads(path.read_text())
                except (OSError, ValueError):
                    continue  # unreadable: leave it for a human, never overwrite
                if self.kind.invalid(old, rid) or not self.kind.finished(old, now):
                    continue
                self._to_archive(path, old)
            new = {"id": rid, "core": self.core, **rec}
            atomic_write(path, new)
            atomic_write_text(seq_file, f"{n}\n")
            return new
        raise RecordError(f"all {MAX_ID} {self.kind.noun} numbers in core {self.core} are taken by open records: "
                          f"close or resolve some, then try again")

    def _newest_number(self) -> int:
        newest = (None, 0)
        for f in self.recs.glob(f"{self.kind.prefix}*.json"):
            n = self.kind.num(f.stem)
            try:
                created = json.loads(f.read_text()).get("created_at") or ""
            except (OSError, ValueError):
                created = ""
            if n and (newest[0] is None or (created, n) > newest[0]):
                newest = ((created, n), n)
        return newest[1]

    def _to_archive(self, path: Path, rec: dict) -> None:
        self.archive.mkdir(exist_ok=True)
        stamp = re.sub(r"[^0-9A-Za-z]", "", str(rec.get("created_at") or "")) or "undated"
        dest = self.archive / f"{rec['id']}-{stamp}.json"
        k = 1
        while dest.exists():
            k += 1
            dest = self.archive / f"{rec['id']}-{stamp}-{k}.json"
        os.replace(path, dest)

    def get(self, rec_id: str) -> dict:
        p = self.path(rec_id)
        if not p.exists():
            raise RecordError(f"{self.kind.norm_id(rec_id)}: no such {self.kind.noun} in core {self.core}")
        try:
            rec = json.loads(p.read_text())
        except (OSError, ValueError) as e:
            raise RecordError(f"{p}: unreadable ({e})")
        bad = self.kind.invalid(rec, p.stem)
        if bad:
            raise RecordError(f"{p}: {bad}")
        return rec

    def update(self, rec_id: str, fn) -> dict:
        with self.lock():
            return self.update_locked(rec_id, fn)

    def update_locked(self, rec_id: str, fn) -> dict:
        rec = self.get(rec_id)
        fn(rec)
        atomic_write(self.path(rec_id), rec)
        return rec

    def all(self, archived: bool = False) -> list[dict]:
        """Current records by number; with `archived`, also records that gave their number up, by creation time."""
        out = []
        files = list(self.recs.glob(f"{self.kind.prefix}*.json"))
        old = sorted(self.archive.glob(f"{self.kind.prefix}*.json")) if archived and self.archive.is_dir() else []
        for p in old + files:
            stem = p.stem if p.parent == self.recs else p.stem.split("-", 1)[0]
            try:
                rec = json.loads(p.read_text())
            except (OSError, ValueError) as e:
                print(f"{self.kind.prog}: skipping {p}: unreadable ({e})", file=sys.stderr)
                continue
            bad = self.kind.invalid(rec, stem)
            if bad:
                print(f"{self.kind.prog}: skipping {p}: {bad}", file=sys.stderr)
                continue
            out.append(rec)
        if archived:  # ids repeat across the archive: order by time instead
            return sorted(out, key=lambda r: r.get("created_at") or "")
        return sorted(out, key=lambda r: self.kind.num(r["id"]))


class _Flock:
    def __init__(self, path: Path):
        self.path = path

    def __enter__(self):
        self.fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o644)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def atomic_write_text(path: Path, text: str) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        os.fchmod(fd, 0o644)
        with os.fdopen(fd, "w") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write(path: Path, rec: dict) -> None:
    atomic_write_text(path, json.dumps(rec, ensure_ascii=False, indent=2) + "\n")


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_ts(s: str | None) -> datetime | None:
    if not s:
        return None
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def parse_since(s: str) -> timedelta:
    m = re.match(r"^(\d+)([mhdw])$", s)
    if not m:
        raise RecordError(f"bad --since {s!r} (use 30m, 12h, 7d, 2w)")
    n, unit = int(m.group(1)), m.group(2)
    return timedelta(**{{"m": "minutes", "h": "hours", "d": "days", "w": "weeks"}[unit]: n})


def wait_stats(secs: list[float]) -> dict:
    if not secs:
        return {"n": 0, "median_s": None, "p90_s": None}
    s = sorted(secs)
    p90 = s[0] if len(s) == 1 else statistics.quantiles(s, n=10, method="inclusive")[8]
    return {"n": len(s), "median_s": statistics.median(s), "p90_s": p90}


# ---------- hierarchy ----------

def owner_session(rec: dict) -> str | None:
    return (rec.get("owner") or {}).get("session")


def parent_map(recs: list[dict], hz: Herdr) -> dict[str, str]:
    """session -> parent session: live `parent` labels win, stored record `parent` is the fallback."""
    pm: dict[str, str] = {}
    for r in recs:  # oldest first, so the latest stored parent wins
        s = owner_session(r)
        if s and r.get("parent"):
            pm[s] = r["parent"]
    for t in hz.claudes():
        s, p = t["session"], t["labels"].get("parent")
        if s and p:
            pm[s] = p
    for r in recs:
        s = owner_session(r)
        if s and s not in pm:
            coord = hz.space_coordinator((r.get("owner") or {}).get("space"), s)
            if coord:
                pm[s] = coord
    return pm


def ancestors(session: str, pm: dict[str, str]) -> list[str]:
    chain, seen = [], {session}
    cur = pm.get(session)
    while cur and cur not in seen:
        chain.append(cur)
        seen.add(cur)
        cur = pm.get(cur)
    return chain


def record_parent(rec: dict, hz: Herdr) -> str | None:
    """The owner's live `parent` label when exactly one Claude terminal is that owner, else the stored parent,
    else the coordinator of the owner's space (an orphan filed by a worker started without a `parent` label)."""
    o = rec.get("owner") or {}
    mine = hz.owner_terminals(o)
    live = mine[0]["labels"].get("parent") if len(mine) == 1 else None
    return live or rec.get("parent") or hz.space_coordinator(o.get("space"), o.get("session"))


def record_in_subtree(rec: dict, root: str, pm: dict[str, str], hz: Herdr) -> bool:
    """The record's first hop comes from its own owner (by Claude session); higher hops from `pm`."""
    owner = owner_session(rec)
    if root == ROOT_SESSION or (owner and owner == root):
        return True
    first = record_parent(rec, hz)
    return bool(first) and (first == root or root in ancestors(first, pm))


def in_subtree(owner: str | None, root: str, pm: dict[str, str]) -> bool:
    if root == ROOT_SESSION:
        return True
    if not owner:
        return False
    return owner == root or root in ancestors(owner, pm)


def scope(recs: list[dict], core: str, hz: Herdr, all_: bool, subtree: str | None,
          subtree_flag: bool) -> list[dict]:
    """Records visible for `list`: whole core, a session's subtree, or the caller's own."""
    root = subtree or (None if all_ else current_session(core, hz))
    if all_:
        return recs
    if root is None:
        if subtree_flag:
            raise RecordError("no current session: pass --subtree SESSION")
        return recs  # outside an agent terminal: whole core
    if subtree or subtree_flag:
        pm = parent_map(recs, hz)
        return [r for r in recs if record_in_subtree(r, root, pm, hz)]
    return [r for r in recs if owner_session(r) == root]


def is_live(rec: dict, hz: Herdr) -> bool | None:
    """Exactly one live Claude terminal holds the owner's Claude session (its address may have changed);
    None when hc did not answer in time."""
    o = rec.get("owner") or {}
    if not (o.get("claude_session") or o.get("session")):
        return False
    same = hz.owner_terminals(o)
    if len(same) > 1:
        return False  # two Claudes of one session: no single place to answer
    if not hz.reachable:
        return False
    if not hz.complete or hz._unknown:
        return None  # an unread terminal could be a second match, or the only one
    return len(same) == 1


def guard(core: str, store: Store, rec_id: str, panel: bool, hz: Herdr | None = None) -> None:
    """From an agent terminal only the record's owner or its ancestors may change it, in the terminal's own core.

    Guards against honest mistakes, not against an agent that clears HC_TERMINAL_* or files records
    with a made-up --parent. The panel runs outside terminals; its flags are refused inside one.
    """
    if not in_agent_terminal():
        return
    rec_id = store.kind.norm_id(rec_id)
    if panel:
        raise RecordError("panel flags are not for agent terminals")
    here = env_core()
    if here != core:
        raise RecordError(f"this terminal belongs to core {here or '?'}, not {core}: refusing to change {rec_id}")
    hz = hz or Herdr(core)
    me_t = self_terminal(core, hz)
    me = me_t["session"] if me_t else None
    if not me:
        raise RecordError(f"cannot tell which agent session this is: refusing to change {rec_id}")
    if me == ROOT_SESSION:
        return
    r = store.get(rec_id)
    o = r.get("owner") or {}
    owner, owner_uuid = o.get("session"), o.get("claude_session")
    if owner_uuid and me_t["labels"].get("claude_session") == owner_uuid:
        return
    # Everything below goes by session names, so it needs every live terminal.
    live: dict[str, list[dict]] = {}
    for t in hz.claudes():
        if t["session"]:
            live.setdefault(t["session"], []).append(t)
    if not hz.complete or hz._unknown:
        raise RecordError(f"hc did not list every terminal in time: refusing to change {rec_id}")

    def one(session: str) -> dict | None:
        ts = live.get(session, [])
        if len(ts) > 1:
            raise RecordError(f"{len(ts)} live terminals are named {session!r}: ambiguous, refusing to change {rec_id}")
        return ts[0] if ts else None

    one(me)
    # An owner filed with --as has no UUID: its name, held by one live terminal, is all there is.
    if owner and me == owner and not owner_uuid and one(owner):
        return
    # Live parent label from the owner's own terminal (by Claude session, by name without one).
    cur = record_parent(r, hz)
    chain, seen = [], {owner}
    while cur and cur not in seen:
        chain.append(cur)
        seen.add(cur)
        t = one(cur)
        cur = t["labels"].get("parent") if t else None
    if me in chain:
        return
    raise RecordError(f"{rec_id} belongs to {owner or '?'}: only its owner or their coordinators may change it")


def apply_each(core: str, store: Store, ids: list[str], panel: bool, fn, as_json: bool = False) -> int:
    """Change each record on its own: fn(rec) -> (message, changed) under that record's lock.

    A refused or failed id is reported and skipped; the rest still apply. Exit 1 if any id failed.
    """
    hz = Herdr(core)
    results = []
    for raw in dict.fromkeys(ids):  # repeated ids once, order kept
        res: dict = {"id": raw}
        try:
            rid = store.kind.norm_id(raw)
            res["id"] = rid
            guard(core, store, rid, panel, hz)
            with store.lock():
                rec = store.get(rid)
                msg, changed = fn(rec)
                if changed:
                    atomic_write(store.path(rid), rec)
            res.update(ok=True, result=msg, changed=changed)
        except RecordError as e:
            res.update(ok=False, error=str(e))
        except OSError as e:
            res.update(ok=False, error=f"{e.strerror or e}: {e.filename or store.recs}")
        results.append(res)
        if not as_json:
            if res["ok"]:
                print(f"{res['id']} {res['result']}")
            else:
                print(f"{store.kind.prog}: {res['error']}", file=sys.stderr)
    if as_json:
        print(json.dumps(results, ensure_ascii=False))
    return 0 if all(r["ok"] for r in results) else 1


# ---------- formatting and entry ----------

def age(ts: str | None, ref: datetime | None = None) -> str:
    t = parse_ts(ts)
    if not t:
        return "-"
    return human(((ref or datetime.now(timezone.utc)) - t).total_seconds())


def human(sec: float) -> str:
    sec = max(0, int(sec))
    if sec < 3600:
        return f"{sec // 60}m"
    if sec < 86400:
        return f"{sec // 3600}h{(sec % 3600) // 60:02d}"
    return f"{sec // 86400}d{(sec % 86400) // 3600}h"


def live_mark(live: bool | None) -> str:
    return "" if live else " (?)" if live is None else " (gone)"


def run_cli(prog: str, fn: Callable[[], int]) -> int:
    """Run a command; known failures become one `prog: …` line on stderr and exit 1."""
    try:
        return fn()
    except RecordError as e:
        print(f"{prog}: {e}", file=sys.stderr)
        return 1
    except OSError as e:
        # Storage not writable or missing (permissions, full disk): one line, not a traceback.
        print(f"{prog}: {e.strerror or e}: {e.filename or data_root()}", file=sys.stderr)
        return 1
