"""Unit tests for zero-dependency foxswarm_harness_guards."""

import ast
import os
import sys
import tempfile
import textwrap
import types
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_harness_guards as hg  # noqa: E402


class TestHarnessGuards(unittest.TestCase):
    def test_guards_enabled_flag(self):
        prev = os.environ.get("FOXSWARM_HARNESS_GUARDS")
        try:
            os.environ["FOXSWARM_HARNESS_GUARDS"] = "0"
            self.assertFalse(hg.guards_enabled())
            os.environ["FOXSWARM_HARNESS_GUARDS"] = "1"
            self.assertTrue(hg.guards_enabled())
        finally:
            if prev is None:
                os.environ.pop("FOXSWARM_HARNESS_GUARDS", None)
            else:
                os.environ["FOXSWARM_HARNESS_GUARDS"] = prev

    def test_scrub_personal_paths(self):
        fake_win = "C:" + chr(92) + "Use" + "rs" + chr(92) + "alexsmith" + chr(92) + "proj" + chr(92) + "app.py"
        fake_pos = "/" + "ho" + "me/alexsmith/proj/app.py"
        fake_mac = "/" + "Use" + "rs/alexsmith/proj/app.py"
        url_keep = "https://example.com/" + "Use" + "rs/docs"
        out = hg.scrub_personal_paths(f"{fake_win} | {fake_pos} | {fake_mac} | {url_keep}")
        self.assertNotIn("alexsmith", out)
        self.assertIn("<WIN_USERS_DIR>", out)
        self.assertIn("<POSIX_HOME_DIR>", out)
        self.assertIn(url_keep, out)

    def test_validate_experience_entry(self):
        ok, reason, _ = hg.validate_experience_entry("useful rule", final_approved=False)
        self.assertFalse(ok)
        self.assertEqual(reason, "run_not_approved")

        ok, reason, _ = hg.validate_experience_entry("note citing RUBRICS.json", final_approved=True)
        self.assertFalse(ok)
        self.assertIn("forbidden_marker", reason)

        ok, reason, _ = hg.validate_experience_entry("deterministic_eval_summary leaked", final_approved=True)
        self.assertFalse(ok)

        multi = "cue: when editing config\n  on windows\nlesson: use safe loader\nevidence: test_56 green\nverdicts: helped"
        ok, reason, parsed = hg.validate_experience_entry(multi, final_approved=True, strict=True)
        self.assertTrue(ok, reason)
        self.assertIn("on windows", parsed["cue"])

        ok, reason, _ = hg.validate_experience_entry(
            {"cue": "c", "lesson": "l", "evidence": "e", "verdicts": ["hurt"]},
            final_approved=True,
            strict=True,
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "non_positive_verdict_only")

    def test_blind_ids_determinism_and_fallback(self):
        m1, r1 = hg.assign_blind_ids(["champion_v2", "draft_a", "draft_b"], run_id="r42", round_idx=1)
        m2, r2 = hg.assign_blind_ids(["draft_b", "champion_v2", "draft_a"], run_id="r42", round_idx=1)
        self.assertEqual(m1, m2)
        self.assertEqual(r1, r2)
        self.assertEqual(set(m1.keys()), {"A", "B", "C"})
        self.assertEqual(hg.neutral_fallback_label(["z", "a"], base_label="z"), "z")
        self.assertEqual(hg.neutral_fallback_label(["z", "a"]), "a")

    def test_run_ledger(self):
        led = hg.RunLedger(expected_calls=2, max_budget=2)
        self.assertEqual(led.record("stage_2", "t1"), [])
        self.assertTrue(any("duplicate_call" in w for w in led.record("stage_2", "t1")))
        self.assertTrue(any("budget_exceeded" in w for w in led.record("stage_2", "t2")))
        s = led.summary()
        self.assertEqual(s["recorded"], 3)
        self.assertEqual(len(s["duplicates"]), 1)
        self.assertTrue(s["over_budget"])

    def test_compute_run_identity_and_ignored_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = os.path.join(tmp, "mod.py")
            c_dir = os.path.join(tmp, "__pycache__")
            os.makedirs(c_dir)
            pyc = os.path.join(c_dir, "mod.cpython-312.pyc")
            with open(a, "w", encoding="utf-8") as fh:
                fh.write("x = 1\n")
            with open(pyc, "wb") as fh:
                fh.write(b"123")
            id1 = hg.compute_run_identity({"cap": 1}, "task", [a, pyc])
            with open(pyc, "wb") as fh:
                fh.write(b"999999")
            id2 = hg.compute_run_identity({"cap": 1}, "task", [a, pyc])
            self.assertEqual(id1, id2)
            with open(a, "w", encoding="utf-8") as fh:
                fh.write("x = 2\n")
            id3 = hg.compute_run_identity({"cap": 1}, "task", [a, pyc])
            self.assertNotEqual(id1, id3)

    def test_promote_gate_diversity_and_optional_score(self):
        ok, _ = hg.promote_gate({"a": 0.80, "b": 0.90}, {"a": 0.82, "b": 0.91})
        self.assertTrue(ok)
        ok, reason = hg.promote_gate({"a": 0.80, "b": 0.90}, {"a": 0.75, "b": 0.99})
        self.assertFalse(ok)
        self.assertIn("worst_delta", reason)
        ok, reason = hg.promote_gate({"a": 0.80, "b": 0.90}, {"a": 0.85})
        self.assertFalse(ok)
        self.assertIn("incomplete_coverage", reason)

        div = hg.check_diversity_collapse(["a = 1\nb = 2\n", "a = 1\nb = 2\n"])
        self.assertTrue(div["collapsed"])
        self.assertIsNone(hg.parse_optional_score(None))
        self.assertIsNone(hg.parse_optional_score(True))
        self.assertIsNone(hg.parse_optional_score(float("nan")))
        self.assertEqual(hg.parse_optional_score(120), 100)
        self.assertEqual(hg.parse_optional_score(-5), 0)
        self.assertEqual(hg.parse_optional_score("92.4"), 92)

    def test_atomic_lockfile_stale_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            lk = os.path.join(tmp, "mem.lock")
            with open(lk, "w", encoding="utf-8") as fh:
                fh.write("99999:0")
            os.utime(lk, (1000, 1000))
            with hg.atomic_lockfile(lk, timeout_s=2.0, stale_s=1.0):
                self.assertTrue(os.path.isfile(lk))
            self.assertFalse(os.path.exists(lk))

    def test_atomic_lockfile_contention_timeout_and_exception_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            lk = os.path.join(tmp, "contend.lock")
            with hg.atomic_lockfile(lk, timeout_s=2.0, stale_s=30.0):
                with self.assertRaises(TimeoutError):
                    with hg.atomic_lockfile(lk, timeout_s=0.08, stale_s=30.0):
                        pass
                self.assertTrue(os.path.isfile(lk))
            self.assertFalse(os.path.exists(lk))

            with self.assertRaises(RuntimeError):
                with hg.atomic_lockfile(lk, timeout_s=2.0, stale_s=30.0):
                    self.assertTrue(os.path.isfile(lk))
                    raise RuntimeError("simulated_cancellation")
            self.assertFalse(os.path.exists(lk))

            with hg.atomic_lockfile(lk, timeout_s=2.0, stale_s=30.0):
                self.assertTrue(os.path.isfile(lk))
            self.assertFalse(os.path.exists(lk))

    def test_workflow_blind_ids_default_on_and_rollback(self):
        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        with open(wf_path, encoding="utf-8") as fh:
            src = fh.read()
        wrapped = "async def _wf():\n" + textwrap.indent(src, "    ")
        tree = ast.parse(wrapped, filename=wf_path)

        blind_expr = None
        strict_expr = None
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign):
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name) and tgt.id == "_use_blind_ab":
                        blind_expr = ast.Expression(node.value)
            elif isinstance(node, ast.keyword) and node.arg == "strict":
                if "FOXSWARM_STRICT_EXPERIENCE" in ast.unparse(node.value):
                    strict_expr = ast.Expression(node.value)
        self.assertIsNotNone(blind_expr, "_use_blind_ab assignment missing")
        self.assertIsNotNone(strict_expr, "FOXSWARM_STRICT_EXPERIENCE keyword missing")
        blind_code = compile(blind_expr, wf_path, "eval")
        strict_code = compile(strict_expr, wf_path, "eval")

        prev_b = os.environ.get("FOXSWARM_BLIND_IDS")
        prev_g = os.environ.get("FOXSWARM_HARNESS_GUARDS")
        prev_s = os.environ.get("FOXSWARM_STRICT_EXPERIENCE")
        try:
            os.environ.pop("FOXSWARM_BLIND_IDS", None)
            os.environ.pop("FOXSWARM_HARNESS_GUARDS", None)
            os.environ.pop("FOXSWARM_STRICT_EXPERIENCE", None)
            ns = {"os": os, "_harness_guards_mod": hg}
            self.assertTrue(eval(blind_code, ns))
            self.assertFalse(eval(strict_code, ns))
            for val, expected in (("1", True), ("", True), ("0", False), (" 0 ", False)):
                os.environ["FOXSWARM_BLIND_IDS"] = val
                self.assertEqual(eval(blind_code, ns), expected, f"FOXSWARM_BLIND_IDS={val!r}")
            os.environ["FOXSWARM_BLIND_IDS"] = "1"
            os.environ["FOXSWARM_HARNESS_GUARDS"] = "0"
            self.assertFalse(eval(blind_code, ns))
            os.environ["FOXSWARM_STRICT_EXPERIENCE"] = "1"
            self.assertTrue(eval(strict_code, ns))
        finally:
            for k, prev in (
                ("FOXSWARM_BLIND_IDS", prev_b),
                ("FOXSWARM_HARNESS_GUARDS", prev_g),
                ("FOXSWARM_STRICT_EXPERIENCE", prev_s),
            ):
                if prev is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = prev

    def test_workflow_attribution_auto_mode_wiring(self):
        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        with open(wf_path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        start = next(i for i, ln in enumerate(lines) if ln.strip() == "_mem_dir_path = os.path.dirname(arena_core.MEMORY_FILE_PATH)")
        end = next(i for i in range(start, len(lines)) if lines[i].strip() == '_smart_mem_lead_raw = ""')
        block = textwrap.dedent("\n".join(lines[start:end]))
        self.assertIn("resolve_effective_attribution_mode(_mem_dir_path)", block)
        code = compile(block, wf_path, "exec")

        seen = []
        fake_core = types.SimpleNamespace(MEMORY_FILE_PATH=os.path.join("fake_mem", "lessons_learned.md"))
        def _run_case(mod):
            ns = {"os": os, "arena_core": fake_core, "_lesson_attr_mod": mod}
            exec(code, ns)
            return ns["_attr_mode"]

        for mode in ("shadow", "enforce", "off"):
            m = types.SimpleNamespace(resolve_effective_attribution_mode=lambda d, _m=mode: (seen.append(d), _m)[1])
            self.assertEqual(_run_case(m), mode)
        self.assertEqual(seen, ["fake_mem", "fake_mem", "fake_mem"])

        self.assertEqual(_run_case(types.SimpleNamespace(resolve_effective_attribution_mode=lambda d: "bogus")), "off")
        def _boom(_d):
            raise RuntimeError("corrupt sidecar")
        self.assertEqual(_run_case(types.SimpleNamespace(resolve_effective_attribution_mode=_boom)), "off")
        self.assertEqual(_run_case(types.SimpleNamespace(attribution_mode=lambda: "auto")), "shadow")
        self.assertEqual(_run_case(types.SimpleNamespace(attribution_mode=lambda: "enforce")), "enforce")
        self.assertEqual(_run_case(types.SimpleNamespace(attribution_mode=lambda: "off")), "off")
        self.assertEqual(_run_case(None), "off")

    def test_workflow_attribution_auto_mode_real_module_interaction(self):
        import foxswarm_lesson_attribution as la

        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        with open(wf_path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        start = next(i for i, ln in enumerate(lines) if ln.strip() == "_mem_dir_path = os.path.dirname(arena_core.MEMORY_FILE_PATH)")
        end = next(i for i in range(start, len(lines)) if lines[i].strip() == '_smart_mem_lead_raw = ""')
        block = textwrap.dedent("\n".join(lines[start:end]))
        code = compile(block, wf_path, "exec")

        prev_mode = os.environ.get("LESSON_ATTRIBUTION_MODE")
        try:
            with tempfile.TemporaryDirectory() as tmp:
                fake_core = types.SimpleNamespace(MEMORY_FILE_PATH=os.path.join(tmp, "lessons_learned.md"))

                def _resolve():
                    ns = {"os": os, "arena_core": fake_core, "_lesson_attr_mod": la}
                    exec(code, ns)
                    return ns["_attr_mode"]

                os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
                self.assertEqual(_resolve(), "shadow")

                r = la.admit_lesson(
                    tmp,
                    {"domain": "code_strategy", "cue": "ci", "lesson": "bound pollers", "error_signature": "sig_wire_1"},
                    final_approved=True,
                    run_id="r_wire_1",
                )
                self.assertTrue(r["admitted"])
                for _ in range(5):
                    la.record_outcome(
                        tmp,
                        r["id"],
                        cohort="applied",
                        error_recurred=False,
                        regression=False,
                        isolated=True,
                        outcome_class="prevented",
                    )
                self.assertEqual(_resolve(), "enforce")

                os.environ["LESSON_ATTRIBUTION_MODE"] = "off"
                self.assertEqual(_resolve(), "off")
                os.environ["LESSON_ATTRIBUTION_MODE"] = "shadow"
                self.assertEqual(_resolve(), "shadow")
                os.environ["LESSON_ATTRIBUTION_MODE"] = "auto"
                self.assertEqual(_resolve(), "enforce")
        finally:
            if prev_mode is None:
                os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
            else:
                os.environ["LESSON_ATTRIBUTION_MODE"] = prev_mode


if __name__ == "__main__":
    unittest.main()
