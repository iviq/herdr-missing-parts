#!/usr/bin/env python3
"""Tests for bin/ask: run with `python3 bin/test_ask.py`. Uses temp data/state dirs and a fake hc."""
from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import socket
import subprocess
import threading
import time
import sys
import tempfile
import textwrap
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

# The hierarchy these tests use; a machine's own config must not leak in.
_CFG = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
_CFG.write('{"person": "Ana", "root_session": "manager", "lead_prefix": "pm "}')
_CFG.close()
os.environ["HERDR_MISSING_PARTS_CONFIG"] = _CFG.name

ASK = Path(__file__).resolve().parent / "ask"


def load_ask():
    loader = importlib.machinery.SourceFileLoader("ask_mod", str(ASK))
    spec = importlib.util.spec_from_loader("ask_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


ask = load_ask()

# Like the real hc, the fake talks to whatever HC_SOCKET points at; HC_SESSION alone does not pick it.
FAKE_HC = textwrap.dedent("""\
    #!/usr/bin/env python3
    import json, os, sys, time
    root = os.environ["FAKE_HC_DIR"]
    sock = os.environ.get("HC_SOCKET")
    core = os.path.basename(sock)[:-5] if sock else os.environ.get("HC_SESSION", "default")
    args = [a for a in sys.argv[1:] if a != "--json"]
    with open(os.path.join(root, "calls.log"), "a") as f:
        f.write(core + " " + " ".join(args) + "\\n")
    p = os.path.join(root, core + ".json")
    terms = json.load(open(p)) if os.path.exists(p) else []
    if args[0] == "ls":
        print(json.dumps({"terminals": [{"address": t["address"], "agent": "zsh" if t.get("shell") else "claude-code",
                                         "where": t.get("where")} for t in terms]}))
    elif args[0] == "get":
        if args[1] == os.environ.get("FAKE_HC_SLOW"):
            time.sleep(30)
        t = next((t for t in terms if t["address"] == args[1]), None)
        if not t:
            sys.exit(1)
        print(json.dumps({"address": t["address"], "state": "live", "labels": t["labels"]}))
    elif args[0] == "label":
        if os.environ.get("FAKE_HC_FAIL_LABEL"):
            print("refused", file=sys.stderr)
            sys.exit(3)
        t = next(t for t in terms if t["address"] == args[1])
        for kv in args[2:]:
            k, v = kv.split("=", 1)
            t["labels"][k] = v
        json.dump(terms, open(p, "w"))
    else:
        sys.exit(2)
""")


class Env(unittest.TestCase):
    def setUp(self):
        # Short base dir: AF_UNIX paths are limited to ~104 bytes on macOS.
        self.tmp = tempfile.TemporaryDirectory(dir="/tmp" if sys.platform == "darwin" else None)
        root = Path(self.tmp.name)
        self.data, self.state, self.hcdir = root / "data", root / "state", root / "hc"
        self.hcdir.mkdir()
        fake = root / "fake-hc"
        fake.write_text(FAKE_HC)
        fake.chmod(0o755)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("HC_")}
        self.env.update(HERDR_ASKS_DIR=str(self.data), XDG_STATE_HOME=str(self.state),
                        HERDR_ASKS_HC=str(fake), FAKE_HC_DIR=str(self.hcdir), HOME=str(root))
        self.patch = mock.patch.dict(os.environ, self.env, clear=True)
        self.patch.start()

        self.socks = []

    def tearDown(self):
        for s in self.socks:
            s.close()
        self.patch.stop()
        self.tmp.cleanup()

    def sock_path(self, name: str) -> Path:
        return self.state / "herdr-core" / name / f"{name}.sock"

    def core(self, name: str, terminals: list[dict], listening: bool = True):
        """Make a fake core: its socket (listening or stale) + terminals with labels."""
        path = self.sock_path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        if listening:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.bind(str(path))
            s.listen(64)
            self.socks.append(s)
            threading.Thread(target=self.serve, args=(s,), daemon=True).start()
        else:
            path.touch()
        (self.hcdir / f"{name}.json").write_text(json.dumps(terminals))

    @staticmethod
    def serve(s: socket.socket):
        """Accept and drop connections, like a live core answering the probe."""
        while True:
            try:
                c, _ = s.accept()
            except OSError:
                return
            c.close()

    def term_env(self, core: str, tid: str) -> dict:
        """Env of an agent terminal of `core`, as herdr-core sets it."""
        return {"HC_TERMINAL_ID": tid, "HC_SESSION": core,
                "HC_TERMINAL_SOCKET": str(self.sock_path(core))}

    def labels(self, core: str, tid: str) -> dict:
        terms = json.loads((self.hcdir / f"{core}.json").read_text())
        return next(t for t in terms if t["address"] == tid)["labels"]

    def run_ask(self, *args, env=None, check=True) -> subprocess.CompletedProcess:
        p = subprocess.run([sys.executable, str(ASK), *args], env={**self.env, **(env or {})},
                           capture_output=True, text=True)
        if check and p.returncode:
            self.fail(f"ask {args} failed: {p.stderr}")
        return p

    def add(self, core, title, as_=None, parent=None, env=None):
        args = ["--core", core, "add", "--kind", "question", "--title", title, "--details", "d"]
        if as_:
            args += ["--as", as_]
        if parent:
            args += ["--parent", parent]
        return self.run_ask(*args, env=env).stdout.strip()

    def ids(self, *args, env=None) -> list[str]:
        return [r["id"] for r in json.loads(self.run_ask(*args, "--json", env=env).stdout)]

    def hc_calls(self) -> list[str]:
        p = self.hcdir / "calls.log"
        return p.read_text().splitlines() if p.exists() else []


