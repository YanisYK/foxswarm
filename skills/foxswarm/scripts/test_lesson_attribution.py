"""Unit tests for foxswarm_lesson_attribution."""

import json
import os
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


if __name__ == "__main__":
    unittest.main()
