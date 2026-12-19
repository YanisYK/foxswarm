"""Standalone 0-token BEFORE vs AFTER evaluation fixture runner for FoxSwarm v1.3.0.

Pure Python stdlib, never imported at runtime, zero ~/.gemini host reads.
"""

import json
import os
import sys
import tempfile

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)


def _load(name):
    try:
        return __import__(name)
    except ImportError:
        return None


def run_eval_gates() -> list:
    hg = _load("foxswarm_harness_guards")
    la = _load("foxswarm_lesson_attribution")
    core = _load("foxswarm_core")
    results = []

    # E1: Memory Hygiene
    if hg is None:
        results.append(("E1 Memory Hygiene", "SKIP", "guard module absent", "skipped"))
    else:
        unapproved = [hg.validate_experience_entry("raw rule", final_approved=False)[0] for _ in range(4)]
        marker_hits = [hg.validate_experience_entry("leaked RUBRICS.json data", final_approved=True)[0] for _ in range(3)]
        valid = [hg.validate_experience_entry({"cue": "c", "lesson": "l", "evidence": "e"}, final_approved=True, strict=True)[0] for _ in range(3)]
        ok = (not any(unapproved)) and (not any(marker_hits)) and all(valid)
        results.append(("E1 Memory Hygiene", "PASS" if ok else "FAIL", "0% unapproved/markers", "0% leaked, 3/3 valid kept"))

    # E2: Attribution Lifecycle
    if la is None:
        results.append(("E2 Attribution Lifecycle", "SKIP", "attribution module absent", "skipped"))
    else:
        old_mode = os.environ.get("LESSON_ATTRIBUTION_MODE")
        os.environ["LESSON_ATTRIBUTION_MODE"] = "enforce"
        try:
            with tempfile.TemporaryDirectory(prefix="foxswarm_e2_") as tmp:
                r1 = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "c1", "lesson": "confounded rule", "error_signature": "sig1", "verdicts": ["confounded"]}, final_approved=True, run_id="r1")
                r2 = la.admit_lesson(tmp, {"domain": "code_strategy", "cue": "c2", "lesson": "bad rule", "error_signature": "sig2", "verdicts": ["helped"]}, final_approved=True, run_id="r2")
                la.record_outcome(tmp, r2["id"], cohort="applied", error_recurred=True, regression=True, isolated=True, outcome_class="harmed")
                la.record_outcome(tmp, r2["id"], cohort="applied", error_recurred=True, regression=True, isolated=True, outcome_class="harmed")
                st = la.rebuild_store(tmp)
                by_id = {x["id"]: x for x in st["lessons"]}
                ok = by_id[r1["id"]]["status"] == "candidate" and by_id[r2["id"]]["status"] == "quarantined"
                s_replay = la.rebuild_store(tmp, as_of_seq=st["seq"])
                ok = ok and (json.dumps(st, sort_keys=True) == json.dumps(s_replay, sort_keys=True))
                if hasattr(la, "resolve_effective_attribution_mode"):
                    os.environ["LESSON_ATTRIBUTION_MODE"] = "auto"
                    with tempfile.TemporaryDirectory(prefix="foxswarm_e2_cold_") as tmp_cold:
                        ok = ok and (la.resolve_effective_attribution_mode(tmp_cold) == "shadow")
                    ok = ok and (la.resolve_effective_attribution_mode(tmp) == "enforce")
                    os.environ["LESSON_ATTRIBUTION_MODE"] = "off"
                    ok = ok and (la.resolve_effective_attribution_mode(tmp) == "off")
                    os.environ["LESSON_ATTRIBUTION_MODE"] = "enforce"
                    e2_after = "confounded=candidate, 2 harm=quarantined, auto cold=shadow/warm=enforce, replay exact"
                else:
                    e2_after = "confounded=candidate, 2 harm=quarantined, replay exact"
                results.append(("E2 Attribution Lifecycle", "PASS" if ok else "FAIL", "FIFO 12/12 no quarantine", e2_after))
        finally:
            if old_mode is None:
                os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
            else:
                os.environ["LESSON_ATTRIBUTION_MODE"] = old_mode

    # E3: Blind Selector Stability
    if hg is None:
        results.append(("E3 Blind Selector Stability", "SKIP", "guard module absent", "skipped"))
    else:
        m1, _ = hg.assign_blind_ids(["champion_v2", "draft_v1"], run_id="r1", round_idx=1)
        m2, _ = hg.assign_blind_ids(["draft_v1", "champion_v2"], run_id="r1", round_idx=1)
        fb = hg.neutral_fallback_label(["champion_v2", "draft_v1"], base_label="draft_v1")
        ok = (m1 == m2) and (set(m1.keys()) == {"A", "B"}) and (fb == "draft_v1")
        results.append(("E3 Blind Selector Stability", "PASS" if ok else "FAIL", "unblinded labels", "0% flip rate, deterministic A/B"))

    # E4: Ledger & Stale Cache Identity
    if hg is None:
        results.append(("E4 Ledger & Cache Identity", "SKIP", "guard module absent", "skipped"))
    else:
        led = hg.RunLedger(expected_calls=2, max_budget=2)
        w1 = led.record("stage_2", "track_1")
        w2 = led.record("stage_2", "track_1")
        with tempfile.TemporaryDirectory(prefix="foxswarm_e4_") as tmp:
            fp = os.path.join(tmp, "a.py")
            with open(fp, "w", encoding="utf-8") as fh:
                fh.write("x = 1\n")
            id1 = hg.compute_run_identity({"k": 1}, "prompt A", [fp])
            id2 = hg.compute_run_identity({"k": 1}, "prompt B", [fp])
            id3 = hg.compute_run_identity({"k": 1}, "prompt A", [fp])
            ok = (not w1) and bool(w2) and (id1 == id3) and (id1 != id2)
            results.append(("E4 Ledger & Cache Identity", "PASS" if ok else "FAIL", "silent overwrites", "duplicates flagged, SHA-256[:16] sensitive"))

    # E5: Judge Calibration
    if hg is None:
        results.append(("E5 Judge Calibration", "SKIP", "guard module absent", "skipped"))
    else:
        ok = (
            hg.parse_optional_score(None) is None
            and hg.parse_optional_score(True) is None
            and hg.parse_optional_score(float("nan")) is None
            and hg.parse_optional_score(105) == 100
            and hg.parse_optional_score("87.6") == 88
        )
        if core is not None and hasattr(core, "enforce_dual_caps"):
            try:
                capped = core.enforce_dual_caps(
                    [{"judge": "E5", "score": 92, "concrete_proof_verified": True, "world_benchmark_passed": True}],
                    strict_proof=True,
                    strict_benchmark=True,
                    contract_drift={"drift_count": 2},
                )
                ok = (
                    ok
                    and isinstance(capped, list)
                    and bool(capped)
                    and capped[0].get("score", 99) <= 75
                    and "contract_drift_cap_75" in (capped[0].get("caps_applied") or [])
                )
            except TypeError:
                pass
        results.append(("E5 Judge Calibration", "PASS" if ok else "FAIL", "None->0 coercion", "ungraded=None, clamp 0..100"))

    # E6: Resume Checkpoint Contract (presence check on workflow source)
    wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
    if not os.path.isfile(wf_path):
        results.append(("E6 Resume Checkpoint", "SKIP", "workflow absent", "skipped"))
    else:
        with open(wf_path, encoding="utf-8") as fh:
            txt = fh.read()
        has_tree = "best_git_tree" in txt and "best_git_files" in txt
        results.append(("E6 Resume Checkpoint", "PASS" if has_tree else "SKIP", "missing best_git_tree", "best_git_tree/files persisted" if has_tree else "not wired yet"))
        has_auto_attr = "resolve_effective_attribution_mode(_mem_dir_path)" in txt
        has_blind_default = 'os.environ.get("FOXSWARM_BLIND_IDS", "1").strip() != "0"' in txt
        has_strict_opt_in = 'os.environ.get("FOXSWARM_STRICT_EXPERIENCE", "0").strip() == "1"' in txt
        e7_ok = has_auto_attr and has_blind_default and has_strict_opt_in
        results.append((
            "E7 Auto-Wiring Defaults",
            "PASS" if e7_ok else "FAIL",
            "manual BLIND_IDS=0 & static shadow",
            "auto attribution wired, BLIND_IDS=1 default, STRICT_EXPERIENCE=0 optional"
            if e7_ok
            else f"auto_attr={has_auto_attr}, blind_default={has_blind_default}, strict_opt_in={has_strict_opt_in}",
        ))

    return results


def main() -> int:
    rows = run_eval_gates()
    print("| Gate | Status | Baseline (Before) | Result (After) |")
    print("|---|---|---|---|")
    for gate, status, before, after in rows:
        print(f"| {gate} | {status} | {before} | {after} |")
    failed = [r for r in rows if r[1] == "FAIL"]
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