class Numbering(Env):
    def test_concurrent_adds_get_unique_sequential_ids(self):
        code = ("import sys; sys.argv=['ask']; "
                "from importlib.machinery import SourceFileLoader as L; "
                f"m=L('a', {str(ASK)!r}).load_module(); "
                "[m.main(['--core','test-a','add','--kind','question','--title',f't{i}','--details','d','--as','w'])"
                " for i in range(25)]")
        procs = [subprocess.Popen([sys.executable, "-c", code], env=self.env,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                 for _ in range(2)]
        outs = [p.communicate()[0].split() for p in procs]
        self.assertTrue(all(p.returncode == 0 for p in procs))
        got = outs[0] + outs[1]
        self.assertEqual(len(got), 50)
        self.assertEqual(sorted(got, key=lambda s: int(s[1:])), [f"A{i}" for i in range(1, 51)])
        d = self.data / "test-a"
        self.assertEqual((d / "seq").read_text().strip(), "50")
        self.assertEqual(len(list((d / "asks").glob("A*.json"))), 50)

    def test_lost_seq_never_reuses_a_number(self):
        self.add("test-a", "one", as_="w")
        self.add("test-a", "two", as_="w")
        (self.data / "test-a" / "seq").unlink()
        self.assertEqual(self.add("test-a", "three", as_="w"), "A3")


class AtomicWrite(Env):
    def test_failed_replace_keeps_old_file_and_no_tmp(self):
        self.add("test-a", "x", as_="w")
        path = self.data / "test-a" / "asks" / "A1.json"
        before = path.read_text()
        store = ask.Store("test-a")
        with mock.patch.object(ask.os, "replace", side_effect=OSError("disk")):
            with self.assertRaises(OSError):
                store.update("A1", lambda r: r.update(status="closed"))
        self.assertEqual(path.read_text(), before)
        self.assertEqual([p.name for p in path.parent.iterdir()], ["A1.json"])

    def test_close_sets_timestamps_once(self):
        self.add("test-a", "x", as_="w")
        self.run_ask("--core", "test-a", "close", "A1", "--by", "panel")
        r1 = json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)
        self.assertEqual((r1["status"], r1["closed_by"]), ("closed", "panel"))
        self.assertEqual(r1["answered_at"], r1["closed_at"])
        self.run_ask("--core", "test-a", "close", "A1", "--by", "agent")
        r2 = json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)
        self.assertEqual((r2["closed_at"], r2["closed_by"]), (r1["closed_at"], "panel"))

    def test_answer_keeps_first_answered_at(self):
        self.add("test-a", "x", as_="w")
        self.run_ask("--core", "test-a", "answer", "A1", "--text", "yes", "--via", "panel-approve")
        r = json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)
        self.assertEqual((r["status"], r["answer"], r["answered_via"]), ("answered", "yes", "panel-approve"))
        self.assertEqual(self.ids("--core", "test-a", "list", "--all"), [])
        self.assertEqual(self.ids("--core", "test-a", "list", "--all", "--status", "all"), ["A1"])


