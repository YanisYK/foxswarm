"""Additive, rebuildable lesson attribution and lifecycle engine for FoxSwarm.

Sidecar storage beside lessons_learned.md:
- lessons_events.jsonl (append-only source of truth; enables --as-of <seq> replay)
- lessons_store.json (materialized v1 index; safe to delete and rebuild)
lessons_learned.md is never rewritten or mutated by this module.
"""

import argparse
from contextlib import contextmanager
import hashlib
import json
import math
import os
import re
import threading
import time

try:
    from foxswarm_harness_guards import atomic_lockfile, scrub_personal_paths, validate_experience_entry
except ImportError:
    def scrub_personal_paths(text: str) -> str:
        return str(text or "")

    def validate_experience_entry(entry, *, final_approved: bool, strict: bool = False, forbidden_markers=None):
        return (bool(final_approved and entry), "ok" if final_approved else "run_not_approved", entry)

    @contextmanager
    def atomic_lockfile(lock_path, *, timeout_s: float = 5.0, stale_s: float = 30.0):
        yield os.fspath(lock_path)

__all__ = [
    "admit_lesson",
    "attribution_mode",
    "format_compact_bullets",
    "rebuild_store",
    "record_injection",
    "record_outcome",
    "resolve_effective_attribution_mode",
    "select_top_k",
]

EVENTS_FILENAME = "lessons_events.jsonl"
STORE_FILENAME = "lessons_store.json"
LEGACY_MD_FILENAME = "lessons_learned.md"
LOCK_FILENAME = ".lessons_sidecar.lock"
HALF_LIFE_SEQ = 15.0
AUTO_ENFORCE_MIN_OUTCOMES = 5
AUTO_ENFORCE_MIN_QUARANTINED = 1
VALID_ATTRIBUTION_MODES = ("off", "shadow", "enforce", "auto")
TOKEN_RE = re.compile(r"[a-z0-9_./-]{2,}", re.IGNORECASE)
LEGACY_BULLET_RE = re.compile(r"^\s*[-*]\s+(.+)$")


def attribution_mode(memory_dir=None) -> str:
    """Return configured attribution mode; resolve 'auto' when memory_dir is provided."""
    raw = os.environ.get("LESSON_ATTRIBUTION_MODE")
    if raw is None or not raw.strip():
        mode = "auto"
    else:
        norm = raw.strip().lower()
        mode = norm if norm in VALID_ATTRIBUTION_MODES else "shadow"
    if mode == "auto" and memory_dir is not None:
        return resolve_effective_attribution_mode(memory_dir)
    return mode


def resolve_effective_attribution_mode(memory_dir) -> str:
    """Resolve attribution mode to 'off', 'shadow', or 'enforce' for memory_dir."""
    mode = attribution_mode()
    if mode in ("off", "shadow", "enforce"):
        return mode
    if not memory_dir:
        return "shadow"
    events_path, _, _, _ = _paths(memory_dir)
    events = [ev for ev in _read_events(events_path) if isinstance(ev, dict)]
    if not events:
        return "shadow"
    outcome_count = sum(1 for ev in events if ev.get("type") == "outcome")
    if outcome_count >= AUTO_ENFORCE_MIN_OUTCOMES:
        return "enforce"
    _, derived = _derive_state(events)
    quarantined_count = sum(
        1 for item in derived.values() if item["meta"].get("status") == "quarantined"
    )
    if quarantined_count >= AUTO_ENFORCE_MIN_QUARANTINED:
        return "enforce"
    return "shadow"


def _paths(memory_dir):
    base = os.fspath(memory_dir)
    return (
        os.path.join(base, EVENTS_FILENAME),
        os.path.join(base, STORE_FILENAME),
        os.path.join(base, LOCK_FILENAME),
        os.path.join(base, LEGACY_MD_FILENAME),
    )


def _tokens(text: str) -> set:
    return {t.lower() for t in TOKEN_RE.findall(str(text or ""))}


def _jaccard(a: set, b: set) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _stable_lesson_id(domain: str, cue: str, lesson: str) -> str:
    norm = f"{domain.strip().lower()}|{cue.strip().lower()}|{lesson.strip().lower()}"
    return "L-" + hashlib.sha256(norm.encode("utf-8")).hexdigest()[:8]


