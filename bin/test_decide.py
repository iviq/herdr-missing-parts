#!/usr/bin/env python3
"""Tests for bin/decide: run with `python3 bin/test_decide.py`. Reuses test_ask's temp dirs and fake hc."""
from __future__ import annotations

import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

BIN = Path(__file__).resolve().parent
DECIDE = BIN / "decide"


# The hierarchy these tests use; a machine's own config must not leak in.
_CFG = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
_CFG.write('{"person": "Ana", "root_session": "manager", "lead_prefix": "pm "}')
_CFG.close()
os.environ["HERDR_MISSING_PARTS_CONFIG"] = _CFG.name

def load(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


decide = load("decide_mod", DECIDE)
Env = load("test_ask_mod", BIN / "test_ask.py").Env


class DEnv(Env):
    def run_decide(self, *args, env=None, check=True) -> subprocess.CompletedProcess:
        p = subprocess.run([sys.executable, str(DECIDE), *args], env={**self.env, **(env or {})},
                           capture_output=True, text=True)
        if check and p.returncode:
            self.fail(f"decide {args} failed: {p.stderr}")
        return p

    def log(self, core, title, as_=None, parent=None, env=None, rollback="git revert", extra=()):
        args = ["--core", core, "add", "--title", title, "--decided", "d", "--why", "w",
                "--rollback", rollback, *extra]
        if as_:
            args += ["--as", as_]
        if parent:
            args += ["--parent", parent]
        return self.run_decide(*args, env=env).stdout.strip()

    def rec(self, core, rec_id) -> dict:
        return json.loads(self.run_decide("--core", core, "show", rec_id, "--json").stdout)

    def dids(self, *args, env=None) -> list[str]:
        return [r["id"] for r in json.loads(self.run_decide(*args, "--json", env=env).stdout)]

    def panel(self, core, action, rec_id, via, check=True):
        return self.run_decide("--core", core, action, rec_id, "--via", via, check=check)


SCHEMA = {"id", "core", "title", "decided", "why", "rejected", "touches", "rollback", "irreversible",
          "supersedes", "owner", "parent", "status", "created_at", "muted_at", "explain_requested_at",
          "rejected_at", "reverted_at", "revert_note"}


class Storage(DEnv):
    def test_record_schema_and_layout(self):
        self.core("test-a", [{"address": "t1", "labels": {
            "session": "w1", "parent": "pm f", "claude_session": "u1", "herdr.space": "sp",
            "herdr.tab": "tb", "where": "feat / w1"}}])
        rid = self.log("test-a", "pick files", env=self.term_env("test-a", "t1"),
                       extra=["--rejected", "sqlite — dependency", "--rejected", "one file — locking",
                              "--touch", "bin/ask"])
        self.assertEqual(rid, "D1")
        path = self.data / "test-a" / "decisions" / "D1.json"
        self.assertEqual((self.data / "test-a" / "decisions" / "seq").read_text().strip(), "1")
        r = json.loads(path.read_text())
        self.assertEqual(set(r), SCHEMA)
        self.assertEqual(r["owner"], {"session": "w1", "claude_session": "u1", "terminal": "t1",
                                      "space": "sp", "tab": "tb", "where": "feat / w1"})
        self.assertEqual((r["parent"], r["status"], r["irreversible"]), ("pm f", "logged", False))
        self.assertEqual(r["rejected"], ["sqlite — dependency", "one file — locking"])
        self.assertEqual(r["touches"], ["bin/ask"])
        shown = self.rec("test-a", "D1")
        self.assertEqual(set(shown), SCHEMA | {"live"})
        self.assertTrue(shown["live"])

    def test_counters_separate_from_asks(self):
        self.run_ask("--core", "test-a", "add", "--kind", "question", "--title", "q", "--details", "d",
                     "--as", "w")
        self.assertEqual(self.log("test-a", "x", as_="w"), "D1")
        self.assertEqual(self.ids("--core", "test-a", "list", "--all"), ["A1"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1"])

    def test_concurrent_adds_get_unique_sequential_ids(self):
        code = ("import sys; sys.argv=['decide']; "
                "from importlib.machinery import SourceFileLoader as L; "
                f"m=L('d', {str(DECIDE)!r}).load_module(); "
                "[m.main(['--core','test-a','add','--title',f't{i}','--decided','d','--why','w',"
                "'--rollback','r','--as','w']) for i in range(25)]")
        procs = [subprocess.Popen([sys.executable, "-c", code], env=self.env,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                 for _ in range(2)]
        got = sum((p.communicate()[0].split() for p in procs), [])
        self.assertTrue(all(p.returncode == 0 for p in procs))
        self.assertEqual(sorted(got, key=lambda s: int(s[1:])), [f"D{i}" for i in range(1, 51)])

    def test_failed_replace_keeps_old_file(self):
        self.log("test-a", "x", as_="w")
        path = self.data / "test-a" / "decisions" / "D1.json"
        before = path.read_text()
        with mock.patch.object(decide.os if hasattr(decide, "os") else __import__("os"), "replace",
                               side_effect=OSError("disk")), \
                mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual(decide.main(["--core", "test-a", "reject", "D1", "--via", "panel-reject"]), 1)
        self.assertEqual(path.read_text(), before)
        self.assertEqual([p.name for p in path.parent.iterdir() if p.name.startswith(".")], [])

    def test_unwritable_store_fails_with_one_line(self):
        self.log("test-a", "x", as_="w")
        d = self.data / "test-a" / "decisions"
        d.chmod(0o555)
        try:
            p = self.panel("test-a", "reject", "D1", "panel-reject", check=False)
            self.assertEqual(p.returncode, 1)
            self.assertNotIn("Traceback", p.stderr)
            self.assertTrue(p.stderr.startswith("decide: ") and p.stderr.count("\n") == 1, p.stderr)
        finally:
            d.chmod(0o755)

    def test_malformed_records_skipped(self):
        self.log("test-a", "good", as_="w")
        d = self.data / "test-a" / "decisions"
        base = json.loads((d / "D1.json").read_text())
        bad = {"D2": dict(base, id="D2", rejected="x"), "D3": dict(base, id="D3", irreversible="yes"),
               "D4": dict(base, id="D4", status="open"), "D5": dict(base, id="D5", rejected_at=""),
               "D6": "[]"}
        for k, v in bad.items():
            (d / f"{k}.json").write_text(v if isinstance(v, str) else json.dumps(v))
        p = self.run_decide("--core", "test-a", "list", "--all", "--status", "all", "--json")
        self.assertEqual([r["id"] for r in json.loads(p.stdout)], ["D1"])
        self.assertEqual(p.stderr.count("decide: skipping"), 5)
        self.assertEqual(self.log("test-a", "next", as_="w"), "D7")


class Isolation(DEnv):
    def test_cores_do_not_mix(self):
        self.log("test-a", "a", as_="w")
        self.log("test-b", "b", as_="w")
        self.log("test-b", "b2", as_="w")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1"])
        self.assertEqual(self.dids("--core", "test-b", "list", "--all"), ["D1", "D2"])
        sock_b = {"HC_TERMINAL_SOCKET": "/x/herdr-core/test-b/test-b.sock"}
        rows = json.loads(self.run_decide("list", "--all", "--json", env=sock_b).stdout)
        self.assertEqual([r["title"] for r in rows], ["b", "b2"])

    def test_terminal_of_other_core_is_never_owner(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "stranger"}}])
        self.core("test-b", [{"address": "t1", "labels": {"session": "me"}}])
        env = {**self.term_env("test-b", "t1"), "HC_SESSION": "test-a"}
        p = self.run_decide("add", "--title", "x", "--decided", "d", "--why", "w", "--rollback", "r",
                            env=env, check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("belongs to core test-b, not test-a", p.stderr)
        self.assertFalse((self.data / "test-a" / "decisions" / "D1.json").exists())


class Add(DEnv):
    def test_rollback_is_required_and_parsed(self):
        p = self.run_decide("--core", "test-a", "add", "--title", "x", "--decided", "d", "--why", "w",
                            "--as", "w", check=False)
        self.assertEqual(p.returncode, 2)
        self.assertIn("--rollback", p.stderr)
        self.log("test-a", "gone", as_="w", rollback="Irreversible:  deleted the branch")
        self.assertTrue(self.rec("test-a", "D1")["irreversible"])
        for bad in ("irreversible:", "irreversible:   ", "  "):
            p = self.run_decide("--core", "test-a", "add", "--title", "x", "--decided", "d", "--why", "w",
                                "--rollback", bad, "--as", "w", check=False)
            self.assertEqual(p.returncode, 1, bad)
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1"])

    def test_help_states_when_to_log(self):
        for args in (["--help"], ["add", "--help"]):
            out = self.run_decide(*args).stdout
            self.assertIn("when to log", out)
            self.assertIn("WITHOUT Ana", out)
            self.assertIn("irreversible", out)


class Supersede(DEnv):
    def setUp(self):
        super().setUp()
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "w1", "parent": "pm f", "claude_session": "u1"}},
            {"address": "t2", "labels": {"session": "w2", "parent": "pm f", "claude_session": "u2"}},
            {"address": "t3", "labels": {"session": "pm f", "parent": "manager", "claude_session": "u3"}},
        ])
        self.log("test-a", "v1", env=self.term_env("test-a", "t1"))

    def test_owner_supersedes(self):
        self.log("test-a", "v2", env=self.term_env("test-a", "t1"), extra=["--supersedes", "1"])
        self.assertEqual(self.rec("test-a", "D1")["status"], "superseded")
        self.assertEqual(self.rec("test-a", "D2")["supersedes"], "D1")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D2"])

    def test_coordinator_may_supersede_workers_decision(self):
        self.log("test-a", "v2", env=self.term_env("test-a", "t3"), extra=["--supersedes", "D1"])
        self.assertEqual(self.rec("test-a", "D1")["status"], "superseded")

    def test_sibling_may_not_and_nothing_is_written(self):
        p = self.run_decide("--core", "test-a", "add", "--title", "v2", "--decided", "d", "--why", "w",
                            "--rollback", "r", "--supersedes", "D1", env=self.term_env("test-a", "t2"),
                            check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("D1 belongs to w1", p.stderr)
        self.assertEqual(self.rec("test-a", "D1")["status"], "logged")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all", "--status", "all"), ["D1"])

    def test_only_logged_can_be_superseded(self):
        self.panel("test-a", "reject", "D1", "panel-reject")
        p = self.run_decide("--core", "test-a", "add", "--title", "v2", "--decided", "d", "--why", "w",
                            "--rollback", "r", "--supersedes", "D1", env=self.term_env("test-a", "t1"),
                            check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("D1 is rejected", p.stderr)
        self.assertEqual(self.dids("--core", "test-a", "list", "--all", "--status", "all"), ["D1"])

    def test_missing_target(self):
        p = self.run_decide("--core", "test-a", "add", "--title", "v2", "--decided", "d", "--why", "w",
                            "--rollback", "r", "--supersedes", "D9", "--as", "w1", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("D9: no such decision in core test-a", p.stderr)


class Transitions(DEnv):
    def setUp(self):
        super().setUp()
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "w1", "parent": "pm f", "claude_session": "u1"}},
            {"address": "t2", "labels": {"session": "w2", "parent": "pm f", "claude_session": "u2"}},
            {"address": "t3", "labels": {"session": "pm f", "parent": "manager", "claude_session": "u3"}},
            {"address": "t4", "labels": {"session": "manager", "claude_session": "u4"}},
        ])
        for _ in range(3):
            self.log("test-a", "x", env=self.term_env("test-a", "t1"))

    def reverted(self, rec_id, tid, check=True):
        return self.run_decide("--core", "test-a", "reverted", rec_id, "--text", "undid it",
                               env=self.term_env("test-a", tid), check=check)

    def test_reject_then_reverted(self):
        self.assertEqual(self.panel("test-a", "reject", "D1", "panel-reject").stdout.strip(), "D1 rejected")
        r = self.rec("test-a", "D1")
        self.assertEqual(r["status"], "rejected")
        self.assertIsNotNone(r["rejected_at"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D2", "D3"])
        self.assertIn("rolling back", self.run_decide("--core", "test-a", "list", "--all").stdout)
        again = self.panel("test-a", "reject", "D1", "panel-reject")
        self.assertEqual((again.returncode, again.stdout.strip()), (0, "D1 already rejected"))
        self.assertEqual(self.rec("test-a", "D1")["rejected_at"], r["rejected_at"])
        self.reverted("D1", "t1")
        r = self.rec("test-a", "D1")
        self.assertEqual((r["status"], r["revert_note"]), ("reverted", "undid it"))
        self.assertEqual(self.reverted("D1", "t1").stdout.strip(), "D1 already reverted")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D2", "D3"])

    def test_invalid_transitions(self):
        p = self.reverted("D2", "t1", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("only a rejected decision can be reverted", p.stderr)
        self.panel("test-a", "reject", "D1", "panel-reject")
        self.reverted("D1", "t1")
        p = self.panel("test-a", "reject", "D1", "panel-reject", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("D1 is reverted", p.stderr)
        self.log("test-a", "y", env=self.term_env("test-a", "t1"), extra=["--supersedes", "D2"])
        p = self.panel("test-a", "reject", "D2", "panel-reject", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("D2 is superseded", p.stderr)

    def test_reverted_guard(self):
        for d in ("D1", "D2", "D3"):
            self.panel("test-a", "reject", d, "panel-reject")
        p = self.reverted("D1", "t2", check=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("D1 belongs to w1", p.stderr)
        self.assertEqual(self.rec("test-a", "D1")["status"], "rejected")
        self.reverted("D2", "t3")  # coordinator
        self.reverted("D3", "t4")  # manager
        self.assertEqual([self.rec("test-a", d)["status"] for d in ("D2", "D3")], ["reverted"] * 2)

    def test_panel_flags_refused_inside_agent_terminal(self):
        for action, via in (("reject", "panel-reject"), ("explain", "panel-explain"),
                            ("mute", "panel"), ("unmute", "panel")):
            p = self.run_decide("--core", "test-a", action, "D1", "--via", via,
                                env=self.term_env("test-a", "t4"), check=False)
            self.assertEqual(p.returncode, 1, action)
            self.assertIn("panel flags are not for agent terminals", p.stderr)
        self.assertEqual(self.rec("test-a", "D1")["status"], "logged")
        p = self.run_decide("--core", "test-a", "reject", "D1", "--via", "panel", check=False)
        self.assertEqual(p.returncode, 2)

    def test_explain_and_mute(self):
        self.assertEqual(self.panel("test-a", "explain", "D1", "panel-explain").stdout.strip(),
                         "D1 explain requested")
        first = self.rec("test-a", "D1")["explain_requested_at"]
        self.assertIn("already asked to explain", self.panel("test-a", "explain", "D1", "panel-explain").stdout)
        self.assertEqual(self.rec("test-a", "D1")["explain_requested_at"], first)
        self.assertEqual(self.rec("test-a", "D1")["status"], "logged")
        self.panel("test-a", "mute", "D2", "panel")
        self.assertEqual(self.panel("test-a", "mute", "D2", "panel").stdout.strip(), "D2 already muted")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D3"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all", "--muted"), ["D1", "D2", "D3"])
        self.panel("test-a", "unmute", "D2", "panel")
        self.assertEqual(self.panel("test-a", "unmute", "D2", "panel").stdout.strip(), "D2 already unmuted")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D2", "D3"])


class Scope(DEnv):
    def setUp(self):
        super().setUp()
        self.core("test-a", [
            {"address": "t1", "labels": {"session": "manager"}},
            {"address": "t2", "labels": {"session": "pm f", "parent": "manager"}},
            {"address": "t3", "labels": {"session": "w1", "parent": "pm f"}},
            {"address": "t4", "labels": {"session": "pm g", "parent": "manager"}},
        ])
        self.log("test-a", "pf", as_="pm f", parent="manager")   # D1
        self.log("test-a", "w1", as_="w1", parent="pm f")        # D2
        self.log("test-a", "g", as_="pm g", parent="manager")    # D3
        self.log("test-a", "gone", as_="gone w", parent="pm f")  # D4: stored parent only

    def test_own_subtree_all(self):
        self.assertEqual(self.dids("--core", "test-a", "list", env=self.term_env("test-a", "t3")), ["D2"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--subtree", "pm f"), ["D1", "D2", "D4"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--subtree",
                                   env=self.term_env("test-a", "t2")), ["D1", "D2", "D4"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--subtree", "manager"),
                         ["D1", "D2", "D3", "D4"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D2", "D3", "D4"])

    def test_status_filters(self):
        self.panel("test-a", "reject", "D1", "panel-reject")
        self.panel("test-a", "reject", "D2", "panel-reject")
        self.run_decide("--core", "test-a", "reverted", "D2", "--text", "t")
        self.panel("test-a", "mute", "D3", "panel")
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D4"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all", "--status", "all"), ["D1", "D2", "D4"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all", "--status", "all", "--muted"),
                         ["D1", "D2", "D3", "D4"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all", "--status", "reverted"), ["D2"])


class Stats(unittest.TestCase):
    def rec(self, i, owner, status="logged", muted=False, explain=False, days=1):
        now = datetime(2026, 12, 10, 12, tzinfo=timezone.utc)
        t = (now - timedelta(days=days)).isoformat().replace("+00:00", "Z")
        return {"id": f"D{i}", "title": f"t{i}", "owner": {"session": owner}, "status": status,
                "created_at": t, "muted_at": t if muted else None,
                "explain_requested_at": t if explain else None,
                "rejected_at": t if status in ("rejected", "reverted") else None,
                "irreversible": i == 1}

    def test_shares(self):
        now = datetime(2026, 12, 10, 12, tzinfo=timezone.utc)
        recs = [self.rec(1, "a", "rejected"), self.rec(2, "a", "reverted"), self.rec(3, "a", muted=True),
                self.rec(4, "a", explain=True), self.rec(5, "b", "superseded"), self.rec(6, "b", muted=True),
                self.rec(7, "b", days=30)]
        st = decide.compute_stats(recs, timedelta(days=7), now)
        t = st["total"]
        self.assertEqual(t["n"], 6)
        self.assertEqual(t["by_status"], {"logged": 3, "rejected": 1, "reverted": 1, "superseded": 1})
        self.assertAlmostEqual(t["share_rejected"], 2 / 6)
        self.assertAlmostEqual(t["share_ignored"], 2 / 6)
        self.assertEqual((t["explain_requested"], t["irreversible"]), (1, 1))
        self.assertAlmostEqual(st["by_owner"]["a"]["share_rejected"], 0.5)
        self.assertAlmostEqual(st["by_owner"]["b"]["share_ignored"], 0.5)
        self.assertEqual([x["id"] for x in st["awaiting_revert"]], ["D1"])
        empty = decide.compute_stats([], timedelta(days=7), now)["total"]
        self.assertEqual((empty["n"], empty["share_rejected"]), (0, None))



class MuteMany(DEnv):
    def setUp(self):
        super().setUp()
        for _ in range(3):
            self.log("test-a", "x", as_="w")
        self.panel("test-a", "mute", "D2", "panel")

    def test_mute_many(self):
        p = self.run_decide("--core", "test-a", "mute", "D1", "D2", "D9", "D3", "--via", "panel", "--json",
                            check=False)
        self.assertEqual(p.returncode, 1)
        res = json.loads(p.stdout)
        self.assertEqual([(r["id"], r["ok"], r.get("result")) for r in res],
                         [("D1", True, "muted"), ("D2", True, "already muted"), ("D9", False, None),
                          ("D3", True, "muted")])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), [])
        p = self.run_decide("--core", "test-a", "unmute", "D1", "D2", "D3", "--via", "panel")
        self.assertEqual(p.stdout.split("\n")[:3], ["D1 unmuted", "D2 unmuted", "D3 unmuted"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D2", "D3"])

    def test_panel_flag_refused_for_every_id_in_agent_terminal(self):
        self.core("test-a", [{"address": "t1", "labels": {"session": "manager"}}])
        p = self.run_decide("--core", "test-a", "mute", "D1", "D3", "--via", "panel",
                            env=self.term_env("test-a", "t1"), check=False)
        self.assertEqual(p.returncode, 1)
        self.assertEqual(p.stderr.count("panel flags are not for agent terminals"), 2)
        self.assertEqual(self.dids("--core", "test-a", "list", "--all"), ["D1", "D3"])


class Orphans(DEnv):
    def test_orphan_decision_joins_space_coordinator(self):
        sp = {"herdr.space": "sp1"}
        self.core("test-a", [{"address": "t1", "labels": {"session": "w1", "claude_session": "u1", **sp}}])
        self.log("test-a", "orphan", env=self.term_env("test-a", "t1"))
        self.assertIsNone(self.rec("test-a", "D1")["parent"])
        (self.hcdir / "test-a.json").write_text(json.dumps(
            [{"address": "t3", "labels": {"session": "pm f", "parent": "manager", **sp}}]))
        self.assertEqual(self.dids("--core", "test-a", "list", "--subtree", "pm f"), ["D1"])
        self.assertEqual(self.dids("--core", "test-a", "list", "--subtree", "pm g"), [])
        # The coordinator may supersede its orphaned worker's decision.
        self.log("test-a", "better", env=self.term_env("test-a", "t3"), extra=("--supersedes", "D1"))
        self.assertEqual(self.rec("test-a", "D1")["status"], "superseded")


class Rotation(DEnv):
    def setUp(self):
        super().setUp()
        self.d = self.data / "test-a" / "decisions"

    def age(self, rid, days):
        f = self.d / f"{rid}.json"
        r = json.loads(f.read_text())
        r["created_at"] = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat().replace("+00:00", "Z")
        f.write_text(json.dumps(r))

    def test_every_decision_gives_its_number_up(self):
        for title in ("fresh", "rejected", "reverted", "old", "dismissed", "old-rejected"):
            self.log("test-a", title, as_="w")
        self.panel("test-a", "reject", "D2", "panel-reject")
        self.panel("test-a", "reject", "D3", "panel-reject")
        self.run_decide("--core", "test-a", "reverted", "D3", "--text", "undone")
        self.age("D4", 31)
        self.panel("test-a", "mute", "D5", "panel")
        self.panel("test-a", "reject", "D6", "panel-reject")
        self.age("D6", 40)                                 # still waiting for its revert
        (self.d / "seq").write_text("999\n")
        for t in ("n1", "n2", "n3"):
            self.log("test-a", t, as_="w")
        titles = {r["id"]: r["title"] for r in json.loads(
            self.run_decide("--core", "test-a", "list", "--all", "--status", "all", "--muted", "--json").stdout)}
        # Plain circle: whatever holds the next number goes to the archive, whatever its status.
        self.assertEqual(titles, {"D1": "n1", "D2": "n2", "D3": "n3", "D4": "old", "D5": "dismissed",
                                  "D6": "old-rejected"})
        self.assertEqual(sorted(p.name.split("-")[0] for p in (self.d / "archive").iterdir()), ["D1", "D2", "D3"])

    def test_superseded_target_is_not_archived_under_its_own_successor(self):
        self.log("test-a", "target", as_="w")
        self.age("D1", 60)
        (self.d / "seq").write_text("999\n")
        self.log("test-a", "better", as_="w", extra=("--supersedes", "D1"))
        self.assertEqual(self.rec("test-a", "D1")["status"], "superseded")
        self.assertEqual(self.rec("test-a", "D2")["supersedes"], "D1")

if __name__ == "__main__":
    unittest.main(verbosity=1)