class Mute(Env):
    def show(self, i="A1"):
        return json.loads(self.run_ask("--core", "test-a", "show", i, "--json").stdout)

    def test_mute_hides_from_list_keeps_status(self):
        self.add("test-a", "x", as_="w")
        self.add("test-a", "y", as_="w")
        self.run_ask("--core", "test-a", "mute", "A1")
        r = self.show()
        self.assertEqual(r["status"], "open")
        self.assertTrue(r["muted_at"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--all"), ["A2"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--all", "--muted"), ["A1", "A2"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "w"), ["A2"])
        self.assertIn("(muted)", self.run_ask("--core", "test-a", "list", "--all", "--muted").stdout)

    def test_panel_done_answer_is_recorded(self):
        self.add("test-a", "x", as_="w")
        self.run_ask("--core", "test-a", "answer", "A1", "--text", "already done", "--via", "panel-done")
        r = self.show()
        self.assertEqual((r["answer"], r["answered_via"]), ("already done", "panel-done"))
        bad = self.run_ask("--core", "test-a", "answer", "A1", "--text", "x", "--via", "panel-typo", check=False)
        self.assertNotEqual(bad.returncode, 0)

    def test_mute_is_idempotent_and_unmute_restores(self):
        self.add("test-a", "x", as_="w")
        self.run_ask("--core", "test-a", "mute", "A1")
        first = self.show()["muted_at"]
        self.run_ask("--core", "test-a", "mute", "A1")
        self.assertEqual(self.show()["muted_at"], first)
        self.run_ask("--core", "test-a", "unmute", "A1")
        self.assertIsNone(self.show()["muted_at"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--all"), ["A1"])

    def test_closed_cannot_be_muted_but_dup_and_stats_still_see_muted(self):
        self.add("test-a", "x", as_="w")
        self.add("test-a", "y", as_="w")
        self.run_ask("--core", "test-a", "close", "A2")
        p = self.run_ask("--core", "test-a", "mute", "A2", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("already closed", p.stderr)
        self.run_ask("--core", "test-a", "mute", "A1")
        self.assertEqual(self.ids("--core", "test-a", "dup", "--session", "w"), ["A1"])
        st = json.loads(self.run_ask("--core", "test-a", "stats", "--json").stdout)
        self.assertEqual([r["id"] for r in st["open_waiting"]], ["A1"])

    def test_bad_muted_at_is_skipped(self):
        self.add("test-a", "x", as_="w")
        path = self.data / "test-a" / "asks" / "A1.json"
        rec = json.loads(path.read_text())
        rec["muted_at"] = "yesterday"
        path.write_text(json.dumps(rec))
        p = self.run_ask("--core", "test-a", "list", "--all", "--muted", "--json")
        self.assertEqual(json.loads(p.stdout), [])
        self.assertIn("muted_at", p.stderr)


class CoreIsolation(Env):
    def test_explicit_core_separates_data(self):
        self.add("test-a", "a", as_="w")
        self.add("test-b", "b", as_="w")
        self.add("test-b", "b2", as_="w")
        self.assertEqual(self.ids("--core", "test-a", "list", "--all"), ["A1"])
        self.assertEqual(self.ids("--core", "test-b", "list", "--all"), ["A1", "A2"])
        a = json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)
        self.assertEqual((a["core"], a["title"]), ("test-a", "a"))

    def test_env_resolution_order(self):
        self.add("test-a", "a", as_="w")
        self.add("test-b", "b", as_="w")
        sock_b = {"HC_TERMINAL_SOCKET": "/x/herdr-core/test-b/test-b.sock"}
        self.assertEqual(self.ids("list", "--all", env={"HC_SESSION": "test-a"})[0], "A1")
        titles = lambda env: [r["title"] for r in json.loads(
            self.run_ask("list", "--all", "--json", env=env).stdout)]
        self.assertEqual(titles({"HC_SESSION": "test-a"}), ["a"])
        self.assertEqual(titles(sock_b), ["b"])
        self.assertEqual(titles({"HC_SESSION": "test-a", **sock_b}), ["a"])
        self.assertEqual([r["title"] for r in json.loads(self.run_ask(
            "--core", "test-a", "list", "--all", "--json", env=sock_b).stdout)], ["a"])
        self.assertEqual(titles({}), [])  # falls back to core `default`

    def test_bad_core_name_rejected(self):
        p = self.run_ask("--core", "../x", "list", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("bad core", p.stderr)

    def test_hc_queried_with_target_core_only(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w", "claude_session": "u1"}}])
        self.core("test-b", [{"address": "t1", "labels": {"session": "w", "claude_session": "u9"}}])
        env_a, env_b = self.term_env("test-a", "t1"), self.term_env("test-b", "t1")
        self.add("test-a", "mine", env=env_a)
        self.add("test-b", "other", env=env_b)
        self.run_ask("--core", "test-b", "list", "--all", env=env_a)
        self.assertEqual({line.split()[0] for line in self.hc_calls()}, {"test-a", "test-b"})
        other = json.loads(self.run_ask("--core", "test-b", "show", "A1", "--json").stdout)
        self.assertEqual(other["owner"]["claude_session"], "u9")
        rec = json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)
        self.assertEqual(rec["owner"]["claude_session"], "u1")
        self.assertTrue(rec["live"])

    def test_inherited_hc_socket_cannot_redirect(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "a-owner"}}])
        self.core("test-b", [{"address": "t1", "labels": {"session": "b-owner"}}])
        self.add("test-a", "x", env=self.term_env("test-a", "t1"))
        (self.hcdir / "calls.log").unlink()
        evil = {"HC_SOCKET": str(self.sock_path("test-b")), "XDG_RUNTIME_DIR": "/nowhere"}
        rows = json.loads(self.run_ask("--core", "test-a", "list", "--all", "--json", env=evil).stdout)
        self.assertTrue(rows[0]["live"])
        self.assertEqual({line.split()[0] for line in self.hc_calls()}, {"test-a"})

    def test_terminal_of_other_core_is_never_owner(self):
        # A test-b terminal with HC_SESSION pointing at test-a: its t1 is not test-a's t1.
        self.core("test-a", [{"address": "t1", "labels": {"session": "stranger"}}])
        self.core("test-b", [{"address": "t1", "labels": {"session": "me"}}])
        env = {**self.term_env("test-b", "t1"), "HC_SESSION": "test-a"}
        p = self.run_ask("add", "--kind", "question", "--title", "x", "--details", "d",
                         env=env, check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("belongs to core test-b, not test-a", p.stderr)
        self.add("test-a", "x", as_="me", env=env)
        rec = json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)
        self.assertEqual((rec["owner"]["session"], rec["owner"]["terminal"]), ("me", None))

    def test_no_socket_or_stale_socket_no_hc(self):
        self.add("test-a", "x", as_="w")
        self.run_ask("--core", "test-a", "list", "--subtree", "manager")
        self.core("test-b", [{"address": "t1", "labels": {"session": "w"}}], listening=False)
        self.add("test-b", "x", as_="w")
        rows = json.loads(self.run_ask("--core", "test-b", "list", "--all", "--json").stdout)
        self.assertEqual(rows[0]["live"], False)
        self.assertEqual(self.hc_calls(), [])

    def test_slow_hc_hits_deadline_with_unknown_liveness(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w"}},
                             {"address": "t2", "labels": {"session": "v"}}])
        self.add("test-a", "slow", env=self.term_env("test-a", "t1"))
        self.add("test-a", "fast", env=self.term_env("test-a", "t2"))
        t0 = time.monotonic()
        rows = json.loads(self.run_ask("--core", "test-a", "list", "--all", "--json",
                                       env={"FAKE_HC_SLOW": "t1"}).stdout)
        self.assertLess(time.monotonic() - t0, 4)
        # t2 matches, but unread t1 could be a second Claude of the same session: not established.
        self.assertEqual([r["live"] for r in rows], [None, None])
        text = self.run_ask("--core", "test-a", "list", "--all", env={"FAKE_HC_SLOW": "t1"}).stdout
        self.assertIn("[w (?)]", text)
        self.assertNotIn("gone", text)

    def test_socket_reprobed_before_every_call(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w"}}])
        hz = ask.Herdr("test-a")
        self.assertEqual(len(hz.terminals()), 1)
        self.socks.pop().close()  # core stops after the scan; its socket file stays behind
        self.assertIsNone(hz.run("label", "t1", "parent=x"))
        self.assertFalse(any("label" in c for c in self.hc_calls()))


class BadRecords(Env):
    def test_list_skips_malformed_files(self):
        self.add("test-a", "good", as_="w")
        asks = self.data / "test-a" / "asks"
        bad = {"A2": "null", "A3": "[]", "A4": '{"id": "A4"}', "A5": "{not json",
               "A6": json.dumps({"id": "A6", "status": "open", "title": "t", "owner": "w"}),
               "A7": json.dumps({"id": "A9", "status": "open", "title": "t"}),
               "A8": json.dumps({"id": "A8", "status": "open", "title": "t", "created_at": 5}),
               "A9": json.dumps({"id": "A9", "status": "open", "title": "t", "created_at": ""}),
               "A10": json.dumps({"id": "A10", "status": "closed", "title": "t",
                                  "created_at": "2026-12-09T10:00:00Z", "answered_at": ""}),
               "A11": json.dumps({"id": "A11", "status": "open", "title": "t",
                                  "created_at": "2026-12-09T10:00:00"})}
        for k, v in bad.items():
            (asks / f"{k}.json").write_text(v)
        for args in (["list", "--all"], ["list", "--subtree", "manager"], ["dup", "--session", "w"],
                     ["stats"]):
            p = self.run_ask("--core", "test-a", *args, "--json")
            self.assertEqual(p.stderr.count("skipping"), 10, args)
        self.assertEqual(self.ids("--core", "test-a", "list", "--all"), ["A1"])
        p = self.run_ask("--core", "test-a", "show", "A6", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("owner is not an object", p.stderr)
        p = self.run_ask("--core", "test-a", "close", "A3", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertEqual(self.add("test-a", "next", as_="w"), "A12")

    def test_unwritable_store_fails_with_one_line(self):
        self.add("test-a", "x", as_="w")
        d = self.data / "test-a"
        for m in (d / "asks", d):
            m.chmod(0o555)
        (d / "seq.lock").chmod(0o444)
        try:
            for args in (["answer", "A1", "--text", "y"], ["close", "A1"],
                         ["add", "--kind", "question", "--title", "t", "--details", "d", "--as", "w"]):
                p = self.run_ask("--core", "test-a", *args, check=False)
                self.assertEqual(p.returncode, 1, args)
                self.assertNotIn("Traceback", p.stderr, args)
                self.assertEqual(len(p.stderr.strip().splitlines()), 1, p.stderr)
                self.assertTrue(p.stderr.startswith("ask: "), p.stderr)
            self.assertEqual(self.ids("--core", "test-a", "list", "--all"), ["A1"])
            self.data.chmod(0o555)
            p = self.run_ask("--core", "test-c", "list", check=False)
            self.assertEqual((p.returncode, p.stderr.count("\n")), (1, 1), p.stderr)
        finally:
            self.data.chmod(0o755)
            d.chmod(0o755)
            (d / "asks").chmod(0o755)
            (d / "seq.lock").chmod(0o644)

    def test_corrupt_seq_recovers_from_files(self):
        self.add("test-a", "one", as_="w")
        self.add("test-a", "two", as_="w")
        (self.data / "test-a" / "seq").write_text("garbage\n")
        self.assertEqual(self.add("test-a", "three", as_="w"), "A3")
        self.assertEqual((self.data / "test-a" / "seq").read_text().strip(), "3")


class Subtree(Env):
    def setUp(self):
        super().setUp()
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "manager"}},
            {"address": "t2", "labels": {"session": "pm f", "parent": "manager"}},
            {"address": "t3", "labels": {"session": "w1", "parent": "pm f"}},
            {"address": "t4", "labels": {"session": "w1 helper", "parent": "w1"}},
            {"address": "t5", "labels": {"session": "pm g", "parent": "manager"}},
            # Live label wins over the parent stored in its ask.
            {"address": "t6", "labels": {"session": "moved", "parent": "pm f"}},
        ])
        self.add("test-a", "m", as_="manager")                 # A1
        self.add("test-a", "pf", as_="pm f", parent="manager")  # A2
        self.add("test-a", "w1", as_="w1", parent="pm f")       # A3
        self.add("test-a", "h", as_="w1 helper", parent="w1")   # A4
        self.add("test-a", "g", as_="pm g", parent="manager")   # A5
        self.add("test-a", "dead", as_="gone w", parent="pm f")  # A6: no terminal, stored parent
        self.add("test-a", "mv", as_="moved", parent="pm g")    # A7

    def sub(self, s):
        return self.ids("--core", "test-a", "list", "--subtree", s)

    def test_recursive_subtree(self):
        self.assertEqual(self.sub("pm f"), ["A2", "A3", "A4", "A6", "A7"])
        self.assertEqual(self.sub("w1"), ["A3", "A4"])
        self.assertEqual(self.sub("w1 helper"), ["A4"])
        self.assertEqual(self.sub("pm g"), ["A5"])

    def test_manager_sees_whole_core(self):
        self.assertEqual(self.sub("manager"), [f"A{i}" for i in range(1, 8)])

    def test_own_list_from_terminal(self):
        env = self.term_env("test-a", "t3")
        self.assertEqual(self.ids("--core", "test-a", "list", env=env), ["A3"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", env=env), ["A3", "A4"])

    def test_dup_covers_feature_and_ancestors(self):
        got = self.ids("--core", "test-a", "dup", "--session", "w1 helper")
        self.assertEqual(got, ["A1", "A2", "A3", "A4", "A6", "A7"])
        self.assertEqual(self.ids("--core", "test-a", "dup", "--session", "pm g"), ["A1", "A5"])

    def test_session_falls_back_to_tab_name(self):
        self.core("test-b", [
            {"address": "t1", "labels": {"where": "a / b feat / pm x"}},
            {"address": "t2", "labels": {"parent": "pm x", "where": "a / b feat / x worker"}},
        ])
        env = self.term_env("test-b", "t2")
        self.add("test-b", "w", env=env)
        rec = json.loads(self.run_ask("--core", "test-b", "show", "A1", "--json").stdout)
        self.assertEqual((rec["owner"]["session"], rec["parent"]), ("x worker", "pm x"))
        self.assertEqual(self.ids("--core", "test-b", "list", "--subtree", "pm x"), ["A1"])
        self.assertEqual(self.ids("--core", "test-b", "list", env=env), ["A1"])

    def test_tab_name_uses_last_separator(self):
        self.assertEqual(ask.tab_name("space / with slash / worker"), "worker")
        self.assertIsNone(ask.tab_name("no separator"))

    def test_cycle_does_not_hang(self):
        pm = {"a": "b", "b": "a"}
        self.assertFalse(ask.in_subtree("a", "c", pm))
        self.assertTrue(ask.in_subtree("a", "b", pm))


class Guard(Env):
    """Who may answer / close / mute an ask from an agent terminal."""
    def setUp(self):
        super().setUp()
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "manager"}},
            {"address": "t2", "labels": {"session": "pm f", "parent": "manager"}},
            {"address": "t3", "labels": {"session": "w1", "parent": "pm f"}},
            {"address": "t4", "labels": {"session": "w2", "parent": "pm f"}},
        ])
        self.core("test-b", [{"address": "t1", "labels": {"session": "w1", "parent": "pm f"}}])
        self.add("test-a", "w1", as_="w1", parent="pm f")  # A1

    def act(self, tid, *args, core="test-a"):
        return self.run_ask("--core", "test-a", *args, env=self.term_env(core, tid), check=False)

    def status(self):
        return json.loads(self.run_ask("--core", "test-a", "show", "A1", "--json").stdout)["status"]

    def test_owner_may_close(self):
        self.assertEqual(self.act("t3", "close", "A1").returncode, 0)
        self.assertEqual(self.status(), "closed")

    def test_coordinator_and_manager_may_act(self):
        self.assertEqual(self.act("t2", "answer", "A1", "--text", "x").returncode, 0)
        self.assertEqual(self.act("t1", "mute", "A1").returncode, 0)

    def test_sibling_worker_refused(self):
        for args in (("close", "A1"), ("answer", "A1", "--text", "x"), ("mute", "A1"), ("unmute", "A1")):
            p = self.act("t4", *args)
            self.assertEqual(p.returncode, 1, args)
            self.assertIn("belongs to w1", p.stderr)
            self.assertEqual(len(p.stderr.strip().splitlines()), 1)
        self.assertEqual(self.status(), "open")

    def test_other_core_refused_even_with_core_flag(self):
        p = self.act("t1", "close", "A1", core="test-b")  # same session name, other core
        self.assertEqual(p.returncode, 1)
        self.assertIn("belongs to core test-b, not test-a", p.stderr)
        self.assertEqual(self.status(), "open")

    def test_panel_flags_refused_in_agent_terminal(self):
        for args in (("close", "A1", "--by", "panel"), ("answer", "A1", "--text", "x", "--via", "panel-approve"),
                     ("mute", "A1", "--by", "panel")):
            p = self.act("t3", *args)
            self.assertEqual(p.returncode, 1, args)
            self.assertIn("panel flags", p.stderr)
        self.assertEqual(self.status(), "open")

    def test_panel_outside_terminals_allowed(self):
        self.run_ask("--core", "test-a", "mute", "A1", "--by", "panel")
        self.run_ask("--core", "test-a", "close", "A1", "--by", "panel")
        self.assertEqual(self.status(), "closed")