def _read_events(events_path: str, as_of_seq=None) -> list:
    if not os.path.isfile(events_path):
        return []
    out = []
    with open(events_path, "r", encoding="utf-8") as fh:
        for line in fh:
            s = line.strip()
            if not s:
                continue
            try:
                ev = json.loads(s)
            except ValueError:
                continue
            if as_of_seq is not None and int(ev.get("seq", 0)) > int(as_of_seq):
                continue
            out.append(ev)
    return out


def _next_seq(events_path: str) -> int:
    evs = _read_events(events_path)
    return (max(int(e.get("seq", 0)) for e in evs) + 1) if evs else 1


def _append_event(events_path: str, event: dict, *, existing_events=None) -> tuple[int, dict]:
    parent = os.path.dirname(events_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    if existing_events is not None:
        seq = (max(int(e.get("seq", 0)) for e in existing_events) + 1) if existing_events else 1
    else:
        seq = _next_seq(events_path)
    payload = dict(event)
    payload["seq"] = seq
    payload.setdefault("ts", round(time.time(), 3))
    with open(events_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\n")
    if existing_events is not None:
        existing_events.append(payload)
    return seq, payload


def _write_store_atomic(store_path: str, store: dict) -> None:
    parent = os.path.dirname(store_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp_path = f"{store_path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(store, fh, indent=2, ensure_ascii=False, sort_keys=True)
        for retry_idx in range(3):
            try:
                os.replace(tmp_path, store_path)
                return
            except PermissionError:
                if retry_idx == 2:
                    raise
                time.sleep(0.02 * (retry_idx + 1))
    except BaseException:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def _derive_state(events: list, as_of_seq=None):
    lessons = {}
    max_seq = 0
    seen_task_keys = {}
    run_to_task_idx = {}
    task_counter = 0
    for ev in events:
        if not isinstance(ev, dict):
            continue
        seq = int(ev.get("seq", 0))
        if as_of_seq is not None and seq > int(as_of_seq):
            continue
        if seq > max_seq:
            max_seq = seq
        kind = ev.get("type")
        tid = str(ev.get("task_id") or "").strip()
        rid = str(ev.get("run_id") or "").strip()
        if not rid and kind == "admit" and isinstance(ev.get("lesson"), dict):
            rid = str(ev["lesson"].get("source_run_id") or "").strip()
        if tid:
            if tid in seen_task_keys:
                ev_task_idx = seen_task_keys[tid]
            elif rid and rid in run_to_task_idx:
                ev_task_idx = run_to_task_idx[rid]
                seen_task_keys[tid] = ev_task_idx
            else:
                task_counter += 1
                seen_task_keys[tid] = task_counter
                ev_task_idx = task_counter
            if rid:
                run_to_task_idx[rid] = ev_task_idx
        elif rid:
            if rid in seen_task_keys:
                ev_task_idx = seen_task_keys[rid]
            elif rid in run_to_task_idx:
                ev_task_idx = run_to_task_idx[rid]
            else:
                task_counter += 1
                seen_task_keys[rid] = task_counter
                run_to_task_idx[rid] = task_counter
                ev_task_idx = task_counter
        elif kind in ("inject", "holdout"):
            task_counter += 1
            ev_task_idx = task_counter
        else:
            ev_task_idx = task_counter
        obs_task_idx = max(ev_task_idx, task_counter)
        if kind == "admit":
            data = dict(ev.get("lesson") or {})
            lid = data.get("id")
            if not lid:
                continue
            if lid in lessons:
                existing = lessons[lid]
                emeta = existing["meta"]
                merged_tags = list(dict.fromkeys(list(emeta.get("studio_tags") or []) + list(data.get("studio_tags") or [])))
                merged_files = list(dict.fromkeys(list(emeta.get("files_touched") or []) + list(data.get("files_touched") or [])))
                merged_verdicts = list(dict.fromkeys(list(emeta.get("cited_verdicts") or []) + list(data.get("cited_verdicts") or [])))
                emeta["studio_tags"] = merged_tags
                emeta["files_touched"] = merged_files
                emeta["cited_verdicts"] = merged_verdicts
                if data.get("source_run_id"):
                    emeta["source_run_id"] = str(data.get("source_run_id"))
                if data.get("source_score") is not None:
                    emeta["source_score"] = data.get("source_score")
                if data.get("approved"):
                    emeta["approved"] = True
                    existing["evidence_count"] += 1
                if data.get("is_permanent"):
                    emeta["is_permanent"] = True
                continue
            lessons[lid] = {
                "meta": {
                    "id": lid,
                    "domain": data.get("domain", "general"),
                    "studio_tags": list(data.get("studio_tags") or []),
                    "cue": scrub_personal_paths(data.get("cue", "")),
                    "lesson": scrub_personal_paths(data.get("lesson", "")),
                    "error_signature": str(data.get("error_signature", "")),
                    "polarity": str(data.get("polarity", "require")).lower(),
                    "cited_verdicts": list(data.get("cited_verdicts") or []),
                    "source_run_id": str(data.get("source_run_id", "")),
                    "source_score": data.get("source_score"),
                    "approved": bool(data.get("approved", False)),
                    "is_permanent": bool(data.get("is_permanent", False)),
                    "files_touched": list(data.get("files_touched") or []),
                    "created_seq": seq,
                },
                "events": [],
                "evidence_count": 1 if data.get("approved") else 0,
                "injected_count": 0,
                "helpful_count": 0,
                "harmed_count": 0,
                "last_matched_seq": None,
                "last_applied_seq": None,
                "created_task_idx": ev_task_idx,
                "last_matched_task_idx": None,
                "last_applied_task_idx": None,
                "override_reset": False,
                "superseded_by": "",
            }
        elif kind == "inject":
            for lid in ev.get("lesson_ids") or ():
                if lid in lessons:
                    lessons[lid]["injected_count"] += 1
                    lessons[lid]["last_matched_seq"] = seq
                    prev_m = lessons[lid]["last_matched_task_idx"]
                    lessons[lid]["last_matched_task_idx"] = max(prev_m, obs_task_idx) if prev_m is not None else obs_task_idx
        elif kind == "holdout":
            for lid in ev.get("lesson_ids") or ():
                if lid in lessons:
                    lessons[lid]["last_matched_seq"] = seq
                    prev_m = lessons[lid]["last_matched_task_idx"]
                    lessons[lid]["last_matched_task_idx"] = max(prev_m, obs_task_idx) if prev_m is not None else obs_task_idx
        elif kind == "outcome":
            lid = ev.get("lesson_id")
            if lid in lessons:
                lessons[lid]["events"].append((ev, obs_task_idx))
                cls = ev.get("outcome_class")
                if cls == "prevented":
                    lessons[lid]["helpful_count"] += 1
                    lessons[lid]["evidence_count"] += 1
                elif cls == "harmed":
                    lessons[lid]["harmed_count"] += 1
                    lessons[lid]["evidence_count"] += 1
                elif cls == "failed_to_prevent":
                    lessons[lid]["evidence_count"] += 1
                if ev.get("cohort") == "applied":
                    lessons[lid]["last_applied_seq"] = seq
                    prev_a = lessons[lid]["last_applied_task_idx"]
                    lessons[lid]["last_applied_task_idx"] = max(prev_a, obs_task_idx) if prev_a is not None else obs_task_idx
        elif kind == "override":
            lid = ev.get("lesson_id")
            if lid in lessons and ev.get("action") == "reset_candidate":
                lessons[lid]["override_reset"] = True
                lessons[lid]["events"] = []

    current_seq = int(as_of_seq) if as_of_seq is not None else max_seq
    future_task_offset = max(0, current_seq - max_seq) if as_of_seq is not None else 0
    current_task_idx = task_counter + future_task_offset
    derived = {}
    for lid, rec in lessons.items():
        w_help = w_miss = w_harm = 0.0
        n_isolated = n_isolated_harm = n_eligible = n_applied = n_holdout = 0
        app_fail = hol_fail = 0
        for ev, ev_tidx in rec["events"]:
            dt = max(0, current_task_idx - int(ev_tidx))
            lam = 0.5 ** (dt / HALF_LIFE_SEQ)
            iso = bool(ev.get("isolated", False))
            cls = str(ev.get("outcome_class", "neutral"))
            cohort = str(ev.get("cohort", "injected_only"))
            failed = bool(ev.get("error_recurred") or ev.get("regression"))
            if cohort in ("applied", "injected_only"):
                n_eligible += 1
            if cohort == "applied":
                n_applied += 1
                if failed:
                    app_fail += 1
            elif cohort == "holdout":
                n_holdout += 1
                if failed:
                    hol_fail += 1
            if cls == "prevented":
                w_help += lam * (1.0 if iso else 0.25)
                if iso:
                    n_isolated += 1
            elif cls == "failed_to_prevent":
                w_miss += lam * (1.0 if iso else 0.25)
                if iso:
                    n_isolated += 1
            elif cls == "harmed":
                w_harm += lam * (1.0 if iso else 0.50)
                if iso:
                    n_isolated += 1
                    n_isolated_harm += 1

        alpha = 2.0 + w_help
        beta = 2.0 + w_miss + 2.0 * w_harm
        p_hat = alpha / (alpha + beta)
        u_lcb = max(0.0, p_hat - 1.28 * math.sqrt(p_hat * (1.0 - p_hat) / (alpha + beta + 1.0)))
        h_hat = (w_harm + 0.5) / (w_help + w_miss + w_harm + 1.0)
        lift = ((hol_fail / n_holdout) - (app_fail / n_applied)) if (n_holdout > 0 and n_applied > 0) else None
        last_ref_task = (
            rec["last_matched_task_idx"]
            if rec["last_matched_task_idx"] is not None
            else rec["created_task_idx"]
        )
        idle_tasks = max(0, current_task_idx - int(last_ref_task))
        age_tasks = max(0, current_task_idx - int(rec["created_task_idx"]))

        # Quarantine MUST be evaluated before probation so severe harm never stops at probation.
        # Being idle is not harm: a lesson about a rarely used craft must survive until that craft returns.
        quarantined = (
            n_isolated_harm >= 2
            or (n_applied >= 3 and h_hat >= 0.35 and w_harm > 0.0 and w_harm >= 0.25 * (w_help + w_miss + w_harm))
            or (lift is not None and n_holdout >= 3 and n_applied >= 3 and lift < -0.10)
            or (n_applied >= 6 and w_help + w_miss + w_harm >= 0.50 and w_help < 0.50)
        )
        probation = (
            w_harm >= 1.0
            or (n_eligible >= 5 and u_lcb < 0.35)
            or idle_tasks >= 20
        )
        cited = {str(v).strip().lower() for v in rec["meta"]["cited_verdicts"]}
        confounded_only = bool(cited) and cited == {"confounded"}
        if quarantined:
            status = "quarantined"
        elif probation:
            status = "probation"
        elif not confounded_only and n_isolated >= 2 and u_lcb >= 0.50 and n_isolated_harm == 0:
            status = "active"
        else:
            status = "candidate"

        derived[lid] = {
            "meta": dict(rec["meta"], status=status, superseded_by=rec["superseded_by"],
                         last_matched_seq=rec["last_matched_seq"], last_applied_seq=rec["last_applied_seq"],
                         evidence_count=rec["evidence_count"], injected_count=rec["injected_count"],
                         helpful_count=rec["helpful_count"], harmed_count=rec["harmed_count"]),
            "stats": {"w_help": w_help, "w_miss": w_miss, "w_harm": w_harm, "u_lcb": u_lcb,
                      "h_hat": h_hat, "lift": lift, "idle_tasks": idle_tasks, "age_tasks": age_tasks,
                      "n_isolated": n_isolated, "n_applied": n_applied, "n_holdout": n_holdout},
        }

    # Jaccard dedup >= 0.70 (keep higher u_lcb, newer on tie)
    ids = list(derived.keys())
    toks = {lid: _tokens(derived[lid]["meta"]["cue"] + " " + derived[lid]["meta"]["lesson"]) for lid in ids}
    for i in range(len(ids)):
        for j in range(i + 1, len(ids)):
            a, b = ids[i], ids[j]
            if derived[a]["meta"]["superseded_by"] or derived[b]["meta"]["superseded_by"]:
                continue
            if _jaccard(toks[a], toks[b]) >= 0.70:
                sa = (derived[a]["stats"]["u_lcb"], derived[a]["meta"]["created_seq"])
                sb = (derived[b]["stats"]["u_lcb"], derived[b]["meta"]["created_seq"])
                winner, loser = (a, b) if sa >= sb else (b, a)
                derived[loser]["meta"]["superseded_by"] = winner

    # Opposite polarity conflict guard on same error_signature
    by_sig = {}
    for lid, item in derived.items():
        sig = item["meta"]["error_signature"].strip().lower()
        if sig and not item["meta"]["superseded_by"] and item["meta"]["status"] != "quarantined":
            by_sig.setdefault(sig, []).append(lid)
    for group in by_sig.values():
        pols = {derived[lid]["meta"]["polarity"] for lid in group}
        if "require" in pols and "forbid" in pols:
            for lid in group:
                derived[lid]["meta"]["status"] = "probation"
                derived[lid]["meta"]["conflict_suppressed"] = True

    return current_seq, derived


def rebuild_store(memory_dir, *, as_of_seq=None) -> dict:
    events_path, store_path, lock_path, _ = _paths(memory_dir)
    if attribution_mode() == "off":
        return {"schema_version": "1.0", "seq": 0, "lessons": []}
    with atomic_lockfile(lock_path):
        events = _read_events(events_path, as_of_seq=as_of_seq)
        seq, derived = _derive_state(events, as_of_seq=as_of_seq)
        store = {
            "schema_version": "1.0",
            "seq": seq,
            "lessons": [derived[lid]["meta"] for lid in sorted(derived.keys())],
        }
        _write_store_atomic(store_path, store)
        return store


def admit_lesson(memory_dir, entry: dict, *, final_approved: bool, run_id: str) -> dict:
    if attribution_mode() == "off":
        return {"admitted": False, "reason": "attribution_off"}
    if not isinstance(entry, dict):
        return {"admitted": False, "reason": "invalid_entry_type"}
    if entry.get("is_fallback"):
        return {"admitted": False, "reason": "fallback_rejected"}
    sig = str(entry.get("error_signature") or "").strip()
    if not sig:
        return {"admitted": False, "reason": "empty_error_signature"}
    ok, reason, cleaned = validate_experience_entry(entry, final_approved=final_approved, strict=False)
    if not ok or not isinstance(cleaned, dict):
        return {"admitted": False, "reason": reason}
    domain = str(cleaned.get("domain") or "general").strip()
    cue = scrub_personal_paths(str(cleaned.get("cue") or "")).strip()
    lesson = scrub_personal_paths(str(cleaned.get("lesson") or "")).strip()
    if not lesson:
        return {"admitted": False, "reason": "empty_lesson"}
    lid = str(cleaned.get("id") or _stable_lesson_id(domain, cue, lesson))
    events_path, store_path, lock_path, _ = _paths(memory_dir)
    with atomic_lockfile(lock_path):
        record = {
            "id": lid,
            "domain": domain,
            "studio_tags": list(cleaned.get("studio_tags") or [domain]),
            "cue": cue,
            "lesson": lesson,
            "error_signature": sig,
            "polarity": str(cleaned.get("polarity") or "require").lower(),
            "cited_verdicts": list(cleaned.get("cited_verdicts") or cleaned.get("verdicts") or []),
            "source_run_id": str(run_id or ""),
            "source_score": cleaned.get("source_score"),
            "approved": bool(final_approved),
            "is_permanent": bool(cleaned.get("is_permanent", False)),
            "files_touched": [scrub_personal_paths(p) for p in (cleaned.get("files_touched") or [])],
        }
        events = _read_events(events_path)
        seq, _ = _append_event(events_path, {"type": "admit", "lesson": record}, existing_events=events)
        cur_seq, derived = _derive_state(events)
        _write_store_atomic(store_path, {"schema_version": "1.0", "seq": cur_seq,
                                         "lessons": [derived[k]["meta"] for k in sorted(derived)]})
    return {"admitted": True, "id": lid, "seq": seq, "status": derived[lid]["meta"]["status"]}


def record_injection(memory_dir, lesson_ids, *, task_id: str, run_id: str) -> list:
    if attribution_mode() == "off" or not lesson_ids:
        return []
    held_out = []
    injected = []
    for raw_id in lesson_ids:
        lid = str(raw_id)
        # Non-cryptographic deterministic 10% shadow holdout bucketing
        bucket = int(hashlib.sha1(f"{task_id}|{lid}".encode("utf-8")).hexdigest()[:8], 16) % 10
        (held_out if bucket == 0 else injected).append(lid)
    events_path, store_path, lock_path, _ = _paths(memory_dir)
    with atomic_lockfile(lock_path):
        events = _read_events(events_path)
        if injected:
            _append_event(events_path, {"type": "inject", "task_id": str(task_id), "run_id": str(run_id), "lesson_ids": injected}, existing_events=events)
        if held_out:
            _append_event(events_path, {"type": "holdout", "task_id": str(task_id), "run_id": str(run_id), "lesson_ids": held_out}, existing_events=events)
        cur_seq, derived = _derive_state(events)
        _write_store_atomic(store_path, {"schema_version": "1.0", "seq": cur_seq,
                                         "lessons": [derived[k]["meta"] for k in sorted(derived)]})
    return held_out


def record_outcome(memory_dir, lesson_id: str, *, cohort: str, error_recurred: bool, regression: bool,
                   isolated: bool, outcome_class: str, n_coapplied: int = 1,
                   task_id: str = "", run_id: str = "") -> None:
    if attribution_mode() == "off":
        return
    events_path, store_path, lock_path, _ = _paths(memory_dir)
    with atomic_lockfile(lock_path):
        events = _read_events(events_path)
        ev_payload = {
            "type": "outcome",
            "lesson_id": str(lesson_id),
            "cohort": str(cohort),
            "error_recurred": bool(error_recurred),
            "regression": bool(regression),
            "isolated": bool(isolated),
            "outcome_class": str(outcome_class),
            "n_coapplied": int(n_coapplied),
        }
        if str(task_id or "").strip():
            ev_payload["task_id"] = str(task_id).strip()
        if str(run_id or "").strip():
            ev_payload["run_id"] = str(run_id).strip()
        _append_event(events_path, ev_payload, existing_events=events)
        cur_seq, derived = _derive_state(events)
        _write_store_atomic(store_path, {"schema_version": "1.0", "seq": cur_seq,
                                         "lessons": [derived[k]["meta"] for k in sorted(derived)]})


def _hydrate_legacy_md(md_path: str) -> list:
    if not os.path.isfile(md_path):
        return []
    out = []
    with open(md_path, "r", encoding="utf-8", errors="ignore") as fh:
        for idx, line in enumerate(fh, 1):
            m = LEGACY_BULLET_RE.match(line)
            if not m:
                continue
            txt = scrub_personal_paths(m.group(1)).strip()
            if not txt:
                continue
            lid = _stable_lesson_id("legacy", "", txt)
            out.append({
                "meta": {"id": lid, "domain": "legacy", "studio_tags": [], "cue": "", "lesson": txt,
                         "error_signature": f"legacy_{idx}", "polarity": "require", "status": "candidate",
                         "superseded_by": "", "is_permanent": False, "evidence_count": 0, "created_seq": 0},
                "stats": {"u_lcb": 0.5, "idle_tasks": 0},
            })
    return out


def _trim_boundary(text: str, limit: int) -> str:
    s = scrub_personal_paths(str(text or "")).strip()
    if len(s) <= limit:
        return s
    cut = s[: max(0, limit - 3)]
    for sep in (". ", "; ", " "):
        pos = cut.rfind(sep)
        if pos >= max(12, limit // 2):
            return cut[:pos].rstrip(".,; ") + "..."
    return cut.rstrip() + "..."


def format_compact_bullets(lessons, *, max_chars: int = 1200) -> str:
    """Format bullet-only lesson lines respecting max_chars without mid-word clipping."""
    lines = []
    used = 0
    for item in (lessons or ()):
        meta = item["meta"] if isinstance(item, dict) and "meta" in item else item
        tag = "[CONTESTED] " if meta.get("status") == "probation" else ""
        cue = str(meta.get("cue") or "").strip()
        body = str(meta.get("lesson") or "").strip()
        raw = f"- {tag}{cue}: {body}" if cue else f"- {tag}{body}"
        raw = " ".join(raw.split())
        remain = int(max_chars) - used - (1 if lines else 0)
        if remain < 18:
            break
        if len(raw) > remain:
            raw = _trim_boundary(raw, remain)
        if not raw or len(raw) > remain:
            break
        lines.append(raw)
        used += len(raw) + (1 if len(lines) > 1 else 0)
    return "\n".join(lines)


def select_top_k(memory_dir, candidates=None, *, studio_tags=(), owned_scope: str = "",
                 top_k: int = 5, max_chars: int = 1200, require_subject_match: bool = False) -> list:
    if attribution_mode() == "off":
        return []
    events_path, _, _, md_path = _paths(memory_dir)
    events = _read_events(events_path)
    cur_seq, derived = _derive_state(events) if events else (0, {})
    pool = list(derived.values()) if derived else _hydrate_legacy_md(md_path)
    q_toks = _tokens(" ".join(candidates or ()) + " " + str(owned_scope or ""))
    st_set = {str(s).lower() for s in (studio_tags or ())}
    scored = []
    for item in pool:
        m = item["meta"]
        if m.get("superseded_by") or m.get("status") == "quarantined" or m.get("conflict_suppressed"):
            continue
        doc_toks = _tokens(m.get("cue", "") + " " + m.get("lesson", "") + " " + " ".join(m.get("files_touched") or ()))
        overlap = _jaccard(q_toks, doc_toks) if q_toks else 0.0
        m_tags = {str(t).lower() for t in (m.get("studio_tags") or ())}
        studio_hit = 1.0 if (st_set & m_tags) else 0.0
        if require_subject_match and (q_toks or st_set):
            is_universal = bool(m_tags & {"global", "general"}) or str(m.get("domain") or "").lower() in ("global", "general")
            if overlap <= 0.0 and studio_hit <= 0.0 and not is_universal:
                continue
        age_tasks = (item.get("stats") or {}).get("age_tasks")
        if age_tasks is not None:
            recency = 0.5 ** (max(0, int(age_tasks)) / HALF_LIFE_SEQ)
        else:
            recency = 0.5 ** (max(0, cur_seq - int(m.get("created_seq", 0))) / HALF_LIFE_SEQ) if cur_seq else 0.5
        util = float((item.get("stats") or {}).get("u_lcb", 0.5))
        ev_score = min(1.0, float(m.get("evidence_count", 0)) / 5.0)
        score = 0.42 * overlap + 0.22 * studio_hit + 0.14 * recency + 0.12 * util + 0.10 * ev_score
        scored.append((score, m, overlap))
    scored.sort(key=lambda row: (-row[0], row[1]["id"]))
    chosen, n_cand, n_prob = [], 0, 0
    for _, m, overlap in scored:
        if len(chosen) >= int(top_k):
            break
        st = m.get("status", "candidate")
        if st == "candidate":
            if n_cand >= (3 if overlap > 0.0 else 1) and len(derived) >= 3:
                continue
            n_cand += 1
        elif st == "probation":
            if n_prob >= 1:
                continue
            n_prob += 1
        chosen.append(m)
    # Trim returned items to fit max_chars compactly
    kept = []
    for m in chosen:
        trial = kept + [m]
        rendered = format_compact_bullets(trial, max_chars=max_chars)
        if len(rendered) <= max_chars and (not kept or len(rendered.splitlines()) == len(trial)):
            kept.append(m)
    return kept


def main():
    parser = argparse.ArgumentParser(description="Rebuild FoxSwarm lessons_store.json from lessons_events.jsonl.")
    parser.add_argument("--memory-dir", required=True)
    parser.add_argument("--as-of", type=int, default=None)
    args = parser.parse_args()
    store = rebuild_store(args.memory_dir, as_of_seq=args.as_of)
    print(json.dumps({"seq": store["seq"], "lessons": len(store["lessons"])}))


if __name__ == "__main__":
    main()
