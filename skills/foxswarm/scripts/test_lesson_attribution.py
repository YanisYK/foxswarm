"""Unit tests for foxswarm_lesson_attribution."""

import json
import os
import pathlib
import sys
import tempfile
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_lesson_attribution as la  # noqa: E402


class TestLessonAttribution(unittest.TestCase):
    def setUp(self):
        self._prev_mode = os.environ.get("LESSON_ATTRIBUTION_MODE")
        os.environ["LESSON_ATTRIBUTION_MODE"] = "enforce"

    def tearDown(self):
        if self._prev_mode is None:
            os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
        else:
            os.environ["LESSON_ATTRIBUTION_MODE"] = self._prev_mode

    def test_admission_gates_and_confounded(self):
        with tempfile.TemporaryDirectory() as tmp:
            r_un = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "c", "lesson": "l", "error_signature": "s"}, final_approved=False, run_id="r0")
            self.assertFalse(r_un["admitted"])
            r_fb = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "c", "lesson": "l", "error_signature": "s", "is_fallback": True}, final_approved=True, run_id="r0")
            self.assertFalse(r_fb["admitted"])
            r_cf = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "c", "lesson": "l", "error_signature": "sig_cf", "verdicts": ["confounded"]}, final_approved=True, run_id="r1")
            self.assertTrue(r_cf["admitted"])
            self.assertEqual(r_cf["status"], "candidate")
            la.record_outcome(tmp, r_cf["id"], cohort="applied", error_recurred=False, regression=False, isolated=True, outcome_class="prevented")
            la.record_outcome(tmp, r_cf["id"], cohort="applied", error_recurred=False, regression=False, isolated=True, outcome_class="prevented")
            st = la.rebuild_store(tmp)
            self.assertEqual(st["lessons"][0]["status"], "candidate")

    def test_promote_active_and_quarantine_precedence(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "tsc", "lesson": "bust cache on imported edits", "error_signature": "tsc_stale", "verdicts": ["helped"]}, final_approved=True, run_id="r1")
            lid = r["id"]
            for _ in range(3):
                la.record_outcome(tmp, lid, cohort="applied", error_recurred=False, regression=False, isolated=True, outcome_class="prevented")
            st = la.rebuild_store(tmp)
            self.assertEqual(st["lessons"][0]["status"], "active")
            # A helpful lesson left unused for a long time is never treated as harmful.
            evs = la._read_events(os.path.join(tmp, la.EVENTS_FILENAME))
            for idle in (43, 100, 400):
                _, later = la._derive_state(evs, as_of_seq=evs[-1]["seq"] + idle)
                self.assertNotEqual(later[lid]["meta"]["status"], "quarantined", idle)
            la.record_outcome(tmp, lid, cohort="applied", error_recurred=True, regression=True, isolated=True, outcome_class="harmed")
            la.record_outcome(tmp, lid, cohort="applied", error_recurred=True, regression=True, isolated=True, outcome_class="harmed")
            st2 = la.rebuild_store(tmp)
            self.assertEqual(st2["lessons"][0]["status"], "quarantined")

    def test_lift_quarantine_and_half_life_decay(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "c", "lesson": "harmful shortcut", "error_signature": "sig_l"}, final_approved=True, run_id="r1")
            lid = r["id"]
            for _ in range(3):
                la.record_outcome(tmp, lid, cohort="applied", error_recurred=True, regression=False, isolated=False, outcome_class="failed_to_prevent")
            for _ in range(3):
                la.record_outcome(tmp, lid, cohort="holdout", error_recurred=False, regression=False, isolated=False, outcome_class="neutral")
            st = la.rebuild_store(tmp)
            self.assertEqual(st["lessons"][0]["status"], "quarantined")

            # Direct decay check at dt=15
            evs = la._read_events(os.path.join(tmp, la.EVENTS_FILENAME))
            s0, d0 = la._derive_state(evs, as_of_seq=evs[-1]["seq"])
            s15, d15 = la._derive_state(evs, as_of_seq=evs[-1]["seq"] + 15)
            self.assertAlmostEqual(d15[lid]["stats"]["w_miss"], d0[lid]["stats"]["w_miss"] * 0.5, places=6)

    def test_dedup_conflict_guard_and_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = la.admit_lesson(tmp, {"domain": "apps_web_ui", "cue": "css hover", "lesson": "wrap hover rules inside media hover hover query", "error_signature": "hover_a"}, final_approved=True, run_id="r1")
            b = la.admit_lesson(tmp, {"domain": "apps_web_ui", "cue": "css hover", "lesson": "wrap hover rules inside media hover hover query always", "error_signature": "hover_b"}, final_approved=True, run_id="r2")
            st = la.rebuild_store(tmp)
            by_id = {x["id"]: x for x in st["lessons"]}
            self.assertTrue(bool(by_id[a["id"]]["superseded_by"] or by_id[b["id"]]["superseded_by"]))

            c = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "x", "lesson": "always require lockfile", "error_signature": "shared_sig", "polarity": "require"}, final_approved=True, run_id="r3")
            d = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "y", "lesson": "never touch lockfile", "error_signature": "shared_sig", "polarity": "forbid"}, final_approved=True, run_id="r4")
            st2 = la.rebuild_store(tmp)
            by_id2 = {x["id"]: x for x in st2["lessons"]}
            self.assertEqual(by_id2[c["id"]]["status"], "probation")
            self.assertEqual(by_id2[d["id"]]["status"], "probation")

            replay = la.rebuild_store(tmp, as_of_seq=st2["seq"])
            self.assertEqual(json.dumps(st2, sort_keys=True), json.dumps(replay, sort_keys=True))

    def test_mode_off_ignores_sidecar_and_compact_format(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LESSON_ATTRIBUTION_MODE"] = "off"
            self.assertFalse(la.admit_lesson(tmp, {"domain": "d", "cue": "c", "lesson": "l", "error_signature": "s"}, final_approved=True, run_id="r")["admitted"])
            self.assertEqual(la.select_top_k(tmp, ["a"], studio_tags=["d"]), [])
            txt = la.format_compact_bullets([{"cue": "long cue", "lesson": "word " * 40, "status": "probation"}], max_chars=80)
            self.assertIn("[CONTESTED]", txt)
            self.assertLessEqual(len(txt), 80)


class TestAutoAttributionMode(unittest.TestCase):
    def setUp(self):
        self._prev_mode = os.environ.get("LESSON_ATTRIBUTION_MODE")
        os.environ.pop("LESSON_ATTRIBUTION_MODE", None)

    def tearDown(self):
        if self._prev_mode is None:
            os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
        else:
            os.environ["LESSON_ATTRIBUTION_MODE"] = self._prev_mode

    def test_default_auto_cold_start_shadow(self):
        self.assertEqual(la.attribution_mode(), "auto")
        self.assertEqual(la.resolve_effective_attribution_mode(None), "shadow")
        self.assertEqual(la.resolve_effective_attribution_mode(""), "shadow")
        self.assertEqual(la.attribution_mode(""), "shadow")
        with tempfile.TemporaryDirectory() as tmp:
            missing = os.path.join(tmp, "does_not_exist")
            self.assertEqual(la.resolve_effective_attribution_mode(missing), "shadow")
            self.assertEqual(la.attribution_mode(missing), "shadow")
            self.assertFalse(os.path.exists(missing))

            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")
            self.assertEqual(la.resolve_effective_attribution_mode(pathlib.Path(tmp)), "shadow")
            self.assertEqual(la.attribution_mode(tmp), "shadow")

            with open(os.path.join(tmp, la.LEGACY_MD_FILENAME), "w", encoding="utf-8") as fh:
                fh.write("- legacy bullet\n")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")

            ev_path = os.path.join(tmp, la.EVENTS_FILENAME)
            with open(ev_path, "w", encoding="utf-8") as fh:
                fh.write("{broken json\nnull\n123\n\n")
                fh.write(json.dumps({"seq": 1, "type": "admit", "lesson": {
                    "id": "L-1", "cue": "c", "lesson": "l", "error_signature": "s", "approved": True
                }}) + "\n")
                for seq in range(2, 8):
                    fh.write(json.dumps({"seq": seq, "type": "inject", "task_id": f"t{seq}",
                                         "run_id": f"r{seq}", "lesson_ids": ["L-1"]}) + "\n")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")
            self.assertEqual(la.attribution_mode(tmp), "shadow")

    def test_auto_graduates_at_five_outcomes_without_store_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = la.admit_lesson(tmp, {
                "domain": "code_strategy", "cue": "tests", "lesson": "run targeted check",
                "error_signature": "sig_auto_5",
            }, final_approved=True, run_id="r1")
            lid = r["id"]
            for _ in range(4):
                la.record_outcome(tmp, lid, cohort="applied", error_recurred=False,
                                  regression=False, isolated=True, outcome_class="prevented")
            self.assertEqual(la.rebuild_store(tmp)["lessons"][0]["status"], "active")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")
            self.assertEqual(la.attribution_mode(tmp), "shadow")

            la.record_outcome(tmp, lid, cohort="applied", error_recurred=False,
                              regression=False, isolated=True, outcome_class="prevented")
            self.assertEqual(la.rebuild_store(tmp)["lessons"][0]["status"], "active")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "enforce")
            self.assertEqual(la.attribution_mode(tmp), "enforce")

            store_path = os.path.join(tmp, la.STORE_FILENAME)
            if os.path.exists(store_path):
                os.remove(store_path)
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "enforce")

    def test_auto_graduates_on_quarantined_lesson_under_five_outcomes(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = la.admit_lesson(tmp, {
                "domain": "code_strategy", "cue": "risk", "lesson": "bad shortcut",
                "error_signature": "sig_auto_q",
            }, final_approved=True, run_id="r1")
            lid = r["id"]
            la.record_outcome(tmp, lid, cohort="applied", error_recurred=True,
                              regression=True, isolated=True, outcome_class="harmed")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")

            la.record_outcome(tmp, lid, cohort="applied", error_recurred=True,
                              regression=True, isolated=True, outcome_class="harmed")
            st = la.rebuild_store(tmp)
            self.assertEqual(st["lessons"][0]["status"], "quarantined")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "enforce")
            self.assertEqual(la.attribution_mode(tmp), "enforce")
            self.assertEqual(la.resolve_effective_attribution_mode(pathlib.Path(tmp)), "enforce")

            ev_path = os.path.join(tmp, la.EVENTS_FILENAME)
            with open(ev_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"seq": st["seq"] + 1, "type": "override",
                                     "lesson_id": lid, "action": "reset_candidate"}) + "\n")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")

        with tempfile.TemporaryDirectory() as idle_tmp:
            ev_path = os.path.join(idle_tmp, la.EVENTS_FILENAME)
            with open(ev_path, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"seq": 1, "type": "admit", "lesson": {
                    "id": "L-idle", "cue": "c", "lesson": "l", "error_signature": "sig_i", "approved": True,
                    "source_run_id": "r0",
                }}) + "\n")
                # 40 raw events sharing ONE task_id/run_id must NOT falsely quarantine L-idle
                for s in range(2, 42):
                    fh.write(json.dumps({"seq": s, "type": "inject", "task_id": "single_task",
                                         "run_id": "single_run", "lesson_ids": ["L-other"]}) + "\n")
            self.assertEqual(la.resolve_effective_attribution_mode(idle_tmp), "shadow")

            # 40 distinct idle tasks must not quarantine it either: idle is not harm
            with open(ev_path, "a", encoding="utf-8") as fh:
                for i in range(1, 41):
                    fh.write(json.dumps({"seq": 41 + i, "type": "inject", "task_id": f"t_dist_{i}",
                                         "run_id": f"r_dist_{i}", "lesson_ids": ["L-other"]}) + "\n")
            self.assertEqual(la.resolve_effective_attribution_mode(idle_tmp), "shadow")

    def test_explicit_env_overrides_and_typo_fallback(self):
        with tempfile.TemporaryDirectory() as mature, tempfile.TemporaryDirectory() as empty:
            ev_path = os.path.join(mature, la.EVENTS_FILENAME)
            with open(ev_path, "w", encoding="utf-8") as fh:
                for seq in range(1, 6):
                    fh.write(json.dumps({"seq": seq, "type": "outcome", "lesson_id": "L-x",
                                         "cohort": "applied", "error_recurred": False,
                                         "regression": False, "isolated": False,
                                         "outcome_class": "neutral", "n_coapplied": 1}) + "\n")

            for env_val, expected in (
                ("off", "off"),
                (" OFF ", "off"),
                ("shadow", "shadow"),
                ("  SHADOW  ", "shadow"),
                ("enforce", "enforce"),
                ("Enforce", "enforce"),
            ):
                os.environ["LESSON_ATTRIBUTION_MODE"] = env_val
                self.assertEqual(la.attribution_mode(), expected)
                self.assertEqual(la.attribution_mode(mature), expected)
                self.assertEqual(la.attribution_mode(empty), expected)
                self.assertEqual(la.resolve_effective_attribution_mode(mature), expected)
                self.assertEqual(la.resolve_effective_attribution_mode(empty), expected)

            for env_val in ("auto", " AUTO ", "", "   "):
                os.environ["LESSON_ATTRIBUTION_MODE"] = env_val
                self.assertEqual(la.attribution_mode(), "auto")
                self.assertEqual(la.attribution_mode(mature), "enforce")
                self.assertEqual(la.resolve_effective_attribution_mode(mature), "enforce")
                self.assertEqual(la.attribution_mode(empty), "shadow")
                self.assertEqual(la.resolve_effective_attribution_mode(empty), "shadow")

            for env_val in ("enforc", "invalid"):
                os.environ["LESSON_ATTRIBUTION_MODE"] = env_val
                self.assertEqual(la.attribution_mode(), "shadow")
                self.assertEqual(la.attribution_mode(mature), "shadow")
                self.assertEqual(la.resolve_effective_attribution_mode(mature), "shadow")

    def test_auto_mode_multi_lesson_lifecycle_and_env_transitions(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")
            l1 = la.admit_lesson(
                tmp,
                {"domain": "code_strategy", "cue": "timing", "lesson": "avoid tight sleeps", "error_signature": "sig_ml_1"},
                final_approved=True,
                run_id="r1",
            )
            l2 = la.admit_lesson(
                tmp,
                {"domain": "code_strategy", "cue": "cancel", "lesson": "close poller on cancel", "error_signature": "sig_ml_2"},
                final_approved=True,
                run_id="r2",
            )
            self.assertTrue(l1["admitted"] and l2["admitted"])
            for _ in range(2):
                la.record_outcome(tmp, l1["id"], cohort="applied", error_recurred=False, regression=False, isolated=True, outcome_class="prevented")
            for _ in range(2):
                la.record_outcome(tmp, l2["id"], cohort="holdout", error_recurred=False, regression=False, isolated=False, outcome_class="neutral")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "shadow")

            la.record_outcome(tmp, l2["id"], cohort="applied", error_recurred=False, regression=False, isolated=True, outcome_class="prevented")
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "enforce")
            st_before = la.rebuild_store(tmp)

            os.environ["LESSON_ATTRIBUTION_MODE"] = "off"
            self.assertFalse(
                la.admit_lesson(
                    tmp,
                    {"domain": "code_strategy", "cue": "ignored", "lesson": "never admitted when off", "error_signature": "sig_ml_off"},
                    final_approved=True,
                    run_id="r3",
                )["admitted"]
            )
            self.assertEqual(la.select_top_k(tmp, ["timing"], studio_tags=["code_strategy"]), [])

            os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
            self.assertEqual(la.resolve_effective_attribution_mode(tmp), "enforce")
            st_after = la.rebuild_store(tmp)
            self.assertEqual(json.dumps(st_before, sort_keys=True), json.dumps(st_after, sort_keys=True))

    def test_auto_mode_corrupt_tail_resilience_and_dir_isolation(self):
        with tempfile.TemporaryDirectory() as dir_mature, tempfile.TemporaryDirectory() as dir_fresh:
            ev_path = os.path.join(dir_mature, la.EVENTS_FILENAME)
            with open(ev_path, "w", encoding="utf-8") as fh:
                for seq in range(1, 6):
                    fh.write(json.dumps({
                        "seq": seq,
                        "type": "outcome",
                        "lesson_id": "L-iso",
                        "cohort": "applied",
                        "error_recurred": False,
                        "regression": False,
                        "isolated": True,
                        "outcome_class": "prevented",
                        "n_coapplied": 1,
                    }) + "\n")

            self.assertEqual(la.resolve_effective_attribution_mode(dir_mature), "enforce")
            self.assertEqual(la.resolve_effective_attribution_mode(dir_fresh), "shadow")
            self.assertEqual(la.resolve_effective_attribution_mode(dir_mature), "enforce")
            self.assertEqual(la.resolve_effective_attribution_mode(dir_fresh), "shadow")

            # Simulated interrupted/cancelled partial write at EOF must not break mode resolution or store rebuild
            with open(ev_path, "a", encoding="utf-8") as fh:
                fh.write('{"seq": 6, "type": "outcome", "truncated')
            self.assertEqual(la.resolve_effective_attribution_mode(dir_mature), "enforce")
            st = la.rebuild_store(dir_mature)
            self.assertEqual(st["seq"], 5)

    def test_idle_tasks_and_half_life_count_distinct_tasks_not_raw_events(self):
        os.environ["LESSON_ATTRIBUTION_MODE"] = "enforce"
        with tempfile.TemporaryDirectory() as tmp:
            admitted = la.admit_lesson(
                tmp,
                {"domain": "code_strategy", "cue": "sync", "lesson": "verify sha256 on copy", "error_signature": "sig_c1"},
                final_approved=True,
                run_id="run_seed",
            )
            lid = admitted["id"]
            for _ in range(3):
                la.record_outcome(
                    tmp, lid, cohort="applied", error_recurred=False, regression=False,
                    isolated=True, outcome_class="prevented", task_id="run_seed", run_id="run_seed",
                )
            evs0 = la._read_events(os.path.join(tmp, la.EVENTS_FILENAME))
            _, d0 = la._derive_state(evs0)
            w_help_initial = d0[lid]["stats"]["w_help"]
            self.assertEqual(d0[lid]["meta"]["status"], "active")
            self.assertEqual(d0[lid]["stats"]["idle_tasks"], 0)

            # Burst 50 raw events belonging to the SAME single new task/run -> idle_tasks must be 1, NOT 50
            for _ in range(50):
                la.record_injection(tmp, ["L-unrelated"], task_id="run_burst_1", run_id="run_burst_1")
            evs_burst = la._read_events(os.path.join(tmp, la.EVENTS_FILENAME))
            _, d_burst = la._derive_state(evs_burst)
            self.assertEqual(d_burst[lid]["stats"]["idle_tasks"], 1)
            self.assertEqual(d_burst[lid]["meta"]["status"], "active")
            self.assertAlmostEqual(
                d_burst[lid]["stats"]["w_help"],
                w_help_initial * (0.5 ** (1.0 / la.HALF_LIFE_SEQ)),
                places=6,
            )

            # Advance to 15 distinct subsequent tasks total (14 more) -> exact 0.5x half-life decay
            for idx in range(2, 16):
                la.record_injection(tmp, ["L-unrelated"], task_id=f"run_step_{idx}", run_id=f"run_step_{idx}")
                la.record_outcome(
                    tmp, "L-unrelated", cohort="applied", error_recurred=False, regression=False,
                    isolated=True, outcome_class="neutral", task_id=f"run_step_{idx}", run_id=f"run_step_{idx}",
                )
            evs_15 = la._read_events(os.path.join(tmp, la.EVENTS_FILENAME))
            _, d_15 = la._derive_state(evs_15)
            self.assertEqual(d_15[lid]["stats"]["idle_tasks"], 15)
            self.assertAlmostEqual(d_15[lid]["stats"]["w_help"], w_help_initial * 0.5, places=6)

            # Advance to 20 distinct idle tasks -> probation; 40 distinct idle tasks -> still probation
            for idx in range(16, 21):
                la.record_injection(tmp, ["L-unrelated"], task_id=f"run_step_{idx}", run_id=f"run_step_{idx}")
            _, d_20 = la._derive_state(la._read_events(os.path.join(tmp, la.EVENTS_FILENAME)))
            self.assertEqual(d_20[lid]["stats"]["idle_tasks"], 20)
            self.assertEqual(d_20[lid]["meta"]["status"], "probation")

            for idx in range(21, 41):
                la.record_injection(tmp, ["L-unrelated"], task_id=f"run_step_{idx}", run_id=f"run_step_{idx}")
            _, d_40 = la._derive_state(la._read_events(os.path.join(tmp, la.EVENTS_FILENAME)))
            self.assertEqual(d_40[lid]["stats"]["idle_tasks"], 40)
            self.assertEqual(d_40[lid]["meta"]["status"], "probation")


if __name__ == "__main__":
    unittest.main()