class GuardIdentity(Env):
    """Ownership by UUID before name; ancestry from live labels, else this ask's own parent."""
    def setUp(self):
        super().setUp()
        self.terms = [
            {"address": "t1", "labels": {"session": "manager"}},
            {"address": "t2", "labels": {"session": "pm f", "parent": "manager"}},
            {"address": "t3", "labels": {"session": "w1", "parent": "pm f", "claude_session": "u1"}},
            {"address": "t6", "labels": {"session": "attacker", "parent": "manager"}},
            {"address": "t7", "labels": {"session": "pm g", "parent": "manager"}},
        ]
        self.core("test-a", self.terms)
        self.add("test-a", "w1", env=self.term_env("test-a", "t3"))  # A1, owner uuid u1, parent pm f

    def set_terms(self, terms):
        (self.hcdir / "test-a.json").write_text(json.dumps(terms))

    def act(self, tid, *args):
        return self.run_ask("--core", "test-a", *args, env=self.term_env("test-a", tid), check=False)

    def test_same_name_other_uuid_is_not_owner(self):
        self.terms[2]["labels"]["claude_session"] = "u2"  # another Claude in the same tab
        self.set_terms(self.terms)
        p = self.act("t3", "close", "A1")
        self.assertEqual(p.returncode, 1)
        self.assertIn("belongs to w1", p.stderr)
        self.assertEqual(self.act("t2", "close", "A1").returncode, 0)

    def test_tab_name_fallback_with_other_uuid_refused(self):
        terms = [t for t in self.terms if t["address"] != "t3"]
        terms.append({"address": "t5", "labels": {"where": "x / w1", "claude_session": "u9"}})
        self.set_terms(terms)
        self.assertEqual(self.act("t5", "close", "A1").returncode, 1)

    def test_parent_from_other_asks_never_grants(self):
        self.set_terms([t for t in self.terms if t["address"] != "t3"])  # owner gone
        self.add("test-a", "fake", as_="w1", parent="attacker")      # A2
        p = self.act("t6", "close", "A1")
        self.assertEqual(p.returncode, 1)
        self.assertEqual(self.act("t2", "close", "A1").returncode, 0)  # A1's own stored parent

    def test_live_parent_label_beats_stored_parent(self):
        self.terms[2]["labels"]["parent"] = "pm g"
        self.set_terms(self.terms)
        self.assertEqual(self.act("t2", "close", "A1").returncode, 1)
        self.assertEqual(self.act("t7", "close", "A1").returncode, 0)

    def test_duplicate_live_names_refused(self):
        self.set_terms(self.terms + [{"address": "t8", "labels": {"session": "pm f", "parent": "manager"}}])
        p = self.act("t2", "close", "A1")
        self.assertEqual(p.returncode, 1)
        self.assertIn("ambiguous", p.stderr)
        self.assertEqual(len(p.stderr.strip().splitlines()), 1)


    # Manager and the owner's own Claude need no scan; a reused name inherits nothing.
    def test_reused_owner_name_does_not_redirect_ancestry(self):
        terms = [t for t in self.terms if t["address"] != "t3"]
        terms.append({"address": "t9", "labels": {"session": "w1", "parent": "attacker", "claude_session": "u5"}})
        self.set_terms(terms)
        self.assertEqual(self.act("t6", "close", "A1").returncode, 1)
        self.assertEqual(self.act("t9", "close", "A1").returncode, 1)
        self.assertEqual(self.act("t2", "close", "A1").returncode, 0)  # A1's stored parent

    def test_incomplete_scan_still_lets_manager_and_owner_act(self):
        os.environ["FAKE_HC_SLOW"] = self.env["FAKE_HC_SLOW"] = "t7"
        p = self.act("t2", "mute", "A1")
        self.assertEqual(p.returncode, 1)
        self.assertIn("did not list every terminal", p.stderr)
        self.assertEqual(self.act("t1", "mute", "A1").returncode, 0)
        self.assertEqual(self.act("t3", "unmute", "A1").returncode, 0)

    def test_manager_allowed_despite_ambiguous_names(self):
        self.set_terms(self.terms + [{"address": "t8", "labels": {"session": "w1"}},
                                     {"address": "t9", "labels": {"session": "pm f"}}])
        self.assertEqual(self.act("t1", "close", "A1").returncode, 0)


