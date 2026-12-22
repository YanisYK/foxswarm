#!/usr/bin/env python3
"""Standalone zero-token quota watcher and resume helper CLI for FoxSwarm.

Pure Python 3 stdlib CLI supporting --list-paused, --status, --export-args,
and --wait with strict run_id/path validation, SHA-256 track verification,
read-only Git tree verification (shell=False, CREATE_NO_WINDOW), and clean
JSON output on stdout.

Exit codes:
  0: ready / ok
  1: error / corrupt checkpoint / invalid input
  2: cancelled (sentinel detected or interrupted)
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import time
from typing import Any

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import foxswarm_quota as fq

_HEX_SHA_RE = re.compile(r"^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$")
_NON_PAUSED_STATUSES = frozenset({"done", "completed", "failed", "running"})
_TERMINAL_OR_ACTIVE_STATUSES = frozenset({"done", "completed", "cancelled", "failed", "running"})


def _emit_json(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _read_arena_state_safe(run_dir: str) -> dict[str, Any] | None:
    state_path = os.path.join(run_dir, "arena_state.json")
    if not os.path.exists(state_path):
        return None
    if os.path.islink(state_path) or not os.path.isfile(state_path):
        return None
    try:
        with open(state_path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _compute_remaining_seconds(checkpoint: dict[str, Any], now_ts: float | None = None) -> int:
    now = float(time.time()) if now_ts is None else float(now_ts)
    resume_at_iso = str(checkpoint.get("resume_at_iso") or "")
    target_ts = fq.parse_iso_utc_timestamp(resume_at_iso)
    if target_ts is not None:
        return max(0, int(math.ceil(target_ts - now)))
    try:
        return max(0, int(round(float(checkpoint.get("resume_after_s") or 0))))
    except (TypeError, ValueError):
        return 0


def _find_git_repo_dir(candidate_dir: str) -> str | None:
    if not candidate_dir or "\x00" in candidate_dir or candidate_dir.startswith("-"):
        return None
    if os.path.islink(candidate_dir) or not os.path.isdir(candidate_dir):
        return None
    cur = os.path.realpath(candidate_dir)
    for _ in range(32):
        if os.path.exists(os.path.join(cur, ".git")):
            return cur
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        cur = parent
    return None


def _verify_git_tree(best_git_tree: Any, checkpoint: dict[str, Any], repo_dir_hint: str = "") -> str:
    if best_git_tree is None or str(best_git_tree).strip() == "":
        return "not_applicable"
    sha = str(best_git_tree).strip()
    if not _HEX_SHA_RE.fullmatch(sha):
        return "invalid_hash"

    resume_args = checkpoint.get("resume_args") if isinstance(checkpoint.get("resume_args"), dict) else {}
    raw_dir = repo_dir_hint or str(resume_args.get("cwd") or resume_args.get("workspace") or "")
    repo_dir = _find_git_repo_dir(raw_dir) if raw_dir else None
    if not repo_dir:
        return "skipped"

    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    try:
        proc = subprocess.run(
            ["git", "-C", repo_dir, "cat-file", "-t", sha],
            capture_output=True,
            text=True,
            timeout=5,
            shell=False,
            creationflags=creationflags,
        )
    except (OSError, subprocess.SubprocessError):
        return "skipped"

    if proc.returncode == 0 and proc.stdout.strip() == "tree":
        return "verified"
    return "missing_or_invalid"


def _resolve_existing_run_dir(
    run_id: str,
    runs_dir: str,
) -> tuple[str | None, dict[str, Any] | None]:
    if not fq.is_valid_run_id(run_id):
        return None, {
            "ok": False,
            "error": "invalid_run_id",
            "message": "run_id must match ^[A-Za-z0-9_.-]{3,160}$ without path traversal.",
        }
    try:
        run_dir = fq.resolve_safe_run_dir(run_id, runs_dir)
    except ValueError as exc:
        return None, {"ok": False, "run_id": run_id, "error": "unsafe_path", "message": str(exc)}
    if not os.path.isdir(run_dir) or os.path.islink(run_dir):
        return None, {
            "ok": False,
            "run_id": run_id,
            "error": "run_not_found",
            "message": f"Run directory does not exist: {run_id}",
        }
    return run_dir, None


def _load_checkpoint_record(
    run_id: str,
    runs_dir: str,
    arena_state: dict[str, Any] | None,
    is_cancelled: bool,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, int]:
    try:
        checkpoint = fq.load_resume_checkpoint(run_id, runs_dir, strict=True)
    except ValueError as exc:
        return (
            None,
            {
                "ok": False,
                "run_id": run_id,
                "integrity_ok": False,
                "error": "corrupt_checkpoint",
                "message": str(exc),
            },
            1,
        )

    if checkpoint is None:
        arena_status = str((arena_state or {}).get("status") or "").strip().lower()
        arena_phase = str((arena_state or {}).get("phase_completed") or "").strip().lower()
        if arena_state and arena_status == "paused_quota":
            checkpoint = arena_state
        elif is_cancelled:
            return (
                None,
                {
                    "ok": False,
                    "run_id": run_id,
                    "status": "cancelled",
                    "cancelled": True,
                    "resumed": False,
                    "message": "Run was cancelled.",
                },
                2,
            )
        elif arena_status in _NON_PAUSED_STATUSES or arena_phase == "done":
            actual_status = arena_status if arena_status in _NON_PAUSED_STATUSES else "done"
            return (
                None,
                {
                    "ok": False,
                    "run_id": run_id,
                    "status": actual_status,
                    "ready_to_resume": False,
                    "cancelled": False,
                    "error": "not_paused_quota",
                    "message": f"Run {run_id} is not paused for quota (status={actual_status!r}).",
                },
                1,
            )
        else:
            return (
                None,
                {
                    "ok": False,
                    "run_id": run_id,
                    "integrity_ok": False,
                    "error": "checkpoint_not_found",
                    "message": f"No resume checkpoint found for {run_id}",
                },
                1,
            )

    ckpt_run_id = str(checkpoint.get("run_id") or "").strip()
    if ckpt_run_id and ckpt_run_id != run_id:
        return (
            None,
            {
                "ok": False,
                "run_id": run_id,
                "integrity_ok": False,
                "error": "run_id_mismatch",
                "message": f"Checkpoint run_id {ckpt_run_id!r} does not match requested {run_id!r}",
            },
            1,
        )
    return checkpoint, None, 0


def _load_and_verify_run(
    run_id: str,
    runs_dir: str,
    repo_dir_hint: str = "",
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, int]:
    """Return (inspection_dict, error_payload, exit_code) for a single run_id."""
    run_dir, dir_err = _resolve_existing_run_dir(run_id, runs_dir)
    if dir_err is not None or run_dir is None:
        return None, dir_err, 1

    arena_state = _read_arena_state_safe(run_dir)
    is_cancelled = fq.is_run_cancelled_sentinel(run_id, runs_dir) or bool(
        arena_state and str(arena_state.get("status") or "").strip().lower() == "cancelled"
    )
    checkpoint, ckpt_err, ckpt_code = _load_checkpoint_record(run_id, runs_dir, arena_state, is_cancelled)
    if ckpt_err is not None or checkpoint is None:
        return None, ckpt_err, ckpt_code

    remaining_s = _compute_remaining_seconds(checkpoint)
    arena_status = str((arena_state or {}).get("status") or "").strip().lower()
    arena_phase = str((arena_state or {}).get("phase_completed") or "").strip().lower()
    ckpt_status = str(checkpoint.get("status") or "").strip().lower()
    if is_cancelled or ckpt_status == "cancelled":
        return (
            None,
            {
                "ok": False,
                "run_id": run_id,
                "status": "cancelled",
                "cancelled": True,
                "resumed": False,
                "waited_s": 0.0,
                "remaining_s": float(remaining_s),
                "message": "Run cancel sentinel is active.",
            },
            2,
        )

    if arena_status in _NON_PAUSED_STATUSES or arena_phase == "done":
        actual_status = arena_status if arena_status in _NON_PAUSED_STATUSES else "done"
        return (
            None,
            {
                "ok": False,
                "run_id": run_id,
                "status": actual_status,
                "ready_to_resume": False,
                "cancelled": False,
                "error": "not_paused_quota",
                "message": f"Run {run_id} is not paused for quota (status={actual_status!r}).",
            },
            1,
        )

    if ckpt_status != "paused_quota":
        actual_status = ckpt_status or "unknown"
        return (
            None,
            {
                "ok": False,
                "run_id": run_id,
                "status": actual_status,
                "ready_to_resume": False,
                "cancelled": False,
                "error": "not_paused_quota",
                "message": f"Checkpoint for {run_id} is not paused for quota (status={actual_status!r}).",
            },
            1,
        )

    verified_tracks, corrupt_tracks = fq.verify_completed_tracks(
        checkpoint.get("completed_tracks") or [],
        run_dir=run_dir,
    )
    raw_groups = [
        grp for grp in (checkpoint.get("completed_groups") or [])
        if isinstance(grp, dict) and (grp.get("file_path") or grp.get("path"))
    ]
    verified_groups, corrupt_groups = fq.verify_completed_tracks(raw_groups, run_dir=run_dir)
    git_tree_status = _verify_git_tree(checkpoint.get("best_git_tree"), checkpoint, repo_dir_hint)
    integrity_ok = (
        len(corrupt_tracks) == 0
        and len(corrupt_groups) == 0
        and git_tree_status not in ("missing_or_invalid", "invalid_hash")
    )

    info = {
        "run_id": run_id,
        "run_dir": run_dir,
        "checkpoint": checkpoint,
        "verified_tracks": verified_tracks,
        "corrupt_tracks": corrupt_tracks,
        "verified_groups": verified_groups,
        "corrupt_groups": corrupt_groups,
        "git_tree_status": git_tree_status,
        "integrity_ok": integrity_ok,
        "remaining_s": remaining_s,
    }
    if not integrity_ok:
        return (
            info,
            {
                "ok": False,
                "run_id": run_id,
                "status": str(checkpoint.get("status") or "paused_quota"),
                "integrity_ok": False,
                "error": "integrity_check_failed",
                "git_tree_status": git_tree_status,
                "verified_tracks_count": len(verified_tracks),
                "corrupt_tracks_count": len(corrupt_tracks),
                "corrupt_tracks": corrupt_tracks,
                "corrupt_groups_count": len(corrupt_groups),
                "corrupt_groups": corrupt_groups,
            },
            1,
        )
    return info, None, 0


def _handle_list_paused(runs_dir: str) -> int:
    if not os.path.isdir(runs_dir):
        _emit_json({"ok": True, "runs_dir": runs_dir, "count": 0, "paused_runs": []})
        return 0

    paused_runs: list[dict[str, Any]] = []
    try:
        entries = sorted(os.listdir(runs_dir))
    except OSError as exc:
        _emit_json({"ok": False, "error": "list_failed", "message": str(exc)})
        return 1

    for name in entries:
        if not fq.is_valid_run_id(name):
            continue
        candidate = os.path.join(runs_dir, name)
        if os.path.islink(candidate) or not os.path.isdir(candidate):
            continue
        if fq.is_run_cancelled_sentinel(name, runs_dir):
            continue

        arena_state = _read_arena_state_safe(candidate)
        arena_status = str((arena_state or {}).get("status") or "").strip().lower()
        arena_phase = str((arena_state or {}).get("phase_completed") or "").strip().lower()
        if arena_status in _TERMINAL_OR_ACTIVE_STATUSES or arena_phase == "done":
            continue

        try:
            ckpt = fq.load_resume_checkpoint(name, runs_dir)
        except ValueError:
            continue
        if ckpt is None and arena_status == "paused_quota":
            ckpt = arena_state
        if not isinstance(ckpt, dict):
            continue
        if str(ckpt.get("status") or "").strip().lower() != "paused_quota":
            continue

        verified, corrupt = fq.verify_completed_tracks(
            ckpt.get("completed_tracks") or [],
            run_dir=candidate,
        )
        remaining_s = _compute_remaining_seconds(ckpt)
        paused_runs.append(
            {
                "run_id": name,
                "status": "paused_quota",
                "paused_stage": str(ckpt.get("paused_stage") or "unknown"),
                "quota_reason": fq.sanitize_quota_reason(ckpt.get("quota_reason") or ""),
                "resume_at_iso": str(ckpt.get("resume_at_iso") or ""),
                "resume_after_s": int(round(float(ckpt.get("resume_after_s") or 0))),
                "remaining_s": remaining_s,
                "ready_to_resume": remaining_s <= 0,
                "quota_wait_attempts": int(ckpt.get("quota_wait_attempts") or 0),
                "completed_tracks_count": len(ckpt.get("completed_tracks") or []),
                "verified_tracks_count": len(verified),
                "pending_tracks_count": len(ckpt.get("pending_tracks") or []),
                "integrity_ok": len(corrupt) == 0,
            }
        )

    _emit_json(
        {
            "ok": True,
            "runs_dir": runs_dir,
            "count": len(paused_runs),
            "paused_runs": paused_runs,
        }
    )
    return 0


def _handle_status(run_id: str, runs_dir: str, repo_dir: str = "") -> int:
    info, err_payload, code = _load_and_verify_run(run_id, runs_dir, repo_dir)
    if err_payload is not None or info is None:
        _emit_json(err_payload or {"ok": False, "error": "unknown_error"})
        return code

    ckpt = info["checkpoint"]
    handoff = fq.build_paused_quota_handoff(run_id, ckpt)
    remaining_s = info["remaining_s"]
    _emit_json(
        {
            "ok": True,
            "run_id": run_id,
            "status": str(ckpt.get("status") or "paused_quota"),
            "paused_stage": handoff["paused_stage"],
            "quota_reason": handoff["quota_reason"],
            "resume_at_iso": handoff["resume_at_iso"],
            "resume_after_s": handoff["resume_after_s"],
            "remaining_s": remaining_s,
            "ready_to_resume": remaining_s <= 0,
            "quota_wait_attempts": handoff["quota_wait_attempts"],
            "current_round": handoff["current_round"],
            "best_git_tree": handoff["best_git_tree"],
            "git_tree_status": info["git_tree_status"],
            "integrity_ok": True,
            "verified_tracks_count": len(info["verified_tracks"]),
            "corrupt_tracks_count": 0,
            "completed_tracks": info["verified_tracks"],
            "pending_tracks": handoff["pending_tracks"],
            "completed_groups": info["verified_groups"],
            "resume_args": handoff["resume_args"],
            "cancelled": False,
        }
    )
    return 0


def _handle_export_args(run_id: str, runs_dir: str, repo_dir: str = "") -> int:
    info, err_payload, code = _load_and_verify_run(run_id, runs_dir, repo_dir)
    if err_payload is not None or info is None:
        _emit_json(err_payload or {"ok": False, "error": "unknown_error"})
        return code

    ckpt = info["checkpoint"]
    handoff = fq.build_paused_quota_handoff(run_id, ckpt)
    _emit_json(
        {
            "ok": True,
            "run_id": run_id,
            "resume_run_id": run_id,
            "status": str(ckpt.get("status") or "paused_quota"),
            "integrity_ok": True,
            "git_tree_status": info["git_tree_status"],
            "resume_args": handoff["resume_args"],
            "schedule_tool_call": handoff["schedule_tool_call"],
            "resume_cli_command": handoff["resume_cli_command"],
            "completed_tracks_count": len(info["verified_tracks"]),
            "pending_tracks_count": len(handoff["pending_tracks"]),
            "resume_at_iso": handoff["resume_at_iso"],
            "remaining_s": info["remaining_s"],
        }
    )
    return 0


def _handle_wait(run_id: str, runs_dir: str, poll_seconds: float, repo_dir: str = "") -> int:
    if not math.isfinite(poll_seconds) or poll_seconds <= 0:
        _emit_json(
            {
                "ok": False,
                "error": "invalid_poll_seconds",
                "message": "--poll-seconds must be a positive finite number (min 0.02).",
            }
        )
        return 1
    effective_poll = max(fq.MIN_POLL_SECONDS, float(poll_seconds))

    info, err_payload, code = _load_and_verify_run(run_id, runs_dir, repo_dir)
    if err_payload is not None or info is None:
        _emit_json(err_payload or {"ok": False, "error": "unknown_error"})
        return code

    wait_s = float(info["remaining_s"])
    try:
        wait_result = fq.wait_for_quota_reset_sync(
            wait_s,
            poll_s=effective_poll,
            cancel_check=lambda: fq.is_run_cancelled_sentinel(run_id, runs_dir),
        )
    except KeyboardInterrupt:
        _emit_json(
            {
                "ok": False,
                "run_id": run_id,
                "status": "cancelled",
                "resumed": False,
                "cancelled": True,
                "message": "Wait interrupted by user.",
            }
        )
        return 2

    if wait_result.get("cancelled"):
        _emit_json(
            {
                "ok": False,
                "run_id": run_id,
                "status": "cancelled",
                "resumed": False,
                "cancelled": True,
                "waited_s": wait_result["waited_s"],
                "remaining_s": wait_result["remaining_s"],
                "message": "Run cancel sentinel detected during quota wait.",
            }
        )
        return 2

    # Re-verify checkpoint, tracks, and Git tree after waking.
    post_info, post_err, post_code = _load_and_verify_run(run_id, runs_dir, repo_dir)
    if post_err is not None or post_info is None:
        _emit_json(post_err or {"ok": False, "error": "post_wait_verification_failed"})
        return post_code

    handoff = fq.build_paused_quota_handoff(run_id, post_info["checkpoint"])
    _emit_json(
        {
            "ok": True,
            "run_id": run_id,
            "resume_run_id": run_id,
            "status": "ready_to_resume",
            "resumed": True,
            "cancelled": False,
            "waited_s": wait_result["waited_s"],
            "remaining_s": 0.0,
            "integrity_ok": True,
            "git_tree_status": post_info["git_tree_status"],
            "verified_tracks_count": len(post_info["verified_tracks"]),
            "pending_tracks_count": len(handoff["pending_tracks"]),
            "resume_args": handoff["resume_args"],
            "schedule_tool_call": handoff["schedule_tool_call"],
        }
    )
    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    """Create the stdlib argparse parser for foxswarm_resume CLI."""
    parser = argparse.ArgumentParser(
        prog="foxswarm_resume.py",
        description="Zero-token FoxSwarm quota watcher and resume checkpoint utility.",
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--list-paused",
        action="store_true",
        help="List all runs currently paused for quota reset in --runs-dir.",
    )
    mode.add_argument(
        "--status",
        action="store_true",
        help="Inspect checkpoint integrity and remaining reset ETA for --run-id.",
    )
    mode.add_argument(
        "--export-args",
        action="store_true",
        help="Verify checkpoint and emit machine-readable resume_args and schedule payload.",
    )
    mode.add_argument(
        "--wait",
        action="store_true",
        help="Sleep with zero LLM tokens until resume_at_iso or cancel sentinel, then emit resume_args.",
    )
    parser.add_argument(
        "--run-id",
        type=str,
        default="",
        help="Target FoxSwarm run identifier (^[A-Za-z0-9_.-]{3,160}$).",
    )
    parser.add_argument(
        "--runs-dir",
        type=str,
        default="",
        help="FoxSwarm runs directory (defaults to FOXSWARM_RUNS_DIR or ~/.gemini/foxswarm/runs).",
    )
    parser.add_argument(
        "--poll-seconds",
        type=float,
        default=fq.DEFAULT_POLL_SECONDS,
        help="Cooperative sleep slice interval in seconds for --wait (default: 5.0, min: 0.02).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit clean JSON output on stdout (default behavior for all modes).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    raw_runs_dir = str(args.runs_dir or "").strip()
    if raw_runs_dir:
        if "\x00" in raw_runs_dir:
            _emit_json({"ok": False, "error": "invalid_runs_dir", "message": "Invalid --runs-dir."})
            return 1
        runs_dir = os.path.abspath(raw_runs_dir)
    else:
        runs_dir = fq.resolve_default_runs_dir()

    if args.list_paused:
        return _handle_list_paused(runs_dir)

    run_id = str(args.run_id or "").strip()
    if not run_id:
        _emit_json(
            {
                "ok": False,
                "error": "missing_run_id",
                "message": "--run-id is required for --status, --export-args, and --wait.",
            }
        )
        return 1

    if args.status:
        return _handle_status(run_id, runs_dir)
    if args.export_args:
        return _handle_export_args(run_id, runs_dir)
    if args.wait:
        return _handle_wait(run_id, runs_dir, float(args.poll_seconds))

    _emit_json({"ok": False, "error": "no_action", "message": "No action specified."})
    return 1


if __name__ == "__main__":
    sys.exit(main())