class Stats(unittest.TestCase):
    def rec(self, i, created, answered=None, owner="w", status=None):
        return {"id": f"A{i}", "title": f"t{i}", "owner": {"session": owner},
                "status": status or ("closed" if answered else "open"),
                "created_at": created.isoformat().replace("+00:00", "Z"),
                "answered_at": answered.isoformat().replace("+00:00", "Z") if answered else None}

    def test_median_p90_and_open_ages(self):
        now = datetime(2026, 12, 9, 12, tzinfo=timezone.utc)
        t0 = now - timedelta(days=1)
        asks = [self.rec(i, t0, t0 + timedelta(hours=i), owner="a" if i <= 5 else "b")
                for i in range(1, 11)]
        asks.append(self.rec(11, now - timedelta(hours=3)))
        asks.append(self.rec(12, now - timedelta(days=30), now - timedelta(days=29)))  # out of window
        st = ask.compute_stats(asks, timedelta(days=7), now)
        h = 3600
        self.assertEqual(st["created"], 11)
        self.assertEqual(st["answered"]["n"], 10)
        self.assertAlmostEqual(st["answered"]["median_s"], 5.5 * h)
        self.assertAlmostEqual(st["answered"]["p90_s"], 9.1 * h)
        self.assertAlmostEqual(st["by_owner"]["a"]["median_s"], 3 * h)
        self.assertEqual(st["by_owner"]["w"], {"n": 0, "median_s": None, "p90_s": None, "open": 1})
        self.assertEqual([(o["id"], o["age_s"]) for o in st["open_waiting"]], [("A11", 3 * h)])

    def test_duplicate_closures_are_not_waits(self):
        now = datetime(2026, 12, 9, 12, tzinfo=timezone.utc)
        dup = self.rec(1, now - timedelta(hours=2), now - timedelta(hours=1))
        dup["dup_of"] = "A0"
        real = self.rec(2, now - timedelta(hours=3), now - timedelta(hours=1))
        st = ask.compute_stats([dup, real], timedelta(days=7), now)
        self.assertEqual((st["answered"]["n"], st["answered"]["median_s"]), (1, 7200))
        self.assertEqual(st["by_owner"]["w"]["n"], 1)

    def test_single_value(self):
        now = datetime(2026, 12, 9, tzinfo=timezone.utc)
        st = ask.compute_stats([self.rec(1, now - timedelta(hours=2), now - timedelta(hours=1))],
                               timedelta(days=7), now)
        self.assertEqual((st["answered"]["median_s"], st["answered"]["p90_s"]), (3600, 3600))


class LabelParents(Env):
    def test_plan_is_dry_by_default(self):
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "manager"}},
            {"address": "t2", "labels": {"session": "pm f", "herdr.space": "s1"}},
            {"address": "t3", "labels": {"session": "w1", "herdr.space": "s1"}},
            {"address": "t4", "labels": {"session": "solo", "herdr.space": "s2"}},
            {"address": "t5", "labels": {"session": "ok", "parent": "pm f"}},
        ])
        out = self.run_ask("--core", "test-a", "label-parents").stdout
        self.assertIn('pm f', out)
        self.assertRegex(out, r't2\s+pm f\s+parent="manager"')
        self.assertRegex(out, r't3\s+w1\s+parent="pm f"')
        self.assertRegex(out, r't4\s+solo\s+parent="manager"')
        self.assertNotIn("t5", out)
        self.assertIn("dry run", out)
        self.assertFalse(any(" label " in c for c in self.hc_calls()))

    def setup_two(self):
        self.core("test-a", [
            {"address": "t2", "labels": {"session": "pm f", "herdr.space": "s1", "claude_session": "u2"}},
            {"address": "t3", "labels": {"session": "w1", "herdr.space": "s1", "claude_session": "u3"}},
        ])

    def test_apply_labels(self):
        self.setup_two()
        self.run_ask("--core", "test-a", "label-parents", "--apply")
        self.assertEqual(self.labels("test-a", "t2")["parent"], "manager")
        self.assertEqual(self.labels("test-a", "t3")["parent"], "pm f")

    def test_apply_failure_exits_nonzero(self):
        self.setup_two()
        p = self.run_ask("--core", "test-a", "label-parents", "--apply",
                         env={"FAKE_HC_FAIL_LABEL": "1"}, check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("label failed: refused", p.stderr)
        self.assertIn("2 failed", p.stdout)

    def apply_with(self, on_recheck):
        """Run --apply in-process; on_recheck(address) runs before each re-read after the scan."""
        real_get, seen = ask.Herdr.get, {}

        def get(hz, address):
            seen[address] = seen.get(address, 0) + 1
            if seen[address] > 1:
                hit = on_recheck(address)
                if hit is not None:
                    return hit
            return real_get(hz, address)

        import io
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(ask.Herdr, "get", get), mock.patch("sys.stdout", out), \
                mock.patch("sys.stderr", err):
            code = ask.main(["--core", "test-a", "label-parents", "--apply"])
        return code, out.getvalue(), err.getvalue()

    def test_apply_unreadable_terminal_counts_as_failed(self):
        self.setup_two()
        code, out, err = self.apply_with(lambda address: False)  # get fails, ls still lists it
        self.assertEqual(code, 1)
        self.assertIn("t2: could not re-read it", err)
        self.assertIn("2 failed", out)
        self.assertNotIn("parent", self.labels("test-a", "t2"))

    def test_apply_skips_terminal_gone_after_scan(self):
        self.setup_two()

        def drop_t3(address):
            if address == "t3":
                path = self.hcdir / "test-a.json"
                terms = [t for t in json.loads(path.read_text()) if t["address"] != "t3"]
                path.write_text(json.dumps(terms))
            return None

        code, out, _ = self.apply_with(drop_t3)
        self.assertEqual(code, 0)
        self.assertIn("t3: gone since the scan", out)
        self.assertEqual(self.labels("test-a", "t2")["parent"], "manager")

    def test_apply_keeps_parent_set_after_scan(self):
        self.setup_two()
        real_get, seen = ask.Herdr.get, {}

        def get(hz, address):
            got = real_get(hz, address)
            seen[address] = seen.get(address, 0) + 1
            if got and address == "t3" and seen[address] > 1:
                got["labels"] = {**got["labels"], "parent": "someone"}   # set meanwhile
            if got and address == "t2" and seen[address] > 1:
                got["labels"] = {**got["labels"], "claude_session": "new"}  # tab reused
            return got

        with mock.patch.object(ask.Herdr, "get", get), \
                mock.patch("sys.stdout", new_callable=lambda: __import__("io").StringIO()) as out:
            code = ask.main(["--core", "test-a", "label-parents", "--apply"])
        self.assertEqual(code, 0)
        self.assertIn("t2: changed since the scan", out.getvalue())
        self.assertIn("t3: changed since the scan", out.getvalue())
        self.assertNotIn("parent", self.labels("test-a", "t2"))
        self.assertNotIn("parent", self.labels("test-a", "t3"))


class AgentInput(unittest.TestCase):
    """bin/agent-input: a grey prompt suggestion is not a draft."""

    @classmethod
    def setUpClass(cls):
        path = str(ASK.parent / "agent-input")
        loader = importlib.machinery.SourceFileLoader("agent_input", path)
        spec = importlib.util.spec_from_loader("agent_input", loader)
        cls.ai = importlib.util.module_from_spec(spec)
        loader.exec_module(cls.ai)

    def box(self, inside: str, cursor: str = "") -> dict:
        rule = "\x1b[38;2;136;136;136m" + "─" * 20 + "\x1b[0m"
        paint = f"\x1b[H\x1b[2Jdone\r\n{rule}\r\n{inside}\r\n{rule}\r\n  status line{cursor}"
        return self.ai.classify(paint.encode())

    def test_suggestion_with_cursor_at_its_start(self):
        r = self.box("❯\xa0\x1b[0m\x1b[2mship it\x1b[0m", "\x1b[3;3H")
        self.assertEqual(r, {"box": True, "draft": "", "suggestion": "ship it"})

    def test_typed_draft(self):
        r = self.box("❯\xa0ship it", "\x1b[3;10H")
        self.assertEqual(r, {"box": True, "draft": "ship it", "suggestion": ""})

    def test_faint_text_with_cursor_elsewhere_is_a_draft(self):
        self.assertEqual(self.box("❯\xa0\x1b[2mship it\x1b[0m", "\x1b[3;10H")["draft"], "ship it")

    def test_mixed_typed_and_faint_is_a_draft(self):
        self.assertEqual(self.box("❯\xa0s\x1b[2mhip it\x1b[0m", "\x1b[3;3H")["draft"], "ship it")

    def test_color_numbers_are_not_faint(self):
        r = self.box("❯\xa0\x1b[38;2;2;2;2mship it\x1b[0m", "\x1b[3;3H")
        self.assertEqual(r["draft"], "ship it")

    def test_multiline_draft(self):
        r = self.box("❯\xa0line one\r\n  line two", "\x1b[4;11H")
        self.assertEqual(r["draft"], "line one\n  line two")

    def test_empty_box_and_no_box(self):
        self.assertEqual(self.box("❯\xa0", "\x1b[3;3H"), {"box": True, "draft": "", "suggestion": ""})
        self.assertFalse(self.ai.classify(b"\x1b[H\x1b[2J Do you want to proceed?\r\n 1. Yes")["box"])



class AfterReboot(Env):
    """The core brings old tabs back as shells with their old labels; agents resume in new terminals."""

    W1 = {"session": "w1", "parent": "pm f", "claude_session": "u1"}
    PM = {"session": "pm f", "parent": "manager", "claude_session": "u3"}

    def setUp(self):
        super().setUp()
        self.core("test-a", [{"address": "t1", "labels": dict(self.W1)},
                             {"address": "t2", "labels": {"session": "w2", "parent": "pm f", "claude_session": "u2"}},
                             {"address": "t3", "labels": dict(self.PM)}])
        self.add("test-a", "w1 ask", env=self.term_env("test-a", "t1"))   # A1, owner.terminal t1
        self.add("test-a", "w2 ask", env=self.term_env("test-a", "t2"))   # A2
        self.add("test-a", "fixture", as_="w1", parent="pm f")            # A3: no claude_session

    def reboot(self, *extra):
        (self.hcdir / "test-a.json").write_text(json.dumps([
            {"address": "t1", "labels": dict(self.W1), "shell": True},      # stale shell, old labels
            {"address": "t3", "labels": dict(self.PM), "shell": True},
            {"address": "t9", "labels": dict(self.W1)},                     # w1 resumed here
            {"address": "t8", "labels": dict(self.PM)},
            *extra,
        ]))

    def live(self) -> dict:
        rows = json.loads(self.run_ask("--core", "test-a", "list", "--all", "--json").stdout)
        return {r["id"]: r["live"] for r in rows}

    def test_agent_in_new_terminal_is_live(self):
        self.reboot()
        self.assertEqual(self.live(), {"A1": True, "A2": False, "A3": True})
        self.assertNotIn("(gone)", self.run_ask("--core", "test-a", "show", "A1").stdout)
        self.assertNotIn("w1 (gone)", self.run_ask("--core", "test-a", "list", "--all").stdout)

    def test_stale_shell_alone_is_not_live(self):
        (self.hcdir / "test-a.json").write_text(json.dumps([
            {"address": "t1", "labels": dict(self.W1), "shell": True},
            {"address": "t2", "labels": {"session": "w1"}, "shell": True}]))
        self.assertEqual(self.live(), {"A1": False, "A2": False, "A3": False})

    def test_two_claudes_of_one_session_are_not_uniquely_live(self):
        self.reboot({"address": "t7", "labels": dict(self.W1)})
        self.assertEqual(self.live()["A1"], False)

    def test_guard_ignores_stale_shells(self):
        self.reboot({"address": "t6", "labels": {"session": "w2", "parent": "pm f", "claude_session": "u2"}})
        # Coordinator now in t8; its stale shell t3 carries the same session name.
        self.run_ask("--core", "test-a", "close", "A1", env=self.term_env("test-a", "t8"))
        # The owner, resumed in t9, still owns its ask.
        self.run_ask("--core", "test-a", "answer", "A3", "--text", "x", env=self.term_env("test-a", "t9"))
        p = self.run_ask("--core", "test-a", "close", "A2", env=self.term_env("test-a", "t9"), check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("A2 belongs to w2", p.stderr)

    def test_stale_parent_label_does_not_move_subtree(self):
        # A stale shell that remembers an outdated parent, listed after the live agent.
        self.reboot({"address": "t5", "labels": dict(self.W1, parent="pm old"), "shell": True})
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "pm f"), ["A1", "A2", "A3"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "pm old"), [])


class OwnerByUuid(Env):
    def test_namesake_does_not_move_record_between_subtrees(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w1", "parent": "pm f", "claude_session": "u1"}}])
        self.add("test-a", "old", env=self.term_env("test-a", "t1"))
        # w1 is gone; a different Claude now uses the name under another coordinator.
        (self.hcdir / "test-a.json").write_text(json.dumps(
            [{"address": "t5", "labels": {"session": "w1", "parent": "pm g", "claude_session": "u9"}}]))
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "pm f"), ["A1"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "pm g"), [])

    def test_guard_follows_live_parent_of_owner_without_uuid(self):
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "w1", "parent": "pm new"}},
            {"address": "t2", "labels": {"session": "pm old", "claude_session": "u2"}},
            {"address": "t3", "labels": {"session": "pm new", "claude_session": "u3"}},
        ])
        self.add("test-a", "fixture", as_="w1", parent="pm old")   # no claude_session
        p = self.run_ask("--core", "test-a", "close", "A1", env=self.term_env("test-a", "t2"), check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("A1 belongs to w1", p.stderr)
        self.run_ask("--core", "test-a", "close", "A1", env=self.term_env("test-a", "t3"))

    def test_one_match_with_unread_terminal_is_unknown(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w1", "claude_session": "u1"}},
                             {"address": "t2", "labels": {"session": "other"}}])
        self.add("test-a", "x", env=self.term_env("test-a", "t1"))
        rows = json.loads(self.run_ask("--core", "test-a", "list", "--all", "--json",
                                       env={"FAKE_HC_SLOW": "t2"}).stdout)
        self.assertEqual(rows[0]["live"], None)
        rows = json.loads(self.run_ask("--core", "test-a", "list", "--all", "--json").stdout)
        self.assertEqual(rows[0]["live"], True)


class MuteMany(Env):
    def setUp(self):
        super().setUp()
        self.core("test-a", [{"address": "t1", "labels": {"session": "w1", "parent": "pm f", "claude_session": "u1"}},
                             {"address": "t2", "labels": {"session": "w2", "parent": "pm f", "claude_session": "u2"}}])
        for tid in ("t1", "t2", "t1", "t1"):
            self.add("test-a", "x", env=self.term_env("test-a", tid))   # A1 w1, A2 w2, A3 w1, A4 w1
        self.run_ask("--core", "test-a", "close", "A3", "--by", "panel")
        self.run_ask("--core", "test-a", "mute", "A4", "--by", "panel")

    def muted(self) -> list[str]:
        rows = json.loads(self.run_ask("--core", "test-a", "list", "--all", "--status", "all", "--muted",
                                       "--json").stdout)
        return [r["id"] for r in rows if r.get("muted_at")]

    def test_panel_mutes_many_and_reports_each(self):
        p = self.run_ask("--core", "test-a", "mute", "A1", "A4", "A99", "2", "A1", "--by", "panel", "--json",
                         check=False)
        self.assertEqual(p.returncode, 1)
        res = json.loads(p.stdout)
        self.assertEqual([(r["id"], r["ok"], r.get("result")) for r in res],
                         [("A1", True, "muted"), ("A4", True, "already muted"), ("A99", False, None),
                          ("A2", True, "muted")])
        self.assertIn("no such ask", res[2]["error"])
        self.assertEqual(self.muted(), ["A1", "A2", "A4"])
        p = self.run_ask("--core", "test-a", "unmute", "A1", "A2", "A4", "--by", "panel")
        self.assertEqual(p.stdout.split("\n")[:3], ["A1 unmuted", "A2 unmuted", "A4 unmuted"])
        self.assertEqual(self.run_ask("--core", "test-a", "unmute", "A1", "--by", "panel").stdout.strip(),
                         "A1 already unmuted")
        self.assertEqual(self.muted(), [])

    def test_refusals_do_not_stop_the_rest(self):
        p = self.run_ask("--core", "test-a", "mute", "A1", "A2", "A3", "X", env=self.term_env("test-a", "t1"),
                         check=False)
        self.assertEqual(p.returncode, 1)
        self.assertEqual(p.stdout.strip(), "A1 muted")
        err = p.stderr.strip().splitlines()
        self.assertEqual(len(err), 3)
        self.assertIn("A2 belongs to w2", err[0])
        self.assertIn("A3 is already closed", err[1])
        self.assertIn("bad ask id", err[2])
        self.assertEqual(self.muted(), ["A1", "A4"])

    def test_all_ok_exits_zero(self):
        p = self.run_ask("--core", "test-a", "mute", "A1", "A4", env=self.term_env("test-a", "t1"))
        self.assertEqual(p.stdout.split(), ["A1", "muted", "A4", "already", "muted"])


class Orphans(Env):
    """A worker started without a `parent` label: its space's `pm …` Claude stands in as the parent."""

    S = {"herdr.space": "sp1"}
    PM = {"session": "pm f", "parent": "manager", "claude_session": "u3", **S}

    def hc(self, *terms):
        (self.hcdir / "test-a.json").write_text(json.dumps(list(terms)))

    def parent_of(self, rid):
        return json.loads(self.run_ask("--core", "test-a", "show", rid, "--json").stdout)["parent"]

    def test_add_without_parent_label_takes_space_coordinator(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w1", "claude_session": "u1", **self.S}},
                             {"address": "t3", "labels": dict(self.PM)},
                             {"address": "t4", "labels": {"session": "pm g", "herdr.space": "sp2"}}])
        self.add("test-a", "x", env=self.term_env("test-a", "t1"))
        self.assertEqual(self.parent_of("A1"), "pm f")
        self.add("test-a", "own", env=self.term_env("test-a", "t4"))   # a coordinator is not its own parent
        self.assertIsNone(self.parent_of("A2"))

    def test_no_or_several_coordinators_leave_parent_empty(self):
        w1 = {"address": "t1", "labels": {"session": "w1", "claude_session": "u1", **self.S}}
        self.core("test-a", [w1, {"address": "t3", "labels": dict(self.PM)},
                             {"address": "t5", "labels": {"session": "pm h", **self.S}}])
        self.add("test-a", "x", env=self.term_env("test-a", "t1"))
        self.assertIsNone(self.parent_of("A1"))
        self.hc(w1, {"address": "t3", "labels": dict(self.PM), "shell": True})   # only a stale shell
        self.add("test-a", "y", env=self.term_env("test-a", "t1"))
        self.assertIsNone(self.parent_of("A2"))

    def test_orphan_record_joins_coordinator_subtree(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "w1", "claude_session": "u1", **self.S}}])
        self.add("test-a", "orphan", env=self.term_env("test-a", "t1"))
        self.assertIsNone(self.parent_of("A1"))
        # The worker is gone; its space now has a coordinator.
        self.hc({"address": "t3", "labels": dict(self.PM)},
                {"address": "t4", "labels": {"session": "pm g", "parent": "manager", **{"herdr.space": "sp2"}}})
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "pm f"), ["A1"])
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "pm g"), [])
        self.assertEqual(self.ids("--core", "test-a", "list", "--subtree", "manager"), ["A1"])
        p = self.run_ask("--core", "test-a", "close", "A1", env=self.term_env("test-a", "t4"), check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("A1 belongs to w1", p.stderr)
        self.run_ask("--core", "test-a", "close", "A1", env=self.term_env("test-a", "t3"))
        self.assertIsNone(self.parent_of("A1"))   # stored data is not rewritten


class Rotation(Env):
    """Numbers go round 1..999; a closed ask gives its number up to the archive."""

    def setUp(self):
        super().setUp()
        self.d = self.data / "test-a"

    def seq(self, n):
        (self.d / "seq").write_text(f"{n}\n")

    def show(self, rid):
        return json.loads(self.run_ask("--core", "test-a", "show", rid, "--json").stdout)

    def test_after_999_comes_1_and_closed_record_goes_to_archive(self):
        self.add("test-a", "first", as_="w")                       # A1
        self.run_ask("--core", "test-a", "close", "A1")
        self.seq(998)
        self.add("test-a", "x", as_="w")
        self.assertEqual(self.show("A999")["title"], "x")
        self.add("test-a", "round", as_="w")
        self.assertEqual(self.show("A1")["title"], "round")
        self.assertEqual((self.d / "seq").read_text().strip(), "1")
        arch = list((self.d / "asks" / "archive").glob("A1-*.json"))
        self.assertEqual(len(arch), 1)
        self.assertEqual(json.loads(arch[0].read_text())["title"], "first")
        self.assertEqual(self.ids("--core", "test-a", "list", "--all", "--status", "all"), ["A1", "A999"])
        st = json.loads(self.run_ask("--core", "test-a", "stats", "--json").stdout)
        self.assertEqual(st["created"], 3)

    def test_open_or_answered_number_goes_to_archive_too(self):
        self.add("test-a", "open", as_="w")                        # A1
        self.add("test-a", "answered", as_="w")                    # A2
        self.run_ask("--core", "test-a", "answer", "A2", "--text", "y")
        self.seq(999)
        self.add("test-a", "new", as_="w")
        self.add("test-a", "newer", as_="w")
        self.assertEqual(self.show("A1")["title"], "new")
        self.assertEqual(self.show("A2")["title"], "newer")
        titles = sorted(json.loads(f.read_text())["title"] for f in (self.d / "asks" / "archive").iterdir())
        self.assertEqual(titles, ["answered", "open"])

    def test_unreadable_record_is_skipped_not_overwritten(self):
        self.add("test-a", "x", as_="w")
        (self.d / "asks" / "A2.json").write_text("{broken")
        self.add("test-a", "y", as_="w")
        self.assertEqual((self.d / "asks" / "A2.json").read_text(), "{broken")
        self.assertEqual(self.show("A3")["title"], "y")

    def test_all_numbers_open_still_gets_a_number(self):
        tpl = json.loads(self.run_ask("--core", "test-a", "add", "--kind", "question", "--title", "t",
                                      "--details", "d", "--as", "w", "--json").stdout)
        for n in range(1, 1000):
            (self.d / "asks" / f"A{n}.json").write_text(json.dumps(dict(tpl, id=f"A{n}")))
        self.seq(999)
        self.add("test-a", "fresh", as_="w")
        self.assertEqual(self.show("A1")["title"], "fresh")

if __name__ == "__main__":
    unittest.main(verbosity=1)
