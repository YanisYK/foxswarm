"""
FoxSwarm v1.0 ("Adaptive Multi-Agent Swarm + Jury") for Antigravity (`run_workflow`).

Zero rigid tiers, unbounded dynamic agent scaling (2 to 50+ agents launched in parallel with
automatic 8-10 group synthesis), Swarm-grade Markdown sub-agent briefs, 3 real Jury sub-scores
(Engineering / Design / Polish), 0-token preflight probes, Git + non-Git automatic backup
rollback, clean cancellation handling, and portable cross-platform path auto-discovery.
"""

import asyncio
import datetime
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import shutil
import sys
import tempfile
import threading
import time

# ---------------------------------------------------------------------------
# PORTABLE CORE MODULE DISCOVERY (`foxswarm_core.py`, ZERO HARDCODED USER PATHS)
# ---------------------------------------------------------------------------
def _resolve_foxswarm_core_path():
    if args.get("foxswarm_core_path") and os.path.isfile(args["foxswarm_core_path"]):
        return args["foxswarm_core_path"]
    if args.get("arena_core_path") and os.path.isfile(args["arena_core_path"]):
        return args["arena_core_path"]
    if os.environ.get("FOXSWARM_CORE_PATH") and os.path.isfile(os.environ["FOXSWARM_CORE_PATH"]):
        return os.environ["FOXSWARM_CORE_PATH"]
    candidates = []
    if "__file__" in globals():
        base_dir = os.path.dirname(os.path.abspath(__file__))
        candidates.append(os.path.join(base_dir, "foxswarm_core.py"))
        candidates.append(os.path.join(base_dir, "arena_core.py"))
    home = os.path.expanduser("~")
    for fname in ("foxswarm_core.py", "arena_core.py"):
        candidates.extend([
            os.path.join(home, ".gemini", "config", "plugins", "foxswarm", "skills", "foxswarm", "scripts", fname),
            os.path.join(home, ".gemini", "config", "skills", "foxswarm", "scripts", fname),
        ])
    plugins_dir = os.path.join(home, ".gemini", "config", "plugins")
    if os.path.isdir(plugins_dir):
        try:
            for pname in sorted(os.listdir(plugins_dir)):
                candidates.append(
                    os.path.join(plugins_dir, pname, "skills", "foxswarm", "scripts", "foxswarm_core.py")
                )
        except OSError:
            pass
    for cand in candidates:
        if os.path.isfile(cand):
            return cand
    return candidates[0] if candidates else "foxswarm_core.py"


_core_path = _resolve_foxswarm_core_path()
_scripts_dir = pathlib.Path(_core_path).resolve().parent
if str(_scripts_dir) not in sys.path:
    sys.path.append(str(_scripts_dir))
_core_spec = importlib.util.spec_from_file_location("foxswarm_core", _core_path)
if _core_spec is None or _core_spec.loader is None:
    raise RuntimeError(f"Unable to load FoxSwarm core module from {_core_path}")
arena_core = importlib.util.module_from_spec(_core_spec)
sys.modules.setdefault("foxswarm_core", arena_core)
_core_spec.loader.exec_module(arena_core)


_SIBLING_LOAD_LOCK = threading.RLock()


def _load_sibling_module(module_name):
    """Load a sibling FoxSwarm module relative to foxswarm_core.py regardless of CWD."""
    loader = getattr(arena_core, "load_sibling_module", None)
    if callable(loader):
        mod = loader(module_name)
        if mod is not None:
            return mod
    with _SIBLING_LOAD_LOCK:
        existing = sys.modules.get(module_name)
        if existing is not None:
            return existing
        mod_path = _scripts_dir / f"{module_name}.py"
        if not mod_path.is_file():
            return None
        spec = importlib.util.spec_from_file_location(module_name, str(mod_path))
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = mod
        try:
            spec.loader.exec_module(mod)
        except (ImportError, OSError, SyntaxError, ValueError, TypeError, RuntimeError, AttributeError) as exc:
            sys.modules.pop(module_name, None)
            log(f"[SIBLING-LOAD] Optional sibling module '{module_name}' failed to load: {type(exc).__name__}: {exc}")
            return None
        return mod


# ---------------------------------------------------------------------------
# STAGE 0: PORTABLE ECOSYSTEM AUTO-DISCOVERY & ADAPTIVE SWARM PLANNING
# ---------------------------------------------------------------------------
_quota_mod = _load_sibling_module("foxswarm_quota")
runs_dir = args.get("runs_dir") or arena_core.RUNS_DIR_PATH
resume_run_id = args.get("resume_run_id") or None

_preloaded_resume_state = {}
_preloaded_resume_ckpt = None
if resume_run_id:
    try:
        _preloaded_resume_state = arena_core.load_checkpoint(resume_run_id, runs_dir=runs_dir)
    except FileNotFoundError:
        _preloaded_resume_state = {}
    try:
        _preloaded_resume_ckpt = arena_core.load_resume_checkpoint(resume_run_id, runs_dir=runs_dir)
    except Exception:
        _preloaded_resume_ckpt = None

raw_task = (args.get("task") or "").strip()
if not raw_task and resume_run_id:
    _ckpt_args = (_preloaded_resume_ckpt.get("resume_args") or {}) if isinstance(_preloaded_resume_ckpt, dict) else {}
    _st_args = (_preloaded_resume_state.get("resume_args") or {}) if isinstance(_preloaded_resume_state, dict) else {}
    raw_task = str(
        _preloaded_resume_state.get("raw_task")
        or _st_args.get("task")
        or (_preloaded_resume_ckpt.get("raw_task") if isinstance(_preloaded_resume_ckpt, dict) else "")
        or (_preloaded_resume_ckpt.get("task") if isinstance(_preloaded_resume_ckpt, dict) else "")
        or _ckpt_args.get("task")
        or ""
    ).strip()
if not raw_task:
    raise ValueError("Missing required 'task' in workflow Args.")

preplanned_tracks = arena_core.normalize_preplanned_tracks(args.get("tracks"))
_explicit_work_dir = str(args.get("work_dir") or "").strip()
if not _explicit_work_dir and resume_run_id:
    _r_ckpt_args = (_preloaded_resume_ckpt.get("resume_args") or {}) if isinstance(_preloaded_resume_ckpt, dict) else {}
    _r_st_args = (_preloaded_resume_state.get("resume_args") or {}) if isinstance(_preloaded_resume_state, dict) else {}
    _cand_rwd = str(
        _r_st_args.get("work_dir")
        or _r_ckpt_args.get("work_dir")
        or (_preloaded_resume_ckpt.get("workspace_cwd") if isinstance(_preloaded_resume_ckpt, dict) else "")
        or ""
    ).strip()
    if _cand_rwd and os.path.isdir(_cand_rwd):
        _explicit_work_dir = _cand_rwd
cwd = arena_core.resolve_effective_work_dir(
    explicit_work_dir=_explicit_work_dir or None,
    fallback_cwd=os.getcwd(),
    tracks=preplanned_tracks,
)
telemetry = arena_core.TelemetryTracker()
try:
    _tokens_used_fn = tokens_used
except NameError:  # Harness builds without the tokens_used primitive
    _tokens_used_fn = None

requested_studios = args.get("studios", "auto")
studio_profiles_path = args.get("studio_profiles_path") or arena_core.STUDIO_PROFILES_PATH
requested_profile = args.get("profile", "adaptive")  # Zero rigid tiers by default ("adaptive")

free_ram_gb = arena_core.get_free_ram_gb()
profiles_data = arena_core.load_studio_profiles(studio_profiles_path)
(
    skills_index_text,
    enabled_mcps,
    workspace_signals,
    workspace_facts,
    enabled_mcp_names,
) = arena_core.load_local_ecosystem_context(cwd)

# Pull recent conversation context + snapshot initial USER_INPUT baseline for live mid-run steering
parent_conv_id = (
    args.get("parent_conversation_id")
    or globals().get("CONVERSATION_ID")
    or os.environ.get("ANTIGRAVITY_CONVERSATION_ID")
)
conversation_context = ""
initial_user_inputs = []
seen_user_inputs = set()
_norm_raw_task = arena_core.normalize_text(raw_task)
if _norm_raw_task:
    seen_user_inputs.add(_norm_raw_task)

init_user_steps = []
if bool(args.get("use_trajectory", True)):
    try:
        traj_steps = await trajectory(types=["USER_INPUT", "PLANNER_RESPONSE"], last=8)
        conversation_context = arena_core.summarize_trajectory_steps(traj_steps, max_chars=2400)
    except Exception:
        conversation_context = ""
    try:
        init_user_steps = await trajectory(types=["USER_INPUT"], last=20)
    except Exception:
        init_user_steps = []

disk_init_steps = arena_core.read_parent_transcript_user_steps(parent_conv_id)
for _st in list(init_user_steps or []) + list(disk_init_steps or []):
    _txt = _st.get("text") if isinstance(_st, dict) else getattr(_st, "text", None)
    if _txt is None:
        _txt = _st.get("content") if isinstance(_st, dict) else getattr(_st, "content", None)
    _clean = arena_core._clean_user_step_text(_txt)
    if _clean:
        _n = arena_core.normalize_text(_clean)
        if _n and _n not in seen_user_inputs:
            seen_user_inputs.add(_n)
            initial_user_inputs.append(_clean)

live_followups = []

# Strictly detect studios on raw_task FIRST -> zero Studio Pollution from analogies
available_binaries = arena_core.detect_available_local_binaries()
studio_blend = arena_core.detect_and_blend_studios(
    task=raw_task,
    work_dir=cwd,
    profiles_data=profiles_data,
    enabled_mcp_names=enabled_mcp_names,
    explicit_studios=requested_studios,
    workspace_facts=workspace_facts,
    available_binaries=available_binaries,
)
active_studios = studio_blend["active_studios"]
is_visual_studio = bool(set(active_studios) & arena_core.VISUAL_STUDIO_IDS)
is_video_studio = "video_motion" in set(active_studios)
heavy_media_render_hint = arena_core.format_heavy_media_render_hint(active_studios)

_ws_rel_files = sorted(workspace_facts.get("rel_paths") or [])[:64] if isinstance(workspace_facts, dict) else []
champion_rules_brief = arena_core.format_studio_rules_brief(studio_blend, keyframes_first=is_video_studio)
studio_rules_compact = arena_core.render_studio_rules_text(champion_rules_brief, compact=True)
curated_vocab_md = arena_core.format_curated_vocabulary_markdown(studio_blend)
benchmark_rubric_brief = arena_core.format_benchmark_rubric_compact(studio_blend)
benchmark_rubric_md = arena_core.format_benchmark_rubric_markdown(benchmark_rubric_brief)
downstream_raw_task = arena_core.compact_raw_request_for_downstream(raw_task, max_chars=2400)

# Instant Goal & Fast-Start preplanned tracks parsing
arg_goal_title = arena_core.sanitize_goal_field(args.get("goal_title"), max_chars=96)
arg_goal_subtitle = arena_core.sanitize_goal_field(args.get("goal_subtitle"), max_chars=140)
requested_execution_mode = str(args.get("execution_mode", "auto") or "auto").strip().lower()
if requested_execution_mode not in ("auto", "compete", "parallel_builders", "focused"):
    requested_execution_mode = "auto"
is_explicit_focused = requested_execution_mode == "focused"
fast_start_enabled = len(preplanned_tracks) >= 1
auto_sharpen = bool(args.get("auto_sharpen", True))
sharpen_check = arena_core.is_request_already_sharpened(
    raw_task, sharpened_task=args.get("sharpened_task", ""), must_haves=args.get("must_haves"),
    verification_checks=args.get("verification_checks"), tracks=preplanned_tracks,
    execution_mode=requested_execution_mode,
) if fast_start_enabled else {"sharpened": False, "reason": "no_fast_start"}
fast_start_needs_sharpen = bool(fast_start_enabled and auto_sharpen and not (sharpen_check or {}).get("sharpened"))
run_stage1_director = (not fast_start_enabled) or fast_start_needs_sharpen

# Zero-tier Adaptive FoxSwarm planner (accepts explicit `agents`/`competitors` with NO hard upper cap)
explicit_agents_arg = args.get("agents", args.get("competitors"))
effective_explicit_agents = (
    len(preplanned_tracks)
    if fast_start_enabled
    else (1 if (is_explicit_focused and explicit_agents_arg is None) else explicit_agents_arg)
)
if requested_profile in ("fast", "studio", "marathon") and effective_explicit_agents is None:
    preset = arena_core.resolve_speed_profile(raw_task, studio_blend, requested_profile)
    preset.setdefault("explicit_agent_count", None)
    preset.setdefault("allow_director_scaling", False)
    preset.setdefault("max_wall_minutes", None)
else:
    preset = arena_core.plan_adaptive_swarm(raw_task, studio_blend, explicit_agents=effective_explicit_agents)

profile_name = preset["profile"]
allow_director_scaling = bool(preset.get("allow_director_scaling", True)) and effective_explicit_agents is None and not is_explicit_focused
run_t0 = time.monotonic()
run_wall_t0 = time.time()

default_competitors = int(preset["competitors"])
competitors_count = (
    len(preplanned_tracks)
    if fast_start_enabled
    else (
        1
        if (is_explicit_focused and explicit_agents_arg is None)
        else (
            max(1 if is_explicit_focused else 2, int(explicit_agents_arg))
            if explicit_agents_arg is not None
            else max(2, default_competitors)
        )
    )
)
max_rounds = max(1, int(preset["max_rounds"] if args.get("max_rounds") is None else args["max_rounds"]))
target_score = int(args.get("target_score", preset["target_score"]))
explicit_judges_arg = args.get("judges_count")
judges_count = max(1, int(preset["judges_count"] if explicit_judges_arg is None else explicit_judges_arg))
enable_grounding = arena_core.resolve_grounding_enabled(
    preset["enable_grounding"],
    explicit_enable_grounding=args.get("enable_grounding"),
    skip_grounding=args.get("skip_grounding", "auto"),
    fast_start_enabled=fast_start_enabled and not fast_start_needs_sharpen,
    raw_task=raw_task,
    work_dir=cwd,
)
_raw_wall = args.get("max_wall_minutes", preset.get("max_wall_minutes", None))
try:
    _w = float(_raw_wall) if (_raw_wall is not None and str(_raw_wall).strip() != "") else None
    max_wall_minutes = _w if (_w is not None and _w > 0.0) else None
except (TypeError, ValueError):
    max_wall_minutes = None

agent_stall_timeout_override = args.get("agent_stall_timeout_s")
agent_hard_timeout_override = args.get("agent_hard_timeout_s")
agent_watchdog_poll_override = args.get("agent_watchdog_poll_s")
recover_on_stall = bool(args.get("recover_on_stall", True))

model_tier = args.get("model", "inherit")
devil_model = args.get("devil_model", model_tier)
grounding_model = args.get("grounding_model", preset["grounding_model"])

apply_to_workspace = bool(args.get("apply_to_workspace", False))
workspace_mode = args.get("workspace_mode", "inherit")
if workspace_mode not in ("inherit", "branch", "share"):
    workspace_mode = "inherit"

git_safety = bool(args.get("git_safety", True))
backup_safety = bool(args.get("backup_safety", True))
save_memory = bool(args.get("save_memory", True))
_explicit_mem_dir = str(args.get("memory_dir") or "").strip()
_allow_attr_writes = bool(save_memory) or bool(_explicit_mem_dir)
_mem_dir_path = _explicit_mem_dir or os.path.dirname(arena_core.MEMORY_FILE_PATH)
_mem_file_path = os.path.join(_mem_dir_path, "lessons_learned.md") if _explicit_mem_dir else arena_core.MEMORY_FILE_PATH
requires_concrete_proof = bool(args.get("requires_concrete_proof", apply_to_workspace))
require_visual_proof = bool(
    args.get("require_visual_proof", requires_concrete_proof and apply_to_workspace and is_visual_studio)
)
_raw_visual_ab = args.get("visual_ab", "auto")
if isinstance(_raw_visual_ab, bool):
    enable_visual_ab = _raw_visual_ab
else:
    _prelim_focused = is_explicit_focused or (fast_start_enabled and len(preplanned_tracks) == 1 and requested_execution_mode in ("auto", "focused"))
    enable_visual_ab = bool(
        apply_to_workspace
        and is_visual_studio
        and not _prelim_focused
        and arena_core.is_greenfield_visual_task(raw_task, cwd)
    )
strict_world_benchmark = bool(args.get("strict_world_benchmark", True))
checkpoint_enabled = bool(args.get("checkpoint_enabled", True))
quota_auto_resume = bool(args.get("quota_auto_resume", True))
try:
    quota_max_wait_minutes = max(0.0, float(args.get("quota_max_wait_minutes", 330)))
except (TypeError, ValueError):
    quota_max_wait_minutes = 330.0
try:
    quota_max_wait_cycles = max(0, int(args.get("quota_max_wait_cycles", 3)))
except (TypeError, ValueError):
    quota_max_wait_cycles = 3
try:
    quota_poll_seconds = max(0.05, float(args.get("quota_poll_seconds", 5)))
except (TypeError, ValueError):
    quota_poll_seconds = 5.0
try:
    quota_default_wait_seconds = max(1, int(args.get("quota_default_wait_seconds", 900)))
except (TypeError, ValueError):
    quota_default_wait_seconds = 900
requested_wave_size = args.get("wave_size")
custom_angles = args.get("angles") or []

heavy_local = apply_to_workspace and workspace_mode in ("branch", "share")
wave_size = arena_core.compute_optimal_wave_size(
    competitors_count,
    heavy_local,
    free_ram_gb,
    override=requested_wave_size,
    studio_ram_profile=studio_blend["studio_ram_profile"],
)

# Compact reusable Swarm-grade context block shared across ALL downstream agents
installed_skill_names = arena_core.extract_installed_skill_names(workspace_facts, skills_index_text)
local_runtimes = arena_core.detect_local_runtime_paths()
local_runtimes_line = arena_core.format_local_runtimes_line(
    local_runtimes,
    include_media=bool(is_video_studio or "audio" in raw_task.lower()),
)
repo_accel = arena_core.detect_large_repo_and_accelerators(cwd, installed_skill_names, enabled_mcp_names)

_ws_sig_line = ", ".join(workspace_signals[:6]) if workspace_signals else "Standard directory"
mcp_routing_hint = str(studio_blend.get("mcp_routing_hint") or workspace_facts.get("mcp_routing_hint") or "").strip()
_conv_compact = (
    arena_core.truncate_clean_boundary(arena_core._strip_raw_md_symbols(conversation_context), 600)
    if conversation_context
    else ""
)
worker_workspace_block = (
    "Workspace Context\n"
    f"- Active workspace (cwd): {cwd}\n"
    f"- Workspace signals: {_ws_sig_line}\n"
    + (f"- {local_runtimes_line}\n" if local_runtimes_line else "")
    + (f"- {mcp_routing_hint}\n" if mcp_routing_hint else "")
    + (f"\n{repo_accel['context_block'].strip()}\n" if repo_accel.get("context_block") else "")
)
shared_context_block = (
    worker_workspace_block
    + (f"\nRecent Conversation Context\n{_conv_compact}\n" if _conv_compact else "")
)


# ---------------------------------------------------------------------------
# CHECKPOINT, LIVE STREAMING & IMMUTABLE PRE-RUN GIT BASELINE INIT
# ---------------------------------------------------------------------------
state = {}
if resume_run_id:
    state = dict(_preloaded_resume_state) if isinstance(_preloaded_resume_state, dict) else {}
    if not state and not _preloaded_resume_ckpt:
        state = arena_core.load_checkpoint(resume_run_id, runs_dir=runs_dir)
    if isinstance(_preloaded_resume_ckpt, dict):
        for _rk in ("completed_tracks", "pending_tracks", "completed_groups", "best_git_tree", "quota_wait_attempts", "resume_args"):
            if not state.get(_rk) and _preloaded_resume_ckpt.get(_rk) is not None:
                state[_rk] = _preloaded_resume_ckpt[_rk]
    run_id = resume_run_id
    telemetry.seed_token_usage((state.get("telemetry") or {}).get("token_usage"))
    state["status"] = "running"
    state["paused_stage"] = ""
    state["quota_reason"] = ""
    state["resume_after_s"] = 0
    state["resume_at_iso"] = ""
    state["quota_pause"] = None
else:
    run_id = arena_core.create_run_id(raw_task)

state.setdefault("raw_task", raw_task)
quota_wait_cycles_session = 0
quota_wait_attempts = int(state.get("quota_wait_attempts", 0) or 0)
_completed_tracks_by_idx = {}
_completed_candidates_by_idx = {}
_completed_groups_records = list(state.get("completed_groups") or [])
_current_stage_id = "stage_0"
_current_round_num = int(state.get("stage_3_completed_rounds", 0) or 0)
_active_angles_ref = []


def _quota_exc_types():
    types = []
    for cand in (
        getattr(arena_core, "QuotaExhaustedError", None),
        getattr(_quota_mod, "QuotaExhaustedError", None) if _quota_mod is not None else None,
        getattr(arena_core.get_quota_module(), "QuotaExhaustedError", None) if hasattr(arena_core, "get_quota_module") else None,
    ):
        if isinstance(cand, type) and issubclass(cand, BaseException) and cand not in types:
            types.append(cand)
    return tuple(types) or (RuntimeError,)


def _is_quota_exc(exc):
    if exc is None:
        return False
    return isinstance(exc, _quota_exc_types()) or type(exc).__name__ == "QuotaExhaustedError"


def _quota_parse_bounds():
    min_w = min(30, max(1, int(quota_default_wait_seconds)))
    buf_s = 0 if int(quota_default_wait_seconds) < 30 else 30
    return min_w, buf_s


def _build_quota_error_from_exc(exc, stage_id, role, attempt=0):
    raw_msg = str(getattr(exc, "raw_error", "") or exc or "")
    min_w, buf_s = _quota_parse_bounds()
    parsed = arena_core.parse_quota_reset_delay_s(
        raw_msg,
        default_wait_s=quota_default_wait_seconds,
        min_wait_s=min_w,
        max_wait_s=21600,
        buffer_s=buf_s,
        attempt=attempt,
    )
    if _is_quota_exc(exc):
        clean_reason = arena_core.sanitize_quota_reason(getattr(exc, "reason", "") or raw_msg)
        retry_after_s = int(getattr(exc, "retry_after_s", 0) or 0)
        resume_at_iso = str(getattr(exc, "resume_at_iso", "") or "")
        if retry_after_s <= 0:
            retry_after_s = int(parsed.get("delay_s") or quota_default_wait_seconds)
        if not resume_at_iso:
            resume_at_iso = str(parsed.get("resume_at_iso") or "")
        source = str(parsed.get("source") or "explicit")
    else:
        clean_reason = arena_core.sanitize_quota_reason(raw_msg)
        retry_after_s = int(parsed.get("delay_s") or quota_default_wait_seconds)
        resume_at_iso = str(parsed.get("resume_at_iso") or "")
        source = str(parsed.get("source") or "default")
    if not resume_at_iso:
        resume_at_iso = datetime.datetime.fromtimestamp(
            time.time() + max(1, retry_after_s), tz=datetime.timezone.utc
        ).isoformat(timespec="seconds").replace("+00:00", "Z")
    q_cls = getattr(arena_core.get_quota_module(), "QuotaExhaustedError", None) if hasattr(arena_core, "get_quota_module") else None
    q_cls = q_cls or arena_core.QuotaExhaustedError
    q_err = q_cls(
        reason=clean_reason,
        raw_error=raw_msg[:500],
        retry_after_s=retry_after_s,
        resume_at_iso=resume_at_iso,
        stage_id=str(stage_id or ""),
        role=str(role or ""),
    )
    delay_info = {
        "delay_s": int(retry_after_s),
        "base_delay_s": int(parsed.get("base_delay_s") or retry_after_s),
        "buffer_s": int(parsed.get("buffer_s") or 0),
        "source": source,
        "resume_at_iso": resume_at_iso,
    }
    return q_err, delay_info, clean_reason

_agent_seq = 0


def emit_live(event_type, payload=None):
    arena_core.append_live_event(run_id, event_type, payload=payload, runs_dir=runs_dir)


run_dir = os.path.dirname(arena_core.get_checkpoint_path(run_id, runs_dir=runs_dir))
jury_notes_path = os.path.join(run_dir, "jury_notes.jsonl")
_final_render_seq = 0
_last_final_render_sig = None


def maybe_emit_final_render_ready(candidate, stage_id, round_num):
    global _final_render_seq, _last_final_render_sig
    raw_arts = (candidate.get("rendered_artifacts") or []) if isinstance(candidate, dict) else []
    if not raw_arts:
        return None
    verified = []
    seen = set()
    for raw_a in arena_core._dedupe_str_list(raw_arts):
        abs_a = arena_core._resolve_workspace_file(raw_a, cwd)
        if not abs_a or not os.path.isfile(abs_a):
            continue
        try:
            st = os.stat(abs_a)
            if st.st_size <= 0:
                continue
        except OSError:
            continue
        canon = os.path.normcase(os.path.realpath(abs_a))
        if canon not in seen:
            seen.add(canon)
            verified.append((abs_a, int(st.st_mtime_ns), int(st.st_size)))
    selected = arena_core.select_final_render_artifacts([x[0] for x in verified])
    if not selected:
        return None
    meta_by_path = {x[0]: (x[1], x[2]) for x in verified}
    sig = tuple((os.path.normcase(os.path.realpath(p)), meta_by_path.get(p, (0, 0))) for p in selected)
    if sig == _last_final_render_sig:
        return None
    _last_final_render_sig = sig
    _final_render_seq += 1
    primary_path = selected[0]
    primary_ext = os.path.splitext(primary_path)[1].lower()
    kind = "video" if primary_ext in arena_core.FINAL_RENDER_VIDEO_EXTS else "image"
    revision = f"r{int(round_num)}_v{_final_render_seq}"
    payload = {
        "stage_id": str(stage_id),
        "round": int(round_num),
        "revision": revision,
        "kind": kind,
        "primary_path": primary_path,
        "artifacts": selected,
        "rendered_artifacts": selected,
        "count": len(selected),
    }
    emit_live("final_render_ready", payload)
    return payload


def next_agent_key(stage_id):
    global _agent_seq
    _agent_seq += 1
    return f"{stage_id}_{_agent_seq}"


async def poll_live_followups(target_stage_id):
    """Poll trajectory() + parent transcript.jsonl best-effort for live mid-run user steering."""
    combined_steps = []
    if bool(args.get("use_trajectory", True)):
        try:
            traj_u = await trajectory(types=["USER_INPUT"], last=20)
            if traj_u:
                combined_steps.extend(traj_u)
        except Exception:
            pass
    try:
        disk_u = await asyncio.to_thread(arena_core.read_parent_transcript_user_steps, parent_conv_id)
        if disk_u:
            combined_steps.extend(disk_u)
    except Exception:
        pass

    new_msgs = arena_core.extract_new_followups(combined_steps, seen_user_inputs)
    if new_msgs:
        for msg in new_msgs:
            norm = arena_core.normalize_text(msg)
            if norm:
                seen_user_inputs.add(norm)
            live_followups.append(msg)
        emit_live(
            "followup_injected",
            {
                "stage_id": target_stage_id,
                "messages": new_msgs,
                "count": len(new_msgs),
                "author_role": "User",
            },
        )
        log(f"[STEERING] Injected {len(new_msgs)} live user follow-up(s) before {target_stage_id}.")
    return arena_core.format_live_followup_block(live_followups)


# ---------------------------------------------------------------------------
# RESILIENT AGENT WRAPPERS (SHARED O(1) TRANSCRIPT POLLER + ANTI-HANG WATCHDOG)
# ---------------------------------------------------------------------------
class SharedTranscriptPoller:
    """Run-scoped O(1) transcript poller multiplexing all concurrent stall-watchdog waiters."""

    def __init__(self, run_id, brain_dir=None):
        self.run_id, self.brain_dir = run_id, brain_dir
        self._waiters, self._seq = {}, 0
        self._task = self._wakeup = self._cur_interval = None
        self._closed = False
        self.tick_count = self.batch_scan_count = self.max_batch_size = 0

    def _get_wakeup(self):
        if self._wakeup is None:
            self._wakeup = asyncio.Event()
        return self._wakeup

    def _notify(self, w):
        w["tick_seq"] += 1
        fut = w.get("tick_future")
        if fut is not None and not fut.done():
            fut.set_result(None)

    def subscribe(self, tag_agent_key, *, get_conv_id=None, fallback_tag_key=None, min_mtime=None, initial_sig=None, poll_interval_s=10.0, start_mono=None):
        self._seq += 1
        wid, poll_s = self._seq, max(0.01, float(poll_interval_s))
        w = {
            "id": wid, "tag_agent_key": tag_agent_key, "get_conv_id": get_conv_id,
            "fallback_tag_key": fallback_tag_key, "min_mtime": min_mtime,
            "transcript_path": None, "last_sig": initial_sig, "has_seen_progress": False,
            "last_progress_mono": time.monotonic() if start_mono is None else float(start_mono),
            "poll_s": poll_s, "tick_seq": 0, "tick_future": None,
        }
        self._waiters[wid] = w
        if not self._closed:
            if self._task is None or self._task.done():
                self._get_wakeup().clear()
                self._cur_interval = poll_s
                self._task = asyncio.create_task(self._poll_loop())
            elif self._cur_interval is None or poll_s < self._cur_interval:
                self._get_wakeup().set()
        return w

    def unsubscribe(self, wid):
        w = self._waiters.pop(wid, None)
        if w is not None:
            fut = w.get("tick_future")
            w["tick_future"] = None
            if fut is not None and not fut.done():
                fut.cancel()
        if not self._waiters and self._wakeup is not None:
            self._wakeup.set()

    def _poll_sync(self, unresolved, resolved):
        found = arena_core.scan_agent_transcripts_batch(self.run_id, unresolved, brain_dir=self.brain_dir) if unresolved else {}
        all_p = dict(resolved)
        all_p.update(found)
        return found, {wid: arena_core.read_transcript_progress_signature(p) for wid, p in all_p.items()}

    async def _poll_once(self):
        snap = list(self._waiters.values())
        if not snap:
            return
        unresolved, resolved = [], {}
        for w in snap:
            if w["transcript_path"] is None:
                cid = None
                if callable(w["get_conv_id"]):
                    try:
                        cid = w["get_conv_id"]()
                    except Exception:
                        cid = None
                unresolved.append({"id": w["id"], "agent_key": w["tag_agent_key"], "fallback_agent_key": w["fallback_tag_key"], "conv_id": cid, "min_mtime": w["min_mtime"]})
            else:
                resolved[w["id"]] = w["transcript_path"]
        found, sigs = await asyncio.to_thread(self._poll_sync, unresolved, resolved)
        now = time.monotonic()
        self.tick_count += 1
        if unresolved:
            self.batch_scan_count += 1
            if len(unresolved) > self.max_batch_size:
                self.max_batch_size = len(unresolved)
        for w in snap:
            wid = w["id"]
            if wid not in self._waiters:
                continue
            if wid in found and w["transcript_path"] is None:
                w["transcript_path"] = found[wid]
            sig = sigs.get(wid)
            if sig is not None and sig != w["last_sig"]:
                if w["last_sig"] is not None:
                    w["has_seen_progress"] = True
                w["last_sig"] = sig
                w["last_progress_mono"] = now
            self._notify(w)

    async def _poll_loop(self):
        wakeup, last_tick = self._get_wakeup(), time.monotonic()
        try:
            while not self._closed and self._waiters:
                interval = min(w["poll_s"] for w in self._waiters.values())
                self._cur_interval = interval
                wait_s = max(0.0, (last_tick + interval) - time.monotonic())
                if wait_s > 0.0:
                    wakeup.clear()
                    try:
                        await asyncio.wait_for(wakeup.wait(), timeout=wait_s)
                        continue
                    except asyncio.TimeoutError:
                        pass
                if self._closed or not self._waiters:
                    break
                try:
                    await self._poll_once()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    for w in list(self._waiters.values()):
                        self._notify(w)
                last_tick = time.monotonic()
        finally:
            self._cur_interval = None
            if self._task is asyncio.current_task():
                self._task = None

    async def aclose(self):
        self._closed = True
        for w in list(self._waiters.values()):
            self._notify(w)
        self._waiters.clear()
        if self._wakeup is not None:
            self._wakeup.set()
        task, self._task = self._task, None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass


brain_dir = args.get("brain_dir") or os.environ.get("FOXSWARM_BRAIN_DIR") or arena_core.BRAIN_DIR_PATH
transcript_poller = SharedTranscriptPoller(run_id=run_id, brain_dir=brain_dir)


async def await_with_stall_watchdog(
    awaitable_obj,
    phase_name,
    role,
    tag_agent_key,
    *,
    get_conv_id=None,
    fallback_tag_key=None,
    min_mtime=None,
    initial_sig=None,
    stall_timeout_s=None,
    hard_timeout_s=None,
    poll_interval_s=None,
    initial_think_timeout_s=None,
    is_focused=False,
    poller=None,
    hard_grace_extension_s=300.0,
    hard_grace_idle_s=60.0,
    hard_override_explicit=None,
    heavy_media_hard_step_s=900.0,
    heavy_media_hard_ceiling_s=4500.0,
    heavy_media_active_idle_s=120.0,
):
    """Await an agent while polling its transcript progress; cancel cleanly on stall or hard timeout."""
    bounds = arena_core.resolve_agent_timeouts(
        phase_name,
        active_studios=active_studios,
        stall_override=stall_timeout_s if stall_timeout_s is not None else agent_stall_timeout_override,
        hard_override=hard_timeout_s if hard_timeout_s is not None else agent_hard_timeout_override,
        poll_override=poll_interval_s if poll_interval_s is not None else agent_watchdog_poll_override,
        initial_think_override=initial_think_timeout_s,
        is_focused=is_focused,
    )
    stall_lim = bounds["stall_timeout_s"]
    init_lim = bounds["initial_think_timeout_s"]
    hard_lim = bounds["hard_timeout_s"]
    poll_s = bounds["poll_interval_s"]
    grace_used = False
    heavy_media = arena_core.is_heavy_media_studios(active_studios)
    if hard_override_explicit is None:
        hard_was_overridden = (hard_timeout_s is not None) or (agent_hard_timeout_override is not None)
    else:
        hard_was_overridden = bool(hard_override_explicit)

    active_poller = poller if poller is not None else transcript_poller
    task = asyncio.ensure_future(awaitable_obj)
    start_mono = time.monotonic()
    waiter = active_poller.subscribe(
        tag_agent_key, get_conv_id=get_conv_id, fallback_tag_key=fallback_tag_key,
        min_mtime=min_mtime, initial_sig=initial_sig, poll_interval_s=poll_s, start_mono=start_mono,
    )
    seen_tick, loop = waiter["tick_seq"], asyncio.get_running_loop()

    try:
        while not task.done():
            now = time.monotonic()
            elapsed = now - start_mono
            idle = now - waiter["last_progress_mono"]
            active_stall_lim = stall_lim if waiter["has_seen_progress"] else init_lim
            if elapsed >= hard_lim:
                tr_p_h = waiter["transcript_path"]
                if tr_p_h is not None:
                    sig_h = arena_core.read_transcript_progress_signature(tr_p_h)
                    if sig_h is not None and sig_h != waiter["last_sig"]:
                        if waiter["last_sig"] is not None:
                            waiter["has_seen_progress"] = True
                        waiter["last_sig"], waiter["last_progress_mono"] = sig_h, now
                        idle = 0.0
                hm_step = float(heavy_media_hard_step_s or 0.0)
                hm_ceil = float(heavy_media_hard_ceiling_s or 0.0)
                hm_idle_lim = float(heavy_media_active_idle_s or 0.0)
                if (
                    heavy_media
                    and not hard_was_overridden
                    and hm_step > 0.0
                    and hard_lim < hm_ceil
                    and waiter["has_seen_progress"]
                    and idle < hm_idle_lim
                ):
                    prev_hard_lim = hard_lim
                    hard_lim = min(hm_ceil, round(hard_lim + hm_step, 3))
                    grace_used = True
                    _log_fn = globals().get("log")
                    if callable(_log_fn):
                        _log_fn(
                            f"[WATCHDOG] Heavy-media agent '{role}' actively progressing "
                            f"(idle {idle:.1f}s < {hm_idle_lim:.0f}s) at hard timeout {prev_hard_lim:.1f}s; "
                            f"extending hard limit by +{hard_lim - prev_hard_lim:.0f}s to {hard_lim:.1f}s "
                            f"(ceiling {hm_ceil:.0f}s)."
                        )
                    continue
                if not grace_used and float(hard_grace_extension_s or 0.0) > 0.0:
                    if waiter["has_seen_progress"] and idle < float(hard_grace_idle_s):
                        grace_used = True
                        hard_lim += float(hard_grace_extension_s)
                        _log_fn = globals().get("log")
                        if callable(_log_fn):
                            _log_fn(
                                f"[WATCHDOG] Agent '{role}' actively writing transcript "
                                f"(idle {idle:.1f}s < {float(hard_grace_idle_s):.0f}s) at hard timeout; "
                                f"granting one bounded +{float(hard_grace_extension_s):.0f}s grace extension "
                                f"(new limit {hard_lim:.1f}s)."
                            )
                        continue
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
                raise arena_core.AgentStallError(
                    f"Agent '{role}' exceeded hard timeout of {hard_lim:.1f}s (elapsed {elapsed:.1f}s).",
                    kind="hard_timeout",
                    elapsed_s=elapsed,
                    idle_s=idle,
                )
            if idle >= active_stall_lim:
                tr_p = waiter["transcript_path"]
                if tr_p is None:
                    cid_last = None
                    if callable(get_conv_id):
                        try:
                            cid_last = get_conv_id()
                        except Exception:
                            cid_last = None
                    try:
                        tr_p = await asyncio.to_thread(
                            arena_core.find_agent_transcript_file,
                            getattr(active_poller, "run_id", run_id),
                            tag_agent_key,
                            brain_dir=getattr(active_poller, "brain_dir", brain_dir),
                            conv_id=cid_last,
                            fallback_agent_key=fallback_tag_key,
                            min_mtime=min_mtime,
                        )
                    except Exception:
                        tr_p = None
                    if tr_p is not None:
                        waiter["transcript_path"] = tr_p
                if tr_p is not None:
                    sig = arena_core.read_transcript_progress_signature(tr_p)
                    if sig is not None and sig != waiter["last_sig"]:
                        if waiter["last_sig"] is not None:
                            waiter["has_seen_progress"] = True
                        waiter["last_sig"], waiter["last_progress_mono"] = sig, now
                        continue
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
                raise arena_core.AgentStallError(
                    f"Agent '{role}' stalled silently with zero progress for {idle:.1f}s "
                    f"({'mid-run' if waiter['has_seen_progress'] else 'initial-think'} limit {active_stall_lim:.1f}s).",
                    kind="stall",
                    elapsed_s=elapsed,
                    idle_s=idle,
                )
            if waiter["tick_seq"] != seen_tick:
                seen_tick = waiter["tick_seq"]
                continue
            rem = min(poll_s, max(0.005, hard_lim - elapsed), max(0.005, active_stall_lim - idle))
            tick_fut = loop.create_future()
            waiter["tick_future"] = tick_fut
            try:
                await asyncio.wait({task, tick_fut}, timeout=rem, return_when=asyncio.FIRST_COMPLETED)
            finally:
                waiter["tick_future"] = None
                if not tick_fut.done():
                    tick_fut.cancel()
            seen_tick = waiter["tick_seq"]
            if task.done():
                break
        return task.result()
    except asyncio.CancelledError:
        if not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass
        raise
    finally:
        active_poller.unsubscribe(waiter["id"])


def _parse_partial_score(raw_val):
    hg = globals().get("_harness_guards_mod")
    if hg is not None and hasattr(hg, "parse_optional_score"):
        return hg.parse_optional_score(raw_val)
    if raw_val is None or isinstance(raw_val, bool):
        return None
    try:
        num = float(raw_val)
        if num != num or num in (float("inf"), float("-inf")):
            return None
        return max(0, min(100, int(round(num))))
    except (TypeError, ValueError):
        return None


def _extract_judge_partial(val, phase_name, role, conv_id):
    if not (isinstance(val, dict) and val.get("score") is not None and ("judge" in phase_name.lower() or "judge" in role.lower())):
        return None
    parsed_score = _parse_partial_score(val.get("score"))
    if parsed_score is None:
        return None
    return {
        "judge": str(val.get("judge") or role),
        "score": parsed_score,
        "score_engineering": _parse_partial_score(val.get("score_engineering")),
        "score_design": _parse_partial_score(val.get("score_design")),
        "score_polish": _parse_partial_score(val.get("score_polish")),
        "verdict": str(val.get("verdict") or ""),
        "verdict_summary": arena_core.truncate_clean_boundary(
            str(val.get("verdict_summary") or val.get("verdict_fr") or ""), 240
        ),
        "blocking_issues": list(val.get("blocking_issues") or []),
        "minor_polish_issues": list(val.get("minor_polish_issues") or []),
        "strengths": list(val.get("strengths") or val.get("points_forts_fr") or []),
        "conversation_id": conv_id,
    }


def _estimate_payload_bytes(obj):
    return arena_core.estimate_payload_bytes(obj)


async def safe_run_agent(
    phase_name,
    prompt,
    schema,
    role,
    workspace="inherit",
    model=None,
    retries=0,
    detail_fr="",
    studio_id="",
    type_name="self",
    transient_retries=2,
    is_focused=False,
    wave_quota_state=None,
):
    chosen_model = model or model_tier
    chosen_type = arena_core.resolve_worker_type_name(
        phase_name,
        requested_type=type_name,
        requires_write=(workspace != "inherit"),
    )
    attempts = max(1, int(retries) + 1)
    max_transient = max(0, int(transient_retries))
    agent_key = next_agent_key(phase_name)
    active_workspace = workspace
    emit_live(
        "agent_started",
        {
            "agent_key": agent_key,
            "stage_id": phase_name,
            "role": role,
            "model": chosen_model,
            "type_name": chosen_type,
            "workspace": active_workspace,
            "studio_id": studio_id,
            "detail_fr": detail_fr or f"Starting {role}",
        },
    )
    last_err = ""
    base_prompt = prompt
    active_tag_key = agent_key
    tagged_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
    active_prompt = tagged_prompt
    active_type = chosen_type
    omit_type_kw = False
    fallback_used = False
    workspace_fallback_used = False
    stall_recovery_attempt = 0
    retry_seq = 0
    overall_t0 = time.monotonic()
    last_conv_id = None
    was_stalled = False
    attempt = 0
    transient_attempt = 0
    base_bounds = arena_core.resolve_agent_timeouts(
        phase_name,
        active_studios=active_studios,
        stall_override=agent_stall_timeout_override,
        hard_override=agent_hard_timeout_override,
        poll_override=agent_watchdog_poll_override,
        is_focused=is_focused,
    )
    cur_stall_lim = base_bounds["stall_timeout_s"]
    cur_init_lim = base_bounds["initial_think_timeout_s"]
    cur_hard_lim = base_bounds["hard_timeout_s"]

    def _finish_quota_short_circuit(q_err, q_delay, q_reason, err_text, log_msg, *, deferred=False):
        arena_core.trip_wave_quota_state(wave_quota_state, q_err)
        emit_live(
            "agent_finished",
            {
                "agent_key": agent_key,
                "stage_id": phase_name,
                "role": role,
                "model": chosen_model,
                "type_name": active_type,
                "workspace": active_workspace,
                "workspace_fallback": workspace_fallback_used,
                "studio_id": studio_id,
                "ok": False,
                "stalled": False,
                "quota_exhausted": True,
                "quota_reason": q_reason,
                "retry_after_s": q_delay["delay_s"],
                "resume_at_iso": q_delay["resume_at_iso"],
                "duration_s": round(time.monotonic() - overall_t0, 2),
                "conversation_id": last_conv_id,
                "error": str(err_text or "")[:220],
            },
        )
        log(log_msg)
        return {
            "ok": False,
            "label": role,
            "stalled": False,
            "timed_out": False,
            "quota_exhausted": True,
            **({"quota_deferred": True} if deferred else {}),
            "quota_reason": q_reason,
            "retry_after_s": q_delay["delay_s"],
            "resume_at_iso": q_delay["resume_at_iso"],
            "quota_source": q_delay["source"],
            "quota_error": q_err,
            "error": str(err_text or "")[:300],
            "workspace_used": active_workspace,
            "workspace_fallback": workspace_fallback_used,
        }

    while attempt < attempts:
        if isinstance(wave_quota_state, dict) and wave_quota_state.get("hit"):
            w_err = wave_quota_state.get("error") or RuntimeError("Wave quota limit reached")
            q_err, q_delay, q_reason = _build_quota_error_from_exc(
                w_err, phase_name, role, attempt=quota_wait_cycles_session
            )
            return _finish_quota_short_circuit(
                q_err,
                q_delay,
                q_reason,
                "Short-circuited before launch: sibling agent in wave hit quota limit",
                f"[QUOTA] Agent '{role}' short-circuited before launch (wave quota already tripped).",
                deferred=True,
            )
        t0 = time.monotonic()
        attempt_wall_t0 = time.time()
        a = None
        _ledger = globals().get("_run_ledger")
        if _ledger is not None:
            _l_warns = _ledger.record(phase_name, agent_key, allow_retry_idx=retry_seq + stall_recovery_attempt)
            if _l_warns:
                log(f"[RUN-LEDGER] {', '.join(_l_warns)}")
        _prompt_bytes = _estimate_payload_bytes(active_prompt)
        try:
            if omit_type_kw:
                a = agent(active_prompt, schema=schema, role=role, workspace=active_workspace, model=chosen_model)
            else:
                a = agent(
                    active_prompt,
                    schema=schema,
                    role=role,
                    type_name=active_type,
                    workspace=active_workspace,
                    model=chosen_model,
                )
            val = await await_with_stall_watchdog(
                a,
                phase_name,
                role,
                active_tag_key,
                get_conv_id=lambda _a=a: getattr(_a, "conversation_id", None),
                min_mtime=attempt_wall_t0 - 5.0,
                stall_timeout_s=cur_stall_lim,
                hard_timeout_s=cur_hard_lim,
                initial_think_timeout_s=cur_init_lim,
                is_focused=is_focused,
                hard_override_explicit=(agent_hard_timeout_override is not None),
            )
            dur = round(time.monotonic() - t0, 2)
            conv_id = getattr(a, "conversation_id", None)
            if conv_id:
                last_conv_id = conv_id
            _tokens = arena_core.read_token_usage(_tokens_used_fn, a)
            telemetry.record(
                phase_name=phase_name,
                role=role,
                model=chosen_model,
                duration_s=dur,
                ok=True,
                retries=attempt + transient_attempt + stall_recovery_attempt,
                conversation_id=conv_id,
                type_name=active_type,
                prompt_bytes=_prompt_bytes,
                output_bytes=_estimate_payload_bytes(val),
                tokens=_tokens,
            )
            summary_fr = ""
            if isinstance(val, dict):
                summary_fr = arena_core.truncate_clean_boundary(
                    str(
                        val.get("verdict_summary")
                        or val.get("verdict_fr")
                        or val.get("summary")
                        or val.get("verdict")
                        or val.get("visual_rationale_fr")
                        or val.get("sharpened_task")
                        or ""
                    ),
                    220,
                )
            judge_partial = _extract_judge_partial(val, phase_name, role, conv_id)
            emit_live(
                "agent_finished",
                {
                    "agent_key": agent_key,
                    "stage_id": phase_name,
                    "role": role,
                    "model": chosen_model,
                    "type_name": active_type,
                    "workspace": active_workspace,
                    "workspace_fallback": workspace_fallback_used,
                    "studio_id": studio_id,
                    "ok": True,
                    "duration_s": dur,
                    "conversation_id": conv_id,
                    **({"tokens": _tokens} if _tokens else {}),
                    "summary_fr": summary_fr,
                    **(
                        {
                            "recovered_from_stall": True,
                            "stall_recovery_attempts": stall_recovery_attempt,
                        }
                        if stall_recovery_attempt > 0
                        else {}
                    ),
                    **({"judge_partial": judge_partial} if judge_partial else {}),
                },
            )
            return {
                "ok": True,
                "label": role,
                "value": val,
                "conversation_id": conv_id,
                "type_name": active_type,
                "workspace_used": active_workspace,
                "workspace_fallback": workspace_fallback_used,
                "recovered_from_stall": stall_recovery_attempt > 0,
            }
        except arena_core.AgentStallError as exc:
            last_err = str(exc)
            was_stalled = True
            dur = round(time.monotonic() - t0, 2)
            conv_id = getattr(a, "conversation_id", None) if a is not None else None
            if conv_id:
                last_conv_id = conv_id
            telemetry.record(
                phase_name=phase_name,
                role=role,
                model=chosen_model,
                duration_s=dur,
                ok=False,
                retries=attempt + transient_attempt + stall_recovery_attempt,
                conversation_id=conv_id,
                error=last_err,
                type_name=active_type,
                stalled=True,
            )
            emit_live(
                "agent_stalled",
                {
                    "agent_key": agent_key,
                    "stage_id": phase_name,
                    "role": role,
                    "kind": exc.kind,
                    "elapsed_s": exc.elapsed_s,
                    "idle_s": exc.idle_s,
                    "stall_timeout_s": cur_stall_lim,
                    "hard_timeout_s": cur_hard_lim,
                    "recovery_attempt": stall_recovery_attempt + 1 if (recover_on_stall and stall_recovery_attempt < 1) else 0,
                },
            )
            if recover_on_stall and stall_recovery_attempt < 1:
                stall_recovery_attempt += 1
                active_tag_key = f"{agent_key}_rec{stall_recovery_attempt}"
                is_heavy_media = arena_core.is_heavy_media_studios(active_studios)
                if not (is_heavy_media and agent_stall_timeout_override is None):
                    cur_stall_lim = round(max(0.05, cur_stall_lim * 0.75), 3)
                    cur_init_lim = cur_stall_lim
                    cur_hard_lim = round(max(cur_stall_lim, cur_hard_lim * 0.75), 3)
                log(
                    f"[ANTI-HANG] Agent '{role}' stopped after {exc.kind} ({dur:.1f}s); "
                    f"launching 1 focused recovery attempt (stall={cur_stall_lim:.1f}s, hard={cur_hard_lim:.1f}s)."
                )
                if not base_prompt.startswith("Recovery Mode:"):
                    base_prompt = (
                        "Recovery Mode: The prior attempt froze silently without completing. "
                        "Skip redundant exploration, execute ONLY your core assignment directly, put strict bounded timeouts "
                        "on every shell command or probe, run long renders/exports incrementally per file with visible progress logs, "
                        "and call finish promptly.\n\n"
                        f"{base_prompt}"
                    )
                active_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
                continue
            log(f"[ANTI-HANG] Agent '{role}' timed out ({exc.kind}); releasing peer wave and handing off to fallback.")
            break
        except Exception as exc:
            last_err = str(exc)
            dur = round(time.monotonic() - t0, 2)
            conv_id = getattr(a, "conversation_id", None) if a is not None else None
            if conv_id:
                last_conv_id = conv_id
            telemetry.record(
                phase_name=phase_name,
                role=role,
                model=chosen_model,
                duration_s=dur,
                ok=False,
                retries=attempt + transient_attempt + stall_recovery_attempt,
                conversation_id=conv_id,
                error=last_err,
                type_name=active_type,
            )
            is_type_kw_err = isinstance(exc, TypeError) and "type_name" in last_err.lower()
            if arena_core.is_unsupported_agent_type_error(exc) and (
                (active_type != "self" and not fallback_used) or not omit_type_kw
            ):
                if active_type != "self" and not is_type_kw_err and not fallback_used:
                    fallback_used = True
                    log(f"[ROUTING-FALLBACK] Agent '{role}' unavailable as '{active_type}'; retrying once as 'self'.")
                    active_type = "self"
                else:
                    fallback_used = True
                    omit_type_kw = True
                    log(f"[ROUTING-FALLBACK] Harness rejected type_name for '{role}'; retrying once without type_name.")
                    active_type = "self"
                retry_seq += 1
                active_tag_key = f"{agent_key}_r{retry_seq}"
                active_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
                continue
            if active_workspace != "inherit" and not workspace_fallback_used and arena_core.is_workspace_share_error(exc):
                workspace_fallback_used = True
                log(
                    f"[WORKSPACE-FALLBACK] Agent '{role}' failed with workspace='{active_workspace}'; "
                    "retrying once with workspace='inherit'."
                )
                active_workspace = "inherit"
                retry_seq += 1
                active_tag_key = f"{agent_key}_r{retry_seq}"
                base_prompt = (
                    "Workspace fallback: Isolated share workspace is unavailable; running on inherit. "
                    "Do NOT edit shared workspace files directly; return exact unified diff patches and test plan in solution.\n\n"
                    f"{prompt}"
                )
                active_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
                continue
            _wave_hit_now = isinstance(wave_quota_state, dict) and bool(wave_quota_state.get("hit"))
            _is_rate_limit_err = _is_quota_exc(exc) or arena_core.is_quota_or_rate_limit_error(last_err)
            _is_transient_err = arena_core.is_transient_transport_error(exc)
            _is_long_quota = _is_quota_exc(exc) or (_is_rate_limit_err and not _is_transient_err)
            if _is_long_quota or (_wave_hit_now and (_is_rate_limit_err or _is_transient_err)):
                q_src = exc if _is_rate_limit_err else (wave_quota_state.get("error") or exc)
                q_err, q_delay, q_reason = _build_quota_error_from_exc(
                    q_src, phase_name, role, attempt=quota_wait_cycles_session
                )
                return _finish_quota_short_circuit(
                    q_err,
                    q_delay,
                    q_reason,
                    last_err,
                    f"[QUOTA] Agent '{role}' intercepted quota limit ({q_reason[:120]}; retry_after={q_delay['delay_s']}s).",
                )
            if _is_rate_limit_err:
                q_err, q_delay, q_reason = _build_quota_error_from_exc(
                    exc, phase_name, role, attempt=quota_wait_cycles_session
                )
                _wave_tripped = arena_core.record_wave_rate_limit_hit(wave_quota_state, q_err, threshold=2)
                _rl_retry_cap = min(1, max_transient)
                if _wave_tripped or transient_attempt >= _rl_retry_cap:
                    return _finish_quota_short_circuit(
                        q_err,
                        q_delay,
                        q_reason,
                        last_err,
                        f"[QUOTA] Agent '{role}' short-circuited HTTP 429 retry loop "
                        f"({q_reason[:120]}; retry_after={q_delay['delay_s']}s).",
                    )
                backoff_s = 2.0 * (2 ** transient_attempt)
                transient_attempt += 1
                retry_seq += 1
                active_tag_key = f"{agent_key}_r{retry_seq}"
                active_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
                log(
                    f"[AUTO-RETRY] Agent '{role}' hit isolated HTTP 429; "
                    f"waiting {int(backoff_s)}s for 1 bounded retry (attempt {transient_attempt}/{_rl_retry_cap})."
                )
                if await arena_core.wait_backoff_or_wave_quota(backoff_s, wave_quota_state):
                    w_err = (wave_quota_state or {}).get("error") or q_err
                    q_err_w, q_delay_w, q_reason_w = _build_quota_error_from_exc(
                        w_err, phase_name, role, attempt=quota_wait_cycles_session
                    )
                    return _finish_quota_short_circuit(
                        q_err_w,
                        q_delay_w,
                        q_reason_w,
                        last_err,
                        f"[QUOTA] Agent '{role}' aborted HTTP 429 retry after wave quota flag tripped.",
                        deferred=True,
                    )
                continue
            if _is_transient_err and transient_attempt < max_transient:
                backoff_s = 2.0 * (2 ** transient_attempt)
                transient_attempt += 1
                retry_seq += 1
                active_tag_key = f"{agent_key}_r{retry_seq}"
                active_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
                log(
                    f"[AUTO-RETRY] Agent '{role}' hit transient transport error; "
                    f"retrying in {int(backoff_s)}s (attempt {transient_attempt}/{max_transient})."
                )
                if await arena_core.wait_backoff_or_wave_quota(backoff_s, wave_quota_state):
                    w_err = (wave_quota_state or {}).get("error") or RuntimeError("Wave quota limit reached")
                    q_err_w, q_delay_w, q_reason_w = _build_quota_error_from_exc(
                        w_err, phase_name, role, attempt=quota_wait_cycles_session
                    )
                    return _finish_quota_short_circuit(
                        q_err_w,
                        q_delay_w,
                        q_reason_w,
                        last_err,
                        f"[QUOTA] Agent '{role}' aborted transient retry after wave quota flag tripped.",
                        deferred=True,
                    )
                continue
            attempt += 1
            if attempt < attempts:
                retry_seq += 1
                active_tag_key = f"{agent_key}_r{retry_seq}"
                active_prompt = arena_core.attach_arena_tag(base_prompt, run_id, active_tag_key)
    emit_live(
        "agent_finished",
        {
            "agent_key": agent_key,
            "stage_id": phase_name,
            "role": role,
            "model": chosen_model,
            "type_name": active_type,
            "workspace": active_workspace,
            "workspace_fallback": workspace_fallback_used,
            "studio_id": studio_id,
            "ok": False,
            "stalled": was_stalled,
            "duration_s": round(time.monotonic() - overall_t0, 2),
            "conversation_id": last_conv_id,
            "error": last_err[:220],
        },
    )
    log(f"[ANTI-CRASH] Agent '{role}' skipped: {arena_core.strip_long_dashes(last_err)[:160]}")
    return {
        "ok": False,
        "label": role,
        "stalled": was_stalled,
        "timed_out": was_stalled,
        "error": last_err[:300],
        "workspace_used": active_workspace,
        "workspace_fallback": workspace_fallback_used,
    }


async def safe_call_stateful_agent(
    handle,
    phase_name,
    turn_prompt,
    schema,
    role,
    model_label,
    detail_fr="",
    fallback_tag_key=None,
    known_conv_id=None,
    transient_retries=2,
    wave_quota_state=None,
):
    agent_key = next_agent_key(phase_name)
    if handle is None:
        return {"ok": False, "label": role, "error": "stateful agent handle unavailable"}
    emit_live(
        "agent_started",
        {
            "agent_key": agent_key,
            "stage_id": phase_name,
            "role": role,
            "model": model_label,
            "detail_fr": detail_fr or f"Auditing with {role}",
        },
    )
    overall_t0 = time.monotonic()
    max_transient = max(0, int(transient_retries))
    transient_attempt = 0
    last_err = ""
    last_conv_id = getattr(handle, "conversation_id", None) or known_conv_id
    was_stalled = False

    def _finish_stateful_quota(q_err, q_delay, q_reason, err_text, log_msg, *, deferred=False):
        arena_core.trip_wave_quota_state(wave_quota_state, q_err)
        emit_live(
            "agent_finished",
            {
                "agent_key": agent_key,
                "stage_id": phase_name,
                "role": role,
                "model": model_label,
                "ok": False,
                "stalled": False,
                "quota_exhausted": True,
                "quota_reason": q_reason,
                "retry_after_s": q_delay["delay_s"],
                "resume_at_iso": q_delay["resume_at_iso"],
                "duration_s": round(time.monotonic() - overall_t0, 2),
                "conversation_id": last_conv_id,
                "error": str(err_text or "")[:220],
            },
        )
        log(log_msg)
        return {
            "ok": False,
            "label": role,
            "stalled": False,
            "timed_out": False,
            "quota_exhausted": True,
            **({"quota_deferred": True} if deferred else {}),
            "quota_reason": q_reason,
            "retry_after_s": q_delay["delay_s"],
            "resume_at_iso": q_delay["resume_at_iso"],
            "quota_source": q_delay["source"],
            "quota_error": q_err,
            "error": str(err_text or "")[:300],
        }

    while True:
        if isinstance(wave_quota_state, dict) and wave_quota_state.get("hit"):
            w_err = wave_quota_state.get("error") or RuntimeError("Wave quota limit reached")
            q_err, q_delay, q_reason = _build_quota_error_from_exc(
                w_err, phase_name, role, attempt=quota_wait_cycles_session
            )
            return _finish_stateful_quota(
                q_err,
                q_delay,
                q_reason,
                "Short-circuited before launch: sibling agent in wave hit quota limit",
                f"[QUOTA] Stateful agent '{role}' short-circuited before launch (wave quota already tripped).",
                deferred=True,
            )
        t0 = time.monotonic()
        active_key = agent_key if transient_attempt == 0 else f"{agent_key}_r{transient_attempt}"
        tagged_turn = arena_core.attach_arena_tag(turn_prompt, run_id, active_key)
        _ledger = globals().get("_run_ledger")
        if _ledger is not None:
            _l_warns = _ledger.record(phase_name, agent_key, allow_retry_idx=transient_attempt)
            if _l_warns:
                log(f"[RUN-LEDGER] {', '.join(_l_warns)}")
        _turn_bytes = _estimate_payload_bytes(tagged_turn)
        pre_cid = getattr(handle, "conversation_id", None) or known_conv_id or last_conv_id
        initial_sig = None
        if pre_cid:
            pre_path = await asyncio.to_thread(
                arena_core.find_agent_transcript_file, run_id, active_key, brain_dir=brain_dir, conv_id=pre_cid, min_mtime=run_wall_t0 - 5.0
            )
            if pre_path:
                initial_sig = arena_core.read_transcript_progress_signature(pre_path)
        turn_call = None
        _tokens_before = arena_core.read_token_usage(_tokens_used_fn, handle)
        try:
            turn_call = handle(tagged_turn, schema)
            val = await await_with_stall_watchdog(
                turn_call,
                phase_name,
                role,
                active_key,
                get_conv_id=lambda _h=handle, _t=turn_call, _k=pre_cid: (
                    getattr(_t, "conversation_id", None)
                    or getattr(_h, "conversation_id", None)
                    or _k
                ),
                fallback_tag_key=fallback_tag_key,
                min_mtime=run_wall_t0 - 5.0,
                initial_sig=initial_sig,
            )
            dur = round(time.monotonic() - t0, 2)
            conv_id = (
                getattr(turn_call, "conversation_id", None)
                or getattr(handle, "conversation_id", None)
                or pre_cid
            )
            _tokens = arena_core.read_token_usage(_tokens_used_fn, handle, baseline=_tokens_before)
            telemetry.record(
                phase_name=phase_name,
                role=role,
                model=model_label,
                duration_s=dur,
                ok=True,
                retries=transient_attempt,
                conversation_id=conv_id,
                prompt_bytes=_turn_bytes,
                output_bytes=_estimate_payload_bytes(val),
                tokens=_tokens,
            )
            summary_fr = (
                arena_core.truncate_clean_boundary(
                    str(val.get("verdict_summary") or val.get("verdict_fr") or val.get("verdict") or ""), 220
                )
                if isinstance(val, dict)
                else ""
            )
            judge_partial = _extract_judge_partial(val, phase_name, role, conv_id)
            emit_live(
                "agent_finished",
                {
                    "agent_key": agent_key,
                    "stage_id": phase_name,
                    "role": role,
                    "model": model_label,
                    "ok": True,
                    "duration_s": dur,
                    "conversation_id": conv_id,
                    **({"tokens": _tokens} if _tokens else {}),
                    "summary_fr": summary_fr,
                    **({"judge_partial": judge_partial} if judge_partial else {}),
                },
            )
            return {"ok": True, "label": role, "value": val, "conversation_id": conv_id}
        except arena_core.AgentStallError as exc:
            last_err = str(exc)
            was_stalled = True
            dur = round(time.monotonic() - t0, 2)
            conv_id = getattr(handle, "conversation_id", None) or pre_cid
            if conv_id:
                last_conv_id = conv_id
            telemetry.record(
                phase_name=phase_name,
                role=role,
                model=model_label,
                duration_s=dur,
                ok=False,
                retries=transient_attempt,
                conversation_id=conv_id,
                error=last_err,
                stalled=True,
            )
            st_bounds = arena_core.resolve_agent_timeouts(
                phase_name,
                active_studios=active_studios,
                stall_override=agent_stall_timeout_override,
                hard_override=agent_hard_timeout_override,
                poll_override=agent_watchdog_poll_override,
            )
            emit_live(
                "agent_stalled",
                {
                    "agent_key": agent_key,
                    "stage_id": phase_name,
                    "role": role,
                    "kind": exc.kind,
                    "elapsed_s": exc.elapsed_s,
                    "idle_s": exc.idle_s,
                    "stall_timeout_s": st_bounds["stall_timeout_s"],
                    "hard_timeout_s": st_bounds["hard_timeout_s"],
                    "recovery_attempt": 1 if recover_on_stall else 0,
                },
            )
            log(f"[ANTI-HANG] Stateful agent '{role}' timed out ({exc.kind}); handing off cleanly.")
            break
        except Exception as exc:
            last_err = str(exc)
            dur = round(time.monotonic() - t0, 2)
            conv_id = getattr(handle, "conversation_id", None) or pre_cid
            if conv_id:
                last_conv_id = conv_id
            telemetry.record(
                phase_name=phase_name,
                role=role,
                model=model_label,
                duration_s=dur,
                ok=False,
                retries=transient_attempt,
                conversation_id=conv_id,
                error=last_err,
            )
            _wave_hit_now = isinstance(wave_quota_state, dict) and bool(wave_quota_state.get("hit"))
            _is_rate_limit_err = _is_quota_exc(exc) or arena_core.is_quota_or_rate_limit_error(last_err)
            _is_transient_err = arena_core.is_transient_transport_error(exc)
            _is_long_quota = _is_quota_exc(exc) or (_is_rate_limit_err and not _is_transient_err)
            if _is_long_quota or (_wave_hit_now and (_is_rate_limit_err or _is_transient_err)):
                q_src = exc if _is_rate_limit_err else (wave_quota_state.get("error") or exc)
                q_err, q_delay, q_reason = _build_quota_error_from_exc(
                    q_src, phase_name, role, attempt=quota_wait_cycles_session
                )
                return _finish_stateful_quota(
                    q_err,
                    q_delay,
                    q_reason,
                    last_err,
                    f"[QUOTA] Stateful agent '{role}' intercepted quota limit ({q_reason[:120]}; retry_after={q_delay['delay_s']}s).",
                )
            if _is_rate_limit_err:
                q_err, q_delay, q_reason = _build_quota_error_from_exc(
                    exc, phase_name, role, attempt=quota_wait_cycles_session
                )
                _wave_tripped = arena_core.record_wave_rate_limit_hit(wave_quota_state, q_err, threshold=2)
                _rl_retry_cap = min(1, max_transient)
                if _wave_tripped or transient_attempt >= _rl_retry_cap:
                    return _finish_stateful_quota(
                        q_err,
                        q_delay,
                        q_reason,
                        last_err,
                        f"[QUOTA] Stateful agent '{role}' short-circuited HTTP 429 retry loop "
                        f"({q_reason[:120]}; retry_after={q_delay['delay_s']}s).",
                    )
                backoff_s = 2.0 * (2 ** transient_attempt)
                transient_attempt += 1
                log(
                    f"[AUTO-RETRY] Stateful agent '{role}' hit isolated HTTP 429; "
                    f"waiting {int(backoff_s)}s for 1 bounded retry (attempt {transient_attempt}/{_rl_retry_cap})."
                )
                if await arena_core.wait_backoff_or_wave_quota(backoff_s, wave_quota_state):
                    w_err = (wave_quota_state or {}).get("error") or q_err
                    q_err_w, q_delay_w, q_reason_w = _build_quota_error_from_exc(
                        w_err, phase_name, role, attempt=quota_wait_cycles_session
                    )
                    return _finish_stateful_quota(
                        q_err_w,
                        q_delay_w,
                        q_reason_w,
                        last_err,
                        f"[QUOTA] Stateful agent '{role}' aborted HTTP 429 retry after wave quota flag tripped.",
                        deferred=True,
                    )
                continue
            if _is_transient_err and transient_attempt < max_transient:
                backoff_s = 2.0 * (2 ** transient_attempt)
                transient_attempt += 1
                log(
                    f"[AUTO-RETRY] Stateful agent '{role}' hit transient transport error; "
                    f"retrying in {int(backoff_s)}s (attempt {transient_attempt}/{max_transient})."
                )
                if await arena_core.wait_backoff_or_wave_quota(backoff_s, wave_quota_state):
                    w_err = (wave_quota_state or {}).get("error") or RuntimeError("Wave quota limit reached")
                    q_err_w, q_delay_w, q_reason_w = _build_quota_error_from_exc(
                        w_err, phase_name, role, attempt=quota_wait_cycles_session
                    )
                    return _finish_stateful_quota(
                        q_err_w,
                        q_delay_w,
                        q_reason_w,
                        last_err,
                        f"[QUOTA] Stateful agent '{role}' aborted transient retry after wave quota flag tripped.",
                        deferred=True,
                    )
                continue
            log(f"[ANTI-CRASH] Stateful agent '{role}' skipped: {arena_core.strip_long_dashes(last_err)[:160]}")
            break

    emit_live(
        "agent_finished",
        {
            "agent_key": agent_key,
            "stage_id": phase_name,
            "role": role,
            "model": model_label,
            "ok": False,
            "stalled": was_stalled,
            "duration_s": round(time.monotonic() - overall_t0, 2),
            "conversation_id": last_conv_id,
            "error": last_err[:220],
        },
    )
    return {
        "ok": False,
        "label": role,
        "stalled": was_stalled,
        "timed_out": was_stalled,
        "error": last_err[:300],
    }


def persist_state(run_id, state_dict):
    if not checkpoint_enabled:
        return None
    try:
        return arena_core.save_checkpoint(run_id, state_dict, runs_dir=runs_dir, max_runs=20)
    except Exception:
        return None


def _build_resume_args():
    ra = {
        "task": raw_task,
        "resume_run_id": run_id,
        "profile": requested_profile,
        "studios": requested_studios,
        "execution_mode": requested_execution_mode,
        "apply_to_workspace": apply_to_workspace,
        "workspace_mode": workspace_mode,
        "git_safety": git_safety,
        "backup_safety": backup_safety,
        "save_memory": save_memory,
        "requires_concrete_proof": requires_concrete_proof,
        **({"require_launch_proof": bool(args.get("require_launch_proof"))} if "require_launch_proof" in args else {}),
        "require_visual_proof": require_visual_proof,
        "strict_world_benchmark": strict_world_benchmark,
        "checkpoint_enabled": checkpoint_enabled,
        "target_score": target_score,
        "max_rounds": max_rounds,
        "quota_auto_resume": quota_auto_resume,
        "quota_max_wait_minutes": quota_max_wait_minutes,
        "quota_max_wait_cycles": quota_max_wait_cycles,
        "quota_poll_seconds": quota_poll_seconds,
        "quota_default_wait_seconds": quota_default_wait_seconds,
    }
    if args.get("runs_dir"):
        ra["runs_dir"] = runs_dir
    if _explicit_work_dir or (cwd and os.path.normcase(os.path.abspath(cwd)) != os.path.normcase(os.path.abspath(os.getcwd()))):
        ra["work_dir"] = cwd
    if _explicit_mem_dir:
        ra["memory_dir"] = _explicit_mem_dir
    if args.get("studio_profiles_path"):
        ra["studio_profiles_path"] = studio_profiles_path
    if args.get("brain_dir"):
        ra["brain_dir"] = brain_dir
    if explicit_agents_arg is not None:
        ra["agents"] = explicit_agents_arg
    if explicit_judges_arg is not None:
        ra["judges_count"] = judges_count
    if max_wall_minutes is not None:
        ra["max_wall_minutes"] = max_wall_minutes
    if requested_wave_size is not None:
        ra["wave_size"] = requested_wave_size
    if arg_goal_title:
        ra["goal_title"] = arg_goal_title
    if arg_goal_subtitle:
        ra["goal_subtitle"] = arg_goal_subtitle
    if preplanned_tracks and args.get("tracks"):
        ra["tracks"] = args.get("tracks")
    if custom_angles:
        ra["angles"] = custom_angles
    if model_tier and model_tier != "inherit":
        ra["model"] = model_tier
    if devil_model and devil_model != model_tier:
        ra["devil_model"] = devil_model
    if parent_conv_id:
        ra["parent_conversation_id"] = parent_conv_id
    return ra


def _get_completed_tracks_list():
    if _completed_tracks_by_idx:
        return [dict(_completed_tracks_by_idx[k]) for k in sorted(_completed_tracks_by_idx.keys())]
    return list(state.get("completed_tracks") or [])


def _get_pending_tracks_list():
    if state.get("champion_v1") or not _active_angles_ref:
        return []
    pending = []
    for idx_i, ang_i in enumerate(_active_angles_ref, start=1):
        if idx_i not in _completed_tracks_by_idx:
            ang_name = arena_core._strip_raw_md_symbols(
                ((ang_i.get("angle_name") or ang_i.get("name")) if isinstance(ang_i, dict) else "")
                or f"Track {idx_i}"
            )
            pending.append({
                "index": idx_i,
                "track_id": f"track_{idx_i}",
                "angle_name": ang_name,
                "name": ang_name,
                "owned_scope": arena_core._strip_raw_md_symbols((ang_i.get("owned_scope") if isinstance(ang_i, dict) else "") or ""),
            })
    return pending


def _persist_resume_checkpoint(
    status="running",
    *,
    paused_stage="",
    quota_reason="",
    resume_after_s=0,
    resume_at_iso="",
    auto_resume_enabled=None,
    force_write=False,
):
    status_val = str(status or "running").strip().lower() or "running"
    is_paused = status_val == "paused_quota"
    completed_list = _get_completed_tracks_list()
    pending_list = _get_pending_tracks_list()
    groups_list = list(_completed_groups_records)
    cur_round = int(_current_round_num or 0)
    r_args = _build_resume_args()
    eff_auto_resume = bool(quota_auto_resume) if auto_resume_enabled is None else bool(auto_resume_enabled)
    eff_paused_stage = str(paused_stage or _current_stage_id or "unknown") if is_paused else str(_current_stage_id or "")
    eff_quota_reason = str(quota_reason or "") if is_paused else ""
    eff_resume_after_s = max(0, int(round(float(resume_after_s or 0)))) if is_paused else 0
    eff_resume_at_iso = str(resume_at_iso or "") if is_paused else ""

    ckpt = arena_core.build_resume_checkpoint(
        run_id=run_id,
        status=status_val,
        raw_task=raw_task,
        workspace_cwd=cwd,
        paused_stage=eff_paused_stage,
        quota_reason=eff_quota_reason,
        resume_after_s=eff_resume_after_s,
        resume_at_iso=eff_resume_at_iso,
        quota_wait_attempts=int(quota_wait_attempts),
        completed_tracks=completed_list,
        pending_tracks=pending_list,
        completed_groups=groups_list,
        current_round=cur_round,
        best_git_tree=best_git_tree,
        resume_args=r_args,
        auto_resume_enabled=eff_auto_resume,
        run_dir=run_dir,
        execution_mode=execution_mode,
        profile=profile_name,
        active_studios=active_studios,
        goal_title=effective_goal_title,
        goal_subtitle=effective_goal_subtitle,
    )

    state["status"] = status_val
    state["completed_tracks"] = completed_list
    state["pending_tracks"] = pending_list
    state["completed_groups"] = groups_list
    state["current_round"] = cur_round
    state["quota_wait_attempts"] = int(quota_wait_attempts)
    state["quota_auto_resume"] = bool(quota_auto_resume)
    state["resume_args"] = r_args
    if best_git_tree:
        state["best_git_tree"] = best_git_tree
        state["best_git_files"] = sorted(best_git_files) if best_git_files else []
    if is_paused:
        state["paused_stage"] = eff_paused_stage
        state["quota_reason"] = str(ckpt.get("quota_reason") or eff_quota_reason)
        state["resume_after_s"] = int(ckpt.get("resume_after_s") or eff_resume_after_s)
        state["resume_at_iso"] = str(ckpt.get("resume_at_iso") or eff_resume_at_iso)
        state["quota_pause"] = ckpt.get("quota_pause")
    else:
        state["paused_stage"] = ""
        state["quota_reason"] = ""
        state["resume_after_s"] = 0
        state["resume_at_iso"] = ""
        state["quota_pause"] = None

    if checkpoint_enabled or force_write:
        try:
            arena_core.save_checkpoint(run_id, state, runs_dir=runs_dir, max_runs=20)
        except Exception:
            pass
        try:
            arena_core.save_resume_checkpoint(run_id, ckpt, runs_dir=runs_dir)
        except Exception:
            pass
    return ckpt


def _extract_quota_error_from_outcomes(outcomes, fallback_stage_id):
    best_q = None
    best_delay = -1
    for out in outcomes or []:
        q_cand = None
        if isinstance(out, dict) and out.get("quota_exhausted"):
            q_cand = out.get("quota_error")
            if q_cand is None:
                q_cand, _, _ = _build_quota_error_from_exc(
                    RuntimeError(out.get("quota_reason") or out.get("error") or "Quota limit reached"),
                    fallback_stage_id,
                    out.get("label") or fallback_stage_id,
                    attempt=quota_wait_cycles_session,
                )
        elif isinstance(out, BaseException) and (_is_quota_exc(out) or arena_core.is_quota_or_rate_limit_error(str(out))):
            q_cand, _, _ = _build_quota_error_from_exc(
                out, fallback_stage_id, fallback_stage_id, attempt=quota_wait_cycles_session
            )
        if q_cand is not None:
            d_s = int(getattr(q_cand, "retry_after_s", 0) or 0)
            if best_q is None or d_s > best_delay:
                best_q = q_cand
                best_delay = d_s
    return best_q


async def handle_quota_pause_or_wait(q_err, paused_stage):
    """Wave-coordinated 0-token cancellable quota wait, or clean QuotaExhaustedError handoff."""
    global quota_wait_cycles_session, quota_wait_attempts, _current_stage_id
    _current_stage_id = str(paused_stage or _current_stage_id or "unknown")
    clean_reason = arena_core.sanitize_quota_reason(getattr(q_err, "reason", "") or str(q_err))
    raw_err = str(getattr(q_err, "raw_error", "") or str(q_err) or clean_reason)
    min_w, buf_s = _quota_parse_bounds()
    parsed = arena_core.parse_quota_reset_delay_s(
        raw_err,
        default_wait_s=quota_default_wait_seconds,
        min_wait_s=min_w,
        max_wait_s=21600,
        buffer_s=buf_s,
        attempt=quota_wait_cycles_session,
    )
    delay_s = int(getattr(q_err, "retry_after_s", 0) or 0)
    resume_at_iso = str(getattr(q_err, "resume_at_iso", "") or "")
    if delay_s <= 0 or (
        quota_wait_cycles_session > 0 and str(parsed.get("source") or "") in ("default", "fallback_backoff")
    ):
        delay_s = int(parsed.get("delay_s") or quota_default_wait_seconds)
        resume_at_iso = str(parsed.get("resume_at_iso") or "")
    if not resume_at_iso:
        resume_at_iso = datetime.datetime.fromtimestamp(
            time.time() + max(1, delay_s), tz=datetime.timezone.utc
        ).isoformat(timespec="seconds").replace("+00:00", "Z")

    q_err.reason = clean_reason
    q_err.stage_id = _current_stage_id
    q_err.retry_after_s = int(delay_s)
    q_err.resume_at_iso = resume_at_iso

    max_wait_s_limit = max(0.0, float(quota_max_wait_minutes) * 60.0)
    can_wait_inline = bool(
        quota_auto_resume
        and quota_wait_cycles_session < quota_max_wait_cycles
        and max_wait_s_limit > 0.0
        and float(delay_s) <= max_wait_s_limit
    )
    if not can_wait_inline:
        raise q_err

    quota_wait_cycles_session += 1
    quota_wait_attempts += 1
    completed_cnt = len(_get_completed_tracks_list())
    pending_cnt = len(_get_pending_tracks_list())

    _persist_resume_checkpoint(
        status="paused_quota",
        paused_stage=_current_stage_id,
        quota_reason=clean_reason,
        resume_after_s=delay_s,
        resume_at_iso=resume_at_iso,
        auto_resume_enabled=True,
        force_write=True,
    )
    arena_core.update_latest_run_pointer(
        run_id,
        "paused_quota",
        raw_task=raw_task,
        extra={
            "profile": profile_name,
            "active_studios": active_studios,
            "execution_mode": execution_mode,
            "fast_start": fast_start_enabled,
            "paused_stage": _current_stage_id,
            "quota_reason": clean_reason,
            "resume_after_s": int(delay_s),
            "resume_at_iso": resume_at_iso,
            "quota_wait_attempts": int(quota_wait_attempts),
            "completed_tracks_count": completed_cnt,
            "pending_tracks_count": pending_cnt,
            **({"goal_title": effective_goal_title} if effective_goal_title else {}),
            **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
        },
        runs_dir=runs_dir,
    )
    emit_live(
        "quota_paused",
        {
            "status": "paused_quota",
            "stage_id": _current_stage_id,
            "paused_stage": _current_stage_id,
            "quota_reason": clean_reason,
            "reason": clean_reason,
            "resume_after_s": int(delay_s),
            "retry_after_s": int(delay_s),
            "resume_at_iso": resume_at_iso,
            "quota_wait_attempts": int(quota_wait_attempts),
            "wait_cycle": int(quota_wait_cycles_session),
            "max_wait_cycles": int(quota_max_wait_cycles),
            "auto_resume": True,
            "auto_resume_enabled": True,
            "handoff_ready": False,
            "completed_tracks_count": completed_cnt,
            "pending_tracks_count": pending_cnt,
            "current_round": int(_current_round_num or 0),
            "detail_fr": f"Quota limit reached; waiting {int(delay_s)}s (0 tokens) until {resume_at_iso}",
        },
    )
    log(
        f"[QUOTA-PAUSE] Stage '{_current_stage_id}' paused on quota "
        f"(cycle {quota_wait_cycles_session}/{quota_max_wait_cycles}, wait={int(delay_s)}s, "
        f"ETA={resume_at_iso}, completed={completed_cnt}, pending={pending_cnt}): {clean_reason[:140]}"
    )

    wait_t0 = time.monotonic()
    last_eta_flush = wait_t0
    last_steer_poll = wait_t0
    eta_flush_interval = 0.0 if float(delay_s) <= 60.0 else 30.0
    steer_poll_interval = 0.0 if float(quota_poll_seconds) < 2.0 else 15.0

    def _flush_eta(remaining_s_val):
        nonlocal last_eta_flush
        now_m = time.monotonic()
        if (now_m - last_eta_flush) < eta_flush_interval:
            return
        last_eta_flush = now_m
        rem_int = max(0, int(round(float(remaining_s_val))))
        _persist_resume_checkpoint(
            status="paused_quota",
            paused_stage=_current_stage_id,
            quota_reason=clean_reason,
            resume_after_s=rem_int,
            resume_at_iso=resume_at_iso,
            auto_resume_enabled=True,
            force_write=True,
        )
        arena_core.update_latest_run_pointer(
            run_id,
            "paused_quota",
            raw_task=raw_task,
            extra={
                "profile": profile_name,
                "active_studios": active_studios,
                "execution_mode": execution_mode,
                "fast_start": fast_start_enabled,
                "paused_stage": _current_stage_id,
                "quota_reason": clean_reason,
                "resume_after_s": rem_int,
                "resume_at_iso": resume_at_iso,
                "quota_wait_attempts": int(quota_wait_attempts),
                "completed_tracks_count": len(_get_completed_tracks_list()),
                "pending_tracks_count": len(_get_pending_tracks_list()),
                **({"goal_title": effective_goal_title} if effective_goal_title else {}),
                **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
            },
            runs_dir=runs_dir,
        )

    def _on_quota_tick(*tick_args, **tick_kwargs):
        rem_val = None
        if "remaining_s" in tick_kwargs:
            rem_val = tick_kwargs["remaining_s"]
        elif tick_args and isinstance(tick_args[0], dict) and "remaining_s" in tick_args[0]:
            rem_val = tick_args[0]["remaining_s"]
        if rem_val is None:
            rem_val = max(0.0, float(delay_s) - (time.monotonic() - wait_t0))
        _flush_eta(rem_val)

    async def _quota_sleep_step(step_s):
        nonlocal last_steer_poll
        await asyncio.sleep(step_s)
        if arena_core.is_run_cancelled_sentinel(run_id, runs_dir=runs_dir):
            return
        now_m = time.monotonic()
        if (now_m - last_steer_poll) >= steer_poll_interval:
            last_steer_poll = now_m
            try:
                await poll_live_followups(_current_stage_id)
            except Exception:
                pass
        rem_now = max(0.0, float(delay_s) - (time.monotonic() - wait_t0))
        _flush_eta(rem_now)

    wait_res = await arena_core.wait_for_quota_reset_async(
        delay_s,
        poll_s=quota_poll_seconds,
        cancel_check=lambda: arena_core.is_run_cancelled_sentinel(run_id, runs_dir=runs_dir),
        on_tick=_on_quota_tick,
        sleep_fn=_quota_sleep_step,
    )
    if isinstance(wait_res, dict) and wait_res.get("cancelled"):
        log(f"[QUOTA-CANCEL] User cancel sentinel detected during quota wait in '{_current_stage_id}'.")
        raise asyncio.CancelledError("Cancelled by user during quota wait")

    waited_s = float((wait_res or {}).get("waited_s") or round(time.monotonic() - wait_t0, 2))
    _persist_resume_checkpoint(status="running", force_write=True)
    arena_core.update_latest_run_pointer(
        run_id,
        "running",
        raw_task=raw_task,
        extra={
            "profile": profile_name,
            "active_studios": active_studios,
            "execution_mode": execution_mode,
            "fast_start": fast_start_enabled,
            "quota_wait_attempts": int(quota_wait_attempts),
            **({"goal_title": effective_goal_title} if effective_goal_title else {}),
            **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
        },
        runs_dir=runs_dir,
    )
    rem_pending_cnt = len(_get_pending_tracks_list())
    emit_live(
        "quota_resumed",
        {
            "status": "running",
            "stage_id": _current_stage_id,
            "paused_stage": _current_stage_id,
            "waited_s": round(waited_s, 2),
            "quota_wait_attempts": int(quota_wait_attempts),
            "wait_cycle": int(quota_wait_cycles_session),
            "completed_tracks_count": len(_get_completed_tracks_list()),
            "pending_tracks_count": rem_pending_cnt,
            "remaining_pending_tracks": rem_pending_cnt,
            "current_round": int(_current_round_num or 0),
            "detail_fr": f"Quota wait finished after {int(round(waited_s))}s; resuming {_current_stage_id}",
        },
    )
    log(
        f"[QUOTA-RESUME] Resuming '{_current_stage_id}' after {waited_s:.1f}s "
        f"(cycle {quota_wait_cycles_session}/{quota_max_wait_cycles})."
    )
    return "resumed"


def _deliverable_text(candidate):
    if not isinstance(candidate, dict):
        return str(candidate or "")
    return f"{candidate.get('summary', '')}\n{candidate.get('deliverable', '')}"


_git_ok, _git_top = arena_core.detect_git_repo_root(cwd) if (apply_to_workspace and git_safety) else (False, None)
git_enabled = bool(_git_ok)
git_root = _git_top if git_enabled else None
share_ok, share_reason = arena_core.can_use_workspace_share(cwd, git_enabled=git_enabled, git_root=git_root)
fast_start_pack = (
    arena_core.build_fast_start_director_pack(
        raw_task=raw_task,
        goal_title=arg_goal_title,
        goal_subtitle=arg_goal_subtitle,
        tracks=preplanned_tracks,
        sharpened_task=args.get("sharpened_task", ""),
        must_haves=args.get("must_haves"),
        verification_checks=args.get("verification_checks"),
        look_dev=args.get("look_dev", ""),
        shared_contracts=args.get("shared_contracts"),
        studio_blend=studio_blend,
        execution_mode=requested_execution_mode,
    )
    if fast_start_enabled
    else None
)
exec_plan = arena_core.resolve_execution_mode(
    raw_task,
    studio_blend,
    apply_to_workspace,
    competitors_count,
    git_enabled=git_enabled,
    requested_mode=requested_execution_mode,
    director_mode=fast_start_pack.get("execution_mode") if fast_start_pack else None,
    work_dir=cwd,
    git_root=git_root,
)
execution_mode = exec_plan["mode"]
if execution_mode == "focused" and competitors_count == 1 and explicit_judges_arg is None and judges_count < 2:
    judges_count = 2
temp_git_dir = tempfile.mkdtemp(prefix="arena_git_") if git_enabled else None
temp_git_index = os.path.join(temp_git_dir, "index") if temp_git_dir else None
pre_run_git_tree = state.get("pre_run_git_tree") or None
pre_run_git_files = set(state.get("pre_run_git_files") or ())
best_git_tree = state.get("best_git_tree") or None
best_git_files = set(state.get("best_git_files") or ())
_harness_guards_mod = _load_sibling_module("foxswarm_harness_guards")
_lesson_attr_mod = _load_sibling_module("foxswarm_lesson_attribution")
_toolkit_mod = _load_sibling_module("foxswarm_toolkit")


def _workspace_stack_text():
    """Names of the stacks really present in the workspace (they steer skill matching)."""
    facts = workspace_facts if isinstance(workspace_facts, dict) else {}
    deps = set(facts.get("package_json_deps") or ())
    entries = set(facts.get("entries") or ())
    known = {"expo": "expo react native mobile", "react-native": "react native", "next": "nextjs", "three": "threejs webgl 3d",
             "@react-three/fiber": "threejs r3f", "remotion": "remotion video", "gsap": "gsap", "electron": "electron", "hyperframes": "hyperframes video"}
    words = [text for dep, text in known.items() if dep in deps]
    if "project.godot" in entries:
        words.append("godot gdscript game")
    return " ".join(words)


_skill_index = _tool_index = None
toolkit_catalog_path = ""
_stack_text = _workspace_stack_text()
if _toolkit_mod is not None:
    _skill_index = _toolkit_mod.build_skill_index(workspace_facts.get("installed_skills"), arena_core.SKILLS_ROOT)
    _tool_index = _toolkit_mod.build_tool_index(workspace_facts.get("installed_mcps"), studio_blend)
    _skill_index = _skill_index if _skill_index["docs"] else None
    _tool_index = _tool_index if _tool_index["docs"] else None
_explicit_require_launch_proof = (
    bool(args.get("require_launch_proof")) if "require_launch_proof" in args else None
)
require_launch_proof = bool(
    _toolkit_mod is not None
    and (
        _explicit_require_launch_proof
        if _explicit_require_launch_proof is not None
        else (
            requires_concrete_proof
            and apply_to_workspace
            and not arena_core.is_pure_media_or_3d_run(active_studios)
        )
    )
)
launch_proof_path = os.path.join(run_dir, "launch_proof.json")
launch_rule = ""
launch_check = {"required": False, "ok": True, "reason": "", "limits": "", "kind": ""}
best_launch_check = state.get("best_launch_check")  # belongs to the kept champion, not to the last candidate


def _launch_targets_for(candidate):
    """Filtered runnable targets owned by the candidate's changed files."""
    if not require_launch_proof:
        return []
    touched = (candidate.get("files_touched") if isinstance(candidate, dict) else None) or []
    raw_targets = _toolkit_mod.find_runnable_targets(cwd, touched)
    return arena_core.filter_runnable_targets_for_launch_proof(
        raw_targets,
        active_studios=active_studios,
        explicit_require_launch_proof=_explicit_require_launch_proof,
    )


def _archive_launch_proof(candidate):
    """Mirror any valid project-side launch proof screenshot into run_dir before cleanup or rollback."""
    if not require_launch_proof or not os.path.isfile(launch_proof_path):
        return []
    if not hasattr(_toolkit_mod, "archive_launch_proof_screenshots"):
        return []
    targets = _launch_targets_for(candidate)
    if not targets:
        return []
    rendered = (candidate.get("rendered_artifacts") if isinstance(candidate, dict) else None) or []
    return _toolkit_mod.archive_launch_proof_screenshots(launch_proof_path, targets, rendered_artifacts=rendered)


def _check_launch(candidate):
    """Launch proof verdict for the files the candidate really changed."""
    if not require_launch_proof:
        return {"required": False, "ok": True, "reason": "", "limits": "", "kind": ""}
    targets = _launch_targets_for(candidate)
    rendered = (candidate.get("rendered_artifacts") if isinstance(candidate, dict) else None) or []
    return _toolkit_mod.check_launch_proofs(launch_proof_path, targets, rendered_artifacts=rendered)
_run_ledger = (
    _harness_guards_mod.RunLedger()
    if (
        _harness_guards_mod is not None
        and _harness_guards_mod.guards_enabled()
        and hasattr(_harness_guards_mod, "RunLedger")
    )
    else None
)
_diversity_check = None
_git_snap_task = None
pre_run_nongit_backup = []
pre_run_nongit_inventory = None
best_nongit_backup = []
best_nongit_inventory = None
nongit_backup_scopes = None
nongit_inventory_scopes = None
has_verified_keep = bool(state.get("stage_3_completed_rounds"))
workspace_dirty_unverified = False
workspace_touched_by_run = bool(state.get("champion_v1") or state.get("stage_3_completed_rounds"))
tech_judge_handle = None
tech_judge_state = {"conv_id": None, "handle": None}
effective_goal_title = arg_goal_title
effective_goal_subtitle = arg_goal_subtitle
_final_workflow_output = None
_run_finished_emitted = False

try:
    if git_enabled:
        if pre_run_git_tree:
            if not best_git_tree:
                best_git_tree, best_git_files = pre_run_git_tree, set(pre_run_git_files)
        elif best_git_tree:
            pre_run_git_tree = best_git_tree
            pre_run_git_files = set(best_git_files)
        else:
            _git_snap_task = asyncio.create_task(
                asyncio.to_thread(arena_core.snapshot_git_tree, git_root, temp_git_index)
            )

    # Emit run_started + latest_run.json immediately for FoxSwarm UI
    emit_live(
        "run_started",
        {
            "engine_version": "foxswarm-1.0-adaptive",
            "parent_conversation_id": parent_conv_id,
            "max_wall_minutes": max_wall_minutes,
            "raw_task": raw_task,
            "profile": profile_name,
            "estimated_min": preset.get("estimated_min", "adaptive"),
            "active_studios": active_studios,
            "active_studio_names": studio_blend["active_studio_names"],
            "is_hybrid": studio_blend["is_hybrid"],
            "free_ram_gb": free_ram_gb,
            "competitors_requested": competitors_count,
            "wave_size": wave_size,
            "judges_count": judges_count,
            "max_rounds": max_rounds,
            "target_score": target_score,
            "git_enabled": git_enabled,
            "execution_mode": execution_mode,
            "execution_mode_reason": exec_plan["reason"],
            "effective_workspace": exec_plan["effective_workspace"],
            "require_visual_proof": require_visual_proof,
            "visual_ab_enabled": enable_visual_ab,
            "fast_start": fast_start_enabled,
            "fast_start_sharpen_fallback": fast_start_needs_sharpen,
            "workspace_cwd": cwd,
            **({"goal_title": arg_goal_title} if arg_goal_title else {}),
            **({"goal_subtitle": arg_goal_subtitle} if arg_goal_subtitle else {}),
        },
    )
    arena_core.update_latest_run_pointer(
        run_id,
        "running",
        raw_task=raw_task,
        extra={
            "profile": profile_name,
            "active_studios": active_studios,
            "execution_mode": execution_mode,
            "fast_start": fast_start_enabled,
            **({"goal_title": arg_goal_title} if arg_goal_title else {}),
            **({"goal_subtitle": arg_goal_subtitle} if arg_goal_subtitle else {}),
        },
        runs_dir=runs_dir,
    )

    # -----------------------------------------------------------------------
    # STAGE 1: FAST-START BYPASS OR PARALLEL CREATIVE DIRECTOR + GROUNDING
    # -----------------------------------------------------------------------
    _bypass_s1 = fast_start_enabled and not fast_start_needs_sharpen
    if run_stage1_director or enable_grounding:
        phase(
            "1. Reference Grounding (Fast-Start Director Bypass)"
            if _bypass_s1
            else "1. Creative & Technical Director (Reframe + Sharpen + Dynamic Squad)"
        )
        emit_live(
            "phase_started",
            {
                "stage_id": "stage_1",
                "stage_label": "Reference Grounding (Fast-Start)" if _bypass_s1 else "Creative Director & Grounding",
                "progress_pct": 12,
                "detail_fr": (
                    "Gathering live references while bypassing Stage 1 Creative Director"
                    if _bypass_s1
                    else "Reframing brief, selecting installed skills, and sizing the parallel squad"
                ),
            },
        )
    log(
        f"FoxSwarm v1.0 [{run_id}] | mode={profile_name} | fast_start={fast_start_enabled} | "
        f"studios={active_studios} ({studio_blend['selection_mode']}) | "
        f"initial_agents={competitors_count} (director_scaling={allow_director_scaling}) | "
        f"{judges_count} judge(s), max {max_rounds} round(s), target {target_score}/100 | "
        f"RAM free={free_ram_gb} GB | git={git_enabled} | visual={require_visual_proof} | ab={enable_visual_ab}"
    )

    director_schema = {
        "type": "object",
        "properties": {
            "goal_title": {"type": "string"},
            "goal_subtitle": {"type": "string"},
            "sharpened_task": {"type": "string"},
            "expert_terms_and_analogies": {"type": "array", "items": {"type": "string"}},
            "look_dev_and_anti_slop": {"type": "string"},
            "skills_playbook": {"type": "string"},
            "selected_skills": {"type": "array", "items": {"type": "string"}},
            "selected_mcp_servers": {"type": "array", "items": {"type": "string"}},
            "must_haves": {"type": "array", "items": {"type": "string"}},
            "verification_checks": {"type": "array", "items": {"type": "string"}},
            "execution_mode": {"type": "string", "enum": ["compete", "parallel_builders", "focused"]},
            "shared_contracts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "contract": {"type": "string"},
                        "why": {"type": "string"},
                    },
                    "required": ["contract"],
                },
            },
            "angles": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "strategy": {"type": "string"},
                        "owned_scope": {"type": "string"},
                        "do_not_touch": {"type": "string"},
                        "deliverable_contract": {"type": "string"},
                        "skills": {"type": "array", "items": {"type": "string"}},
                        "tools": {"type": "array", "items": {"type": "string"}},
                    },
                    "required": ["name", "strategy"],
                },
            },
        },
        "required": [
            "sharpened_task",
            "expert_terms_and_analogies",
            "look_dev_and_anti_slop",
            "skills_playbook",
            "selected_skills",
            "selected_mcp_servers",
            "must_haves",
            "verification_checks",
            "angles",
        ],
    }

    grounding_schema = {
        "type": "object",
        "properties": {
            "studio_id": {"type": "string"},
            "grounding_verified": {"type": "boolean"},
            "verified_references": {"type": "array", "items": {"type": "string"}},
            "extracted_specs": {"type": "array", "items": {"type": "string"}},
            "banned_cliches": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["studio_id", "grounding_verified", "verified_references", "extracted_specs", "banned_cliches"],
    }

    if state.get("director_pack") and state.get("grounding_dossier") is not None:
        director_pack = state["director_pack"]
        grounding_dossier = state["grounding_dossier"]
        effective_goal_title, effective_goal_subtitle, _ = arena_core.resolve_goal_update_payload(
            arg_goal_title, arg_goal_subtitle, director_pack
        )
        log("Stage 1 resumed from checkpoint.")
    else:
        director_prompt = ""
        if run_stage1_director:
            if auto_sharpen:
                sharpen_rule = (
                    "Apply REAL Reframe + Sharpen BEFORE writing `sharpened_task`:\n"
                    "  - Reframe: identify 6 to 8 exact expert domain terms and 1 to 2 neighboring-field "
                    "techniques (noting where the analogy breaks) that materially upgrade what gets built; "
                    "record them in `expert_terms_and_analogies`.\n"
                    "  - Sharpen (deeper, NOT bigger): explicitly integrate (1) what a world-class pro does here "
                    "unasked, (2) the rawest source material to start from, (3) exact local methods/tools/MCPs to use, "
                    "and (4) external objective proof of correctness (rendered PNGs, exit-0 tests, probes). Prototype "
                    "choices an experiment can settle; never invent or break explicit constraints from User Request."
                )
            else:
                sharpen_rule = "Keep User Request verbatim in `sharpened_task` and list core terms in `expert_terms_and_analogies`."

            angles_hint = f"\nRequested angles: {', '.join(str(x) for x in custom_angles)}" if custom_angles else ""
            conv_block = f"\nRecent Conversation Context\n{conversation_context}\n" if conversation_context else ""
            scaling_rule = (
                f"4. Dynamically choose the exact optimal number of parallel specialists/tracks in `angles` "
                f"(no artificial ceiling: use 2-3 for a focused fix, 4-6 for a feature/UI, or 8-20+ when a "
                f"multi-module project genuinely benefits from dedicated parallel specialists; baseline hint: {competitors_count}){angles_hint}. "
                "For every track in angles, populate concise disjoint owned_scope, do_not_touch, and deliverable_contract fields so concurrent specialists never collide or duplicate work."
                if allow_director_scaling
                else (
                    f"4. Design exactly 1 deeply specified focused specialist track in `angles` with explicit owned_scope, do_not_touch, and deliverable_contract{angles_hint}."
                    if competitors_count == 1
                    else f"4. Design exactly {competitors_count} radically distinct competing tracks/specialists in `angles`{angles_hint}. "
                    "For every track in angles, populate concise disjoint owned_scope, do_not_touch, and deliverable_contract fields so concurrent specialists never collide or duplicate work."
                )
            )
            preplanned_hint_block = ""
            if fast_start_needs_sharpen and preplanned_tracks:
                scaling_rule = f"4. Enrich all {competitors_count} preplanned tracks in `angles`: keep explicit owned_scope/do_not_touch and sharpen strategy + deliverable_contract{angles_hint}."
                preplanned_hint_block = "\nPreplanned Tracks\n" + arena_core.format_markdown_bullets([f"{t['name']}: {t['strategy']}" + (f" ({t['owned_scope']})" if t.get("owned_scope") else "") for t in preplanned_tracks]) + "\n"

            filtered_skills_index = arena_core.filter_skills_index_for_studios(
                skills_index_text, studio_blend, task_text=raw_task, max_entries=44
            )
            past_lessons = arena_core.load_memory_lessons(
                active_studios=active_studios,
                max_chars=3500,
                memory_path=_mem_file_path,
                raw_task=raw_task,
                files_touched=_ws_rel_files or None,
                top_k=5,
                min_relevance=0.01,
            )
            studio_rules_brief = arena_core.format_studio_rules_brief(studio_blend)
            studio_rules_text = arena_core.render_studio_rules_text(studio_rules_brief)
            _skills_idx_plain = arena_core._strip_raw_md_symbols(filtered_skills_index) if filtered_skills_index else "- (none installed yet; rely on built-in studio rubrics)"
            _past_lessons_plain = arena_core._strip_raw_md_symbols(past_lessons) if past_lessons else "- (none)"
            _mission_kit = (
                _toolkit_mod.match_skills(_skill_index, {"name": arg_goal_title, "strategy": raw_task}, "", _stack_text, studio_blend)
                if _skill_index
                else {"assigned": []}
            )
            _recommended_skill_lines = arena_core.resolve_skill_paths_for_prompt(
                [d["folder"] for d in _mission_kit["assigned"]] or studio_blend["mandatory_local_skills"],
                workspace_facts.get("installed_skills"),
            )
            _studio_mcp_line = (
                ", ".join(
                    (f"{m['server']} ({', '.join(m['tools'][:4])})" if m.get("tools") else m["server"])
                    for m in studio_blend["mandatory_mcp_servers"]
                )
                if studio_blend["mandatory_mcp_servers"]
                else "(none)"
            )
            _director_mcp_hint_line = f"\n- {mcp_routing_hint}" if mcp_routing_hint else ""
            director_prompt = f"""Role: Creative & Technical Director (FoxSwarm)

Execute fast, surgical, world-class scoping in ONE focused turn.

User Request
{raw_task}
{conv_block}{preplanned_hint_block}
Detected Environment
- Active studios: {', '.join(active_studios)} ({', '.join(studio_blend['active_studio_names'])})
- Workspace (cwd): {cwd}
- Workspace signals: {_ws_sig_line}
- Execution mode context: requested={requested_execution_mode}, preliminary={execution_mode}, apply_to_workspace={apply_to_workspace}, git_enabled={git_enabled}
{repo_accel["context_block"] if repo_accel.get("context_block") else ""}
Recommended Studio Skills
Read the SKILL.md files below that shape scoping decisions, in one batched read_file (exact discovered paths):
{arena_core.format_markdown_bullets(_recommended_skill_lines)}

Installed Skills Index (Filtered)
{_skills_idx_plain}

Installed MCP Servers & Studio Tools
- Active MCP servers: {', '.join(enabled_mcps) if enabled_mcps else '(none)'}
- Studio recommended MCPs: {_studio_mcp_line}{_director_mcp_hint_line}

Studio Rules, Gates & Anti-Patterns
{studio_rules_text}
{curated_vocab_md}
Prior Domain Lessons
{_past_lessons_plain}

Scoping Instructions
1. {sharpen_rule}
2. Synthesize a dense look_dev_and_anti_slop (palette/tone/craft/audience + banned cliches): RAW USER REQUEST always takes absolute precedence; when the user does not lock a specific aesthetic, anchor Look-Dev in current flagship studio aesthetics (Apple, Google, Linear, Pixar, Awwwards SOTD) rather than dated templates. Also synthesize skills_playbook (max 15 crisp actionable rules).
3. Define verifiable must_haves (max 8) and concrete objective verification_checks (max 6, including mandatory visual PNG/capture inspection whenever producing visual UI, video, 3D, game, or brand assets).
{scaling_rule}
   For EVERY angle also fill `skills` (every installed skill from the index that raises the quality of THAT track, no ceiling) and `tools` (MCP servers it should use). Different tracks get different skills.
5. Set optional execution_mode to "parallel_builders" ONLY when apply_to_workspace=True and disjoint modules (or >= 8 specialists) can be coded and tested independently in parallel, and declare 3 to 8 concrete cross-module interface/type/API/file-boundary contracts in shared_contracts as {{"contract": "...", "why": "..."}} entries pinning EXACT shared DOM IDs, CSS state classes (e.g. .is-current, .is-expanded), exported function names, and JSON keys, each paired with a short optional "why" rationale explaining the intentional boundary so workers never refactor it away or "clean up" deliberate isolation; set "focused" when designing 1 single-specialist track; otherwise set "compete" and shared_contracts: [].
6. Populate concise goal_title (4 to 8 words reformulating the core goal cleanly, never echoing file paths or prefixes) and goal_subtitle (1 crisp line <= 14 words summarizing scope/outcome).
7. Strictly ZERO em-dashes or en-dashes. Write concise, crystal-clear English (preserving any target language explicitly requested in User Request). Do NOT use raw Markdown hashes (#, ##) or ** bold wrappers in fields.
"""

        stage1_jobs = [("director", None)] if run_stage1_director else []
        if enable_grounding:
            for sid in active_studios:
                stage1_jobs.append(("grounder", sid))

        grounding_tools_hint = arena_core.format_installed_grounding_tools_hint(
            installed_skill_names, enabled_mcp_names, available_binaries
        )

        s1_wave_quota_state = arena_core.create_wave_quota_state()

        async def run_stage1_job(job):
            kind, sid = job
            if kind == "director":
                return (
                    "director",
                    await safe_run_agent(
                        "stage_1_director",
                        director_prompt,
                        director_schema,
                        role="Creative Director (Reframe + Sharpen)",
                        workspace="inherit",
                        model=model_tier,
                        retries=1,
                        detail_fr="Reframes brief, selects skills, and sizes the parallel squad",
                        wave_quota_state=s1_wave_quota_state,
                    ),
                )
            prof = profiles_data["studios"].get(sid, profiles_data["studios"]["general"])
            cached_g = (studio_blend.get("pre_creation_grounding_by_studio") or {}).get(sid)
            filtered_checklist = (
                cached_g
                if cached_g is not None
                else arena_core.filter_grounding_checklist_for_ecosystem(
                    prof.get("pre_creation_grounding", []),
                    installed_skills=installed_skill_names,
                    installed_mcps=enabled_mcp_names,
                    available_binaries=available_binaries,
                )
            )
            return (
                "grounder",
                await safe_run_agent(
                    "stage_1_grounding",
                    f"""Role: Reference Grounder · {prof['display_name']} ({sid})

Read-only reconnaissance. Do NOT edit files. Gather concrete live references and baselines using ONLY installed tools ({grounding_tools_hint}).

Target Request
{downstream_raw_task}

Grounding Checklist (Installed Tools Only)
{arena_core.format_markdown_bullets(filtered_checklist)}

{shared_context_block}
Output Target
Keep output ultra-compact: max 5 verified references, 5 exact specs/tokens, 5 banned cliches. Zero em-dashes or en-dashes.
""",
                    grounding_schema,
                    role=f"Grounding · {sid}",
                    workspace="inherit",
                    model=grounding_model,
                    retries=0,
                    studio_id=sid,
                    detail_fr=f"Gathering live references and baselines for {prof['display_name']}",
                    wave_quota_state=s1_wave_quota_state,
                ),
            )

        _current_stage_id = "stage_1"
        pending_s1_jobs = list(stage1_jobs)
        completed_s1_map = {}
        while pending_s1_jobs:
            s1_wave_quota_state = arena_core.create_wave_quota_state()
            s1_batch = await parallel(pending_s1_jobs, run_stage1_job)
            retry_s1_jobs = []
            s1_quota_outs = []
            for job_item, res_pair in zip(pending_s1_jobs, s1_batch):
                out_obj = res_pair[1] if isinstance(res_pair, (tuple, list)) and len(res_pair) >= 2 else res_pair
                if isinstance(out_obj, dict) and out_obj.get("quota_exhausted"):
                    retry_s1_jobs.append(job_item)
                    s1_quota_outs.append(out_obj)
                else:
                    completed_s1_map[job_item] = res_pair
            if retry_s1_jobs:
                s1_q_err = _extract_quota_error_from_outcomes(s1_quota_outs, "stage_1")
                await handle_quota_pause_or_wait(s1_q_err, paused_stage="stage_1")
                pending_s1_jobs = retry_s1_jobs
                continue
            break
        s1_results = [completed_s1_map[j] for j in stage1_jobs if j in completed_s1_map]
        dir_res = next((r[1] for r in s1_results if r[0] == "director"), {"ok": False})
        grd_list = [r[1]["value"] for r in s1_results if r[0] == "grounder" and r[1]["ok"]]

        if fast_start_enabled and not fast_start_needs_sharpen:
            director_pack = fast_start_pack
        elif dir_res["ok"]:
            director_pack = arena_core.sanitize_payload_dashes(dir_res["value"])
            if fast_start_needs_sharpen and fast_start_pack:
                director_pack["shared_contracts"] = arena_core.normalize_shared_contracts(list(fast_start_pack.get("shared_contracts") or []) + list(director_pack.get("shared_contracts") or []))
                da_list = [dict(a) for a in (director_pack.get("angles") or []) if isinstance(a, dict)]
                da_map = {arena_core.normalize_text(a.get("name") or ""): a for a in da_list if a.get("name")}
                merged = [
                    {"name": da.get("name") or p["name"], "strategy": da.get("strategy") or p["strategy"], "owned_scope": p.get("owned_scope") or da.get("owned_scope") or "", "do_not_touch": p.get("do_not_touch") or da.get("do_not_touch") or "", "deliverable_contract": da.get("deliverable_contract") or p.get("deliverable_contract") or "", **{k: list(p.get(k) or []) + list(da.get(k) or []) for k in ("skills", "tools") if p.get(k) or da.get(k)}}
                    for i, p in enumerate(preplanned_tracks)
                    for da in [da_map.get(arena_core.normalize_text(p.get("name") or "")) or (da_list[i] if i < len(da_list) else {})]
                ]
                director_pack["angles"] = merged if len(merged) >= 1 else list(fast_start_pack.get("angles") or [])
                director_pack.setdefault("execution_mode", fast_start_pack.get("execution_mode") or execution_mode)
        elif fast_start_pack:
            director_pack = fast_start_pack
        else:
            director_pack = {
                "goal_title": arg_goal_title,
                "goal_subtitle": arg_goal_subtitle,
                "sharpened_task": raw_task,
                "expert_terms_and_analogies": [],
                "look_dev_and_anti_slop": "World-class studio craft, zero AI slop, zero long dashes.",
                "skills_playbook": "Apply active studio rules and verify with concrete proofs.",
                "selected_skills": studio_blend["mandatory_local_skills"][:6],
                "selected_mcp_servers": [m["server"] for m in studio_blend["mandatory_mcp_servers"][:5]],
                "must_haves": [raw_task],
                "verification_checks": ["Verify every requirement with concrete proof"],
                "execution_mode": execution_mode,
                "shared_contracts": [],
                "angles": [{"name": f"Track {i+1}", "strategy": f"Distinct specialist approach #{i+1}"} for i in range(competitors_count)],
            }

        _g_in_t = "" if (fast_start_needs_sharpen and dir_res["ok"] and director_pack.get("goal_title")) else arg_goal_title
        _g_in_s = "" if (fast_start_needs_sharpen and dir_res["ok"] and director_pack.get("goal_subtitle")) else arg_goal_subtitle
        effective_goal_title, effective_goal_subtitle, goal_update_payload = arena_core.resolve_goal_update_payload(_g_in_t, _g_in_s, director_pack)
        director_pack["goal_title"] = effective_goal_title
        director_pack["goal_subtitle"] = effective_goal_subtitle
        if goal_update_payload:
            emit_live("goal_updated", goal_update_payload)
            arena_core.update_latest_run_pointer(
                run_id,
                "running",
                raw_task=raw_task,
                extra={
                    "profile": profile_name,
                    "active_studios": active_studios,
                    "execution_mode": execution_mode,
                    "fast_start": fast_start_enabled,
                    **({"goal_title": effective_goal_title} if effective_goal_title else {}),
                    **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
                },
                runs_dir=runs_dir,
            )

        grounding_dossier = {
            "enabled": enable_grounding,
            "verified_references": arena_core._dedupe_str_list([x for g in grd_list for x in (g.get("verified_references") or [])]),
            "extracted_specs": arena_core._dedupe_str_list([x for g in grd_list for x in (g.get("extracted_specs") or [])]),
            "banned_cliches": arena_core._dedupe_str_list([x for g in grd_list for x in (g.get("banned_cliches") or [])]),
        }
        state["phase_completed"] = "stage_1"
        state["fast_start"] = fast_start_enabled
        state["active_studios"] = active_studios
        director_pack["shared_contracts"] = arena_core.normalize_shared_contracts(director_pack.get("shared_contracts"))
        state["director_pack"] = director_pack
        state["grounding_dossier"] = grounding_dossier
        _persist_resume_checkpoint(status="running")

    task = director_pack["sharpened_task"] or raw_task
    raw_angles = list(director_pack.get("angles") or [])
    if (fast_start_enabled or allow_director_scaling) and len(raw_angles) >= 2:
        angles = raw_angles
        competitors_count = len(angles)
    elif (fast_start_enabled or is_explicit_focused) and len(raw_angles) == 1:
        angles = raw_angles
        competitors_count = 1
    else:
        angles = raw_angles[:competitors_count]
        while len(angles) < competitors_count:
            idx = len(angles) + 1
            angles.append({"name": f"Track {idx}", "strategy": f"Independent specialist approach #{idx}"})
    _active_angles_ref = list(angles)
    if not _explicit_work_dir and arena_core.is_ide_or_app_install_dir(cwd):
        _inferred_cwd = arena_core.resolve_effective_work_dir(None, fallback_cwd=cwd, tracks=angles)
        if _inferred_cwd != cwd and os.path.isdir(_inferred_cwd):
            cwd = _inferred_cwd
            workspace_facts = arena_core.inspect_workspace_facts(cwd)
            workspace_signals = workspace_facts.get("workspace_signals") or []
            _ws_sig_line = ", ".join(workspace_signals[:6]) if workspace_signals else "Standard directory"
            repo_accel = arena_core.detect_large_repo_and_accelerators(cwd, installed_skill_names, enabled_mcp_names)
            worker_workspace_block = (
                "Workspace Context\n"
                f"- Active workspace (cwd): {cwd}\n"
                f"- Workspace signals: {_ws_sig_line}\n"
                + (f"- {local_runtimes_line}\n" if local_runtimes_line else "")
                + (f"- {mcp_routing_hint}\n" if mcp_routing_hint else "")
                + (f"\n{repo_accel['context_block'].strip()}\n" if repo_accel.get("context_block") else "")
            )
            shared_context_block = (
                worker_workspace_block
                + (f"\nRecent Conversation Context\n{_conv_compact}\n" if _conv_compact else "")
            )
            if apply_to_workspace and git_safety and not git_enabled:
                _git_ok2, _git_top2 = arena_core.detect_git_repo_root(cwd)
                if _git_ok2:
                    git_enabled = True
                    git_root = _git_top2
                    share_ok, share_reason = arena_core.can_use_workspace_share(
                        cwd, git_enabled=git_enabled, git_root=git_root
                    )
                    if not temp_git_dir:
                        temp_git_dir = tempfile.mkdtemp(prefix="arena_git_")
                        temp_git_index = os.path.join(temp_git_dir, "index")
                    if not pre_run_git_tree and _git_snap_task is None:
                        _git_snap_task = asyncio.create_task(
                            asyncio.to_thread(arena_core.snapshot_git_tree, git_root, temp_git_index)
                        )
    shared_contracts = arena_core.normalize_shared_contracts(director_pack.get("shared_contracts"))
    _prelim_execution_mode = execution_mode
    exec_plan = arena_core.resolve_execution_mode(
        raw_task,
        studio_blend,
        apply_to_workspace,
        len(angles),
        git_enabled=git_enabled,
        requested_mode=requested_execution_mode,
        director_mode=director_pack.get("execution_mode"),
        work_dir=cwd,
        git_root=git_root,
    )
    execution_mode = exec_plan["mode"]
    is_parallel_builders = execution_mode == "parallel_builders"
    is_focused_single = execution_mode == "focused" and len(angles) == 1
    if is_focused_single and not isinstance(_raw_visual_ab, bool):
        enable_visual_ab = False
    if (is_focused_single or len(angles) >= 5) and explicit_judges_arg is None and judges_count < 2:
        judges_count = 2
    _can_disjoint = is_parallel_builders and apply_to_workspace and (
        workspace_mode == "inherit" or (workspace_mode == "share" and not share_ok)
    )
    disjoint_check = (
        arena_core.are_track_scopes_disjoint(angles, cwd)
        if _can_disjoint
        else {"disjoint": False, "reason": "not_applicable", "resolved_paths": []}
    )
    explicit_safety_waived = bool(
        args.get("git_safety") is False and args.get("backup_safety") is False
    )
    nongit_backup_ready = bool(
        not git_enabled and apply_to_workspace and backup_safety and os.path.isdir(cwd)
    )
    _ddw_ok, direct_disjoint_reason = arena_core.resolve_direct_disjoint_write(
        apply_to_workspace,
        is_parallel_builders,
        disjoint_check,
        git_enabled,
        nongit_backup_ready,
    )
    if (
        not _ddw_ok
        and explicit_safety_waived
        and direct_disjoint_reason in ("no_rollback_safety", "no_safety_backup")
    ):
        _ddw_ok = True
        direct_disjoint_reason = "explicit_safety_waived"
    direct_disjoint_write = bool(_can_disjoint and _ddw_ok)
    focused_scope_check = arena_core.are_track_scopes_disjoint(angles, cwd) if (is_focused_single and apply_to_workspace) else {"disjoint": False, "reason": "not_applicable", "resolved_paths": []}
    focused_resolved_paths = list(focused_scope_check.get("resolved_paths") or []) if focused_scope_check.get("disjoint") else []
    if direct_disjoint_write:
        exec_plan = arena_core.resolve_execution_mode(
            raw_task,
            studio_blend,
            apply_to_workspace,
            len(angles),
            git_enabled=git_enabled,
            requested_mode=requested_execution_mode,
            director_mode=director_pack.get("execution_mode"),
            disjoint_scopes=True,
            work_dir=cwd,
            git_root=git_root,
        )
    comp_workspace = (
        exec_plan["effective_workspace"]
        if (is_parallel_builders or is_focused_single)
        else (workspace_mode if apply_to_workspace else "inherit")
    )
    if comp_workspace == "share" and not share_ok:
        log(f"[FASTPATH] Skipping workspace='share' in 0ms ({share_reason}); using workspace='inherit'.")
        comp_workspace = "inherit"
    state["execution_mode"] = execution_mode
    state["execution_mode_reason"] = exec_plan["reason"]
    state["effective_workspace"] = comp_workspace
    state["direct_disjoint_write"] = direct_disjoint_write
    _persist_resume_checkpoint(status="running")
    if execution_mode != _prelim_execution_mode:
        emit_live(
            "execution_mode_updated",
            {
                "execution_mode": execution_mode,
                "previous_execution_mode": _prelim_execution_mode,
                "execution_mode_reason": exec_plan["reason"],
                "effective_workspace": comp_workspace,
                "direct_disjoint_write": direct_disjoint_write,
            },
        )
        arena_core.update_latest_run_pointer(
            run_id,
            "running",
            raw_task=raw_task,
            extra={
                "profile": profile_name,
                "active_studios": active_studios,
                "execution_mode": execution_mode,
                "fast_start": fast_start_enabled,
                **({"goal_title": effective_goal_title} if effective_goal_title else {}),
                **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
            },
            runs_dir=runs_dir,
        )
    heavy_local = apply_to_workspace and comp_workspace in ("branch", "share")
    if len(angles) >= 20:
        free_ram_gb = arena_core.get_free_ram_gb()
    wave_size = arena_core.compute_optimal_wave_size(
        len(angles),
        heavy_local,
        free_ram_gb,
        override=requested_wave_size,
        studio_ram_profile=studio_blend["studio_ram_profile"],
    )
    grounding_md = arena_core.format_grounding_markdown(grounding_dossier)
    must_haves_md = arena_core.format_markdown_bullets(director_pack.get("must_haves"))
    look_dev_plain = arena_core._strip_raw_md_symbols(director_pack.get("look_dev_and_anti_slop") or "")
    task_plain = arena_core._strip_raw_md_symbols(task)
    brief_doc = arena_core.build_run_brief_document(
        raw_task=raw_task,
        director_pack=director_pack,
        studio_rules_text=studio_rules_compact,
        grounding_text=grounding_md,
        shared_contracts=shared_contracts,
        curated_vocab_text=curated_vocab_md,
        benchmark_rubric_text=benchmark_rubric_md,
    )
    brief_file_path = arena_core.write_run_brief_file(run_id, brief_doc, runs_dir=runs_dir)
    must_haves_inline_md = arena_core.format_markdown_bullets(director_pack.get("must_haves"), max_item_chars=220)
    verification_checks_inline_md = arena_core.format_markdown_bullets(director_pack.get("verification_checks"), max_item_chars=180)
    _compact_contracts_text = arena_core.format_shared_contracts_block(
        shared_contracts,
        heading="Shared Contracts (Must Honor)",
        include_guard=True,
    )
    compact_contracts_block = f"\n{_compact_contracts_text}\n" if _compact_contracts_text else ""
    inline_req_block = f"\nMust-Haves\n{must_haves_inline_md}\n\nVerification Checks\n{verification_checks_inline_md}\n"
    opt_brief_line = f"- Optional deep reference (skip unless needed): {brief_file_path}"
    speed_rule_worker = "- Speed & Anti-Hang: read the Toolkit skills listed in this brief in full first, then skip skills_index.md and brief.md unless you need more; skip update_steps/update_focus churn; NEVER read do_not_touch files or run full/VM/Playwright test harnesses inside Stage 2 (1 fast syntax check only; Lead runs full tests and Playwright ONCE); batch read_file; NO scratch clones; put explicit bounded timeouts on every command."
    speed_rule_focused = "- Speed & Anti-Hang: read the Toolkit skills listed in this brief in full first, then skip skills_index.md and brief.md unless you need more; skip update_steps/update_focus churn; NEVER read or edit do_not_touch files; batch read_file; NO scratch clones; run verification tests, lint, and silent QA ONCE in 1-2 combined commands with explicit bounded timeouts."
    speed_rule_semi = "- Speed & Anti-Hang: rules and contracts are inline; open a SKILL.md or brief.md only when it settles a conflict; skip update_steps/update_focus churn; read-only synthesis only (do NOT edit files or run builds/tests); batch read_file on every listed track file."
    speed_rule_lead = "- Speed & Anti-Hang: read the Toolkit skills listed in this brief in full first, then skip skills_index.md and brief.md unless you need more; skip update_steps/update_focus churn; inspect ONLY edited line ranges and cross-module glue (never re-read whole untouched files); batch read_file; combine final syntax/build/tests/hygiene into 1-2 shell commands ONCE with explicit bounded timeouts."
    speed_rule_judge = "Rules and criteria are inline; open a Toolkit skill when it defines the craft you judge, skip brief.md unless needed; skip update_steps/update_focus churn; audit from 0-token preflight probes, Changed Lines Digest/diff file, and PNG read_file first (only open full source files on suspicious lines); NEVER re-run heavy builds/tests/renders; keep every check bounded."
    goal_line = (
        f"{effective_goal_title} ({effective_goal_subtitle})"
        if (effective_goal_title and effective_goal_subtitle)
        else (effective_goal_title or arena_core.truncate_clean_boundary(task_plain, 140))
    )
    track_kits = []
    lead_kit_block = judge_kit_block = ""
    if require_launch_proof:
        _scope_paths = [tok for a in angles for tok in arena_core._split_scope_tokens(a.get("owned_scope"))]
        _raw_targets = _toolkit_mod.find_runnable_targets(cwd, _scope_paths) or _toolkit_mod.find_runnable_targets(cwd)
        _filtered_targets = arena_core.filter_runnable_targets_for_launch_proof(
            _raw_targets,
            active_studios=active_studios,
            explicit_require_launch_proof=_explicit_require_launch_proof,
        )
        _run_target = next(iter(_filtered_targets), None)
        if _run_target or set(active_studios) & {"apps_web_ui", "games"}:
            launch_rule = _toolkit_mod.launch_proof_rule(launch_proof_path, (_run_target or {}).get("kind", ""))
    _stack_text = _workspace_stack_text()
    if _skill_index or _tool_index:
        track_kits = _toolkit_mod.assign_toolkits(angles, _skill_index, _tool_index, task_plain, _stack_text, studio_blend)
        _unknown_skills = arena_core._dedupe_str_list([n for k in track_kits for n in k["unknown"]])
        if _unknown_skills:
            log(f"[TOOLKIT] Requested skill(s) not installed, ignored: {', '.join(_unknown_skills[:8])}")
        toolkit_catalog_path = os.path.join(run_dir, "toolkit.md")
        try:
            with open(toolkit_catalog_path, "w", encoding="utf-8", newline="\n") as _tk_f:
                _tk_f.write(_toolkit_mod.build_catalog(angles, track_kits, _skill_index, _tool_index))
        except OSError:
            toolkit_catalog_path = ""
        _merged_kit = _toolkit_mod.merge_toolkits(track_kits)
        _lead_view = {**_merged_kit, "assigned": _merged_kit["assigned"][:12], "extra": _merged_kit["assigned"][12:]}
        lead_kit_block = "\n" + _toolkit_mod.format_toolkit_block(_lead_view, arena_core.SKILLS_ROOT, toolkit_catalog_path, role="lead") + "\n"
        judge_kit_block = "\n" + _toolkit_mod.format_toolkit_block(_lead_view, arena_core.SKILLS_ROOT, toolkit_catalog_path, role="judge") + "\n"
        if _merged_kit["assigned"]:
            _installed = {str(d[k]).lower() for d in (_skill_index or {}).get("docs", []) for k in ("name", "folder")}
            _chosen = [n for n in _toolkit_mod.normalize_names(director_pack.get("selected_skills")) if n.lower() in _installed]
            director_pack["selected_skills"] = arena_core._dedupe_str_list(_chosen + [d["name"] for d in _merged_kit["assigned"]])
        if _merged_kit["tools"]:
            _enabled = {str(d["name"]).lower() for d in (_tool_index or {}).get("docs", [])}
            _chosen = [n for n in _toolkit_mod.normalize_names(director_pack.get("selected_mcp_servers")) if n.lower() in _enabled]
            director_pack["selected_mcp_servers"] = arena_core._dedupe_str_list(_chosen + [t["server"] for t in _merged_kit["tools"]])
        for _tk_angle, _tk_kit in zip(angles, track_kits):
            log(f"[TOOLKIT] {_tk_angle.get('name')}: {', '.join(d['name'] for d in _tk_kit['assigned']) or 'no matching skill'}")
    active_studios_line = ", ".join(active_studios) or "general"
    selected_skills_line = ", ".join(director_pack.get("selected_skills") or []) or "(none)"
    look_dev_brief = arena_core.truncate_clean_boundary(look_dev_plain, 360)
    bench_standards_line = "; ".join(
        arena_core.strip_long_dashes(str(s)) for s in (benchmark_rubric_brief.get("reference_standards") or [])[:4]
    )
    _mem_lead_cap = 1200 if len(angles) >= 8 else 1800
    _mem_spec_cap = 1200
    _attr_mode = "off"
    if _lesson_attr_mod is not None:
        try:
            if hasattr(_lesson_attr_mod, "resolve_effective_attribution_mode"):
                _attr_mode = _lesson_attr_mod.resolve_effective_attribution_mode(_mem_dir_path)
            elif hasattr(_lesson_attr_mod, "attribution_mode"):
                _raw_attr_mode = _lesson_attr_mod.attribution_mode()
                _attr_mode = "shadow" if _raw_attr_mode == "auto" else _raw_attr_mode
        except Exception:
            _attr_mode = "off"
    if _attr_mode not in ("off", "shadow", "enforce"):
        _attr_mode = "off"
    _smart_mem_lead_raw = ""
    _attr_enforced_used = False
    _tracked_injected_ids = []
    _tracked_holdout_ids = []
    if _lesson_attr_mod is not None and _attr_mode in ("shadow", "enforce") and hasattr(_lesson_attr_mod, "select_top_k"):
        try:
            _attr_query_tokens = sorted(
                arena_core.extract_task_stack_tokens(
                    task,
                    active_studios=active_studios,
                    files_touched=_ws_rel_files or None,
                )
            )
            try:
                _picked_lessons = _lesson_attr_mod.select_top_k(
                    _mem_dir_path,
                    candidates=_attr_query_tokens or [task],
                    studio_tags=active_studios,
                    top_k=5,
                    max_chars=_mem_lead_cap,
                    require_subject_match=True,
                )
            except TypeError:
                _picked_lessons = _lesson_attr_mod.select_top_k(
                    _mem_dir_path,
                    candidates=_attr_query_tokens or [task],
                    studio_tags=active_studios,
                    top_k=5,
                    max_chars=_mem_lead_cap,
                )
            _tracked_picked = [
                m
                for m in (_picked_lessons or [])
                if isinstance(m, dict)
                and m.get("id")
                and str(m.get("domain") or "").lower() != "legacy"
                and int(m.get("created_seq", 0) or 0) > 0
            ]
            _cand_ids = [str(m["id"]) for m in _tracked_picked]
            if _cand_ids and _allow_attr_writes and hasattr(_lesson_attr_mod, "record_injection"):
                _tracked_holdout_ids = list(
                    _lesson_attr_mod.record_injection(_mem_dir_path, _cand_ids, task_id=run_id, run_id=run_id) or []
                )
                _holdout_set = set(_tracked_holdout_ids)
                _tracked_injected_ids = [lid for lid in _cand_ids if lid not in _holdout_set]
            if _attr_mode == "enforce" and _picked_lessons:
                _holdout_set = set(_tracked_holdout_ids)
                _enforce_lessons = [m for m in _picked_lessons if str(m.get("id")) not in _holdout_set]
                if _enforce_lessons:
                    _smart_mem_lead_raw = _lesson_attr_mod.format_compact_bullets(_enforce_lessons, max_chars=_mem_lead_cap)
                    _attr_enforced_used = bool(_smart_mem_lead_raw)
        except Exception:
            _tracked_injected_ids = []
            _tracked_holdout_ids = []
            _attr_enforced_used = False
    if not _smart_mem_lead_raw:
        _smart_mem_lead_raw = arena_core._strip_raw_md_symbols(
            arena_core.load_memory_lessons(
                active_studios=active_studios,
                max_chars=_mem_lead_cap,
                memory_path=_mem_file_path,
                raw_task=task,
                files_touched=_ws_rel_files or None,
                top_k=5,
                include_permanent=False,
                min_relevance=0.01,
            )
        )
    _smart_mem_spec_raw = (
        arena_core.truncate_clean_boundary(_smart_mem_lead_raw, _mem_spec_cap)
        if _smart_mem_lead_raw
        else ""
    )
    smart_memory_specialist_block = (
        f"\nRelevant Prior Lessons (Top Stack-Matched)\n{_smart_mem_spec_raw}\n"
        if _smart_mem_spec_raw
        else ""
    )
    smart_memory_lead_block = (
        f"\nRelevant Prior Lessons (Top Stack-Matched)\n{_smart_mem_lead_raw}\n"
        if _smart_mem_lead_raw
        else ""
    )

    emit_live(
        "plan_ready",
        {
            "sharpened_task": arena_core.truncate_clean_boundary(arena_core.strip_long_dashes(task), 160),
            "angles": [
                {
                    "name": arena_core.truncate_clean_boundary(
                        arena_core.strip_long_dashes(a.get("name") or f"Track {i + 1}"), 72
                    ),
                    "strategy": arena_core.truncate_clean_boundary(
                        arena_core.strip_long_dashes(a.get("strategy") or ""), 160
                    ),
                }
                for i, a in enumerate(angles)
            ],
            "judges_count": judges_count,
            "profile": profile_name,
            "execution_mode": execution_mode,
            "execution_mode_reason": exec_plan["reason"],
            "effective_workspace": comp_workspace,
            "share_capable": share_ok,
            "direct_disjoint_write": direct_disjoint_write,
            "direct_disjoint_reason": direct_disjoint_reason,
            "shared_contracts_count": len(shared_contracts),
            "fast_start": fast_start_enabled,
            "fast_start_sharpen_fallback": fast_start_needs_sharpen,
        },
    )
    telemetry.add_declared_tools(director_pack.get("selected_mcp_servers") or [])
    log(
        f"Stage 1 done: {len(angles)} {'focused track' if is_focused_single else 'parallel tracks'} (mode={execution_mode}, workspace={comp_workspace}, "
        f"wave size {wave_size}), {len(director_pack['selected_skills'])} skills, "
        f"{len(grounding_dossier['verified_references'])} verified references."
    )

    pre_run_nongit_backup = list(state.get("pre_run_nongit_backup") or [])
    pre_run_nongit_inventory = state.get("pre_run_nongit_inventory")
    best_nongit_inventory = state.get("best_nongit_inventory", pre_run_nongit_inventory)
    nongit_backup_scopes = (
        list(disjoint_check.get("resolved_paths") or [])
        if direct_disjoint_write
        else (list(focused_resolved_paths) if focused_resolved_paths else None)
    )
    nongit_inventory_scopes = state.get("nongit_inventory_scopes")
    pre_run_nongit_omitted = list(state.get("pre_run_nongit_omitted") or [])
    best_nongit_omitted = list(state.get("best_nongit_omitted") or [])
    if apply_to_workspace and backup_safety and not git_enabled and not state.get("champion_v1"):
        _scoped_nongit_mode = bool(direct_disjoint_write or (is_focused_single and nongit_backup_scopes))
        pre_bak_dir = os.path.join(
            runs_dir,
            run_id,
            "backups",
            "pre_run_disjoint" if direct_disjoint_write else ("pre_run_focused" if (is_focused_single and nongit_backup_scopes) else "pre_run_workspace"),
        )

        def _run_pre_run_nongit_backup():
            is_ide_dir = arena_core.is_ide_or_app_install_dir(cwd)
            if not _scoped_nongit_mode and is_ide_dir:
                return [], None, None, True, []
            omitted_acc = []
            if is_ide_dir and _scoped_nongit_mode and nongit_backup_scopes:
                inv_scopes = list(nongit_backup_scopes)
                inv = arena_core.snapshot_workspace_inventory(
                    cwd,
                    scopes=inv_scopes,
                    exclude_dirs=[runs_dir],
                )
            else:
                full_inv = arena_core.snapshot_workspace_inventory(
                    cwd,
                    scopes=None,
                    exclude_dirs=[runs_dir],
                )
                if len(full_inv) >= 10000 and nongit_backup_scopes:
                    inv_scopes = list(nongit_backup_scopes)
                    inv = arena_core.snapshot_workspace_inventory(
                        cwd,
                        scopes=inv_scopes,
                        exclude_dirs=[runs_dir],
                    )
                else:
                    inv_scopes = None
                    inv = full_inv
            if _scoped_nongit_mode:
                bak = arena_core.snapshot_owned_scopes_backup(
                    cwd, nongit_backup_scopes, pre_bak_dir, exclude_dirs=[runs_dir], omitted_out=omitted_acc
                )
            else:
                bak = arena_core.snapshot_workspace_files(cwd, inv, pre_bak_dir, omitted_out=omitted_acc)
            return bak, inv, inv_scopes, False, omitted_acc

        (
            pre_run_nongit_backup,
            pre_run_nongit_inventory,
            nongit_inventory_scopes,
            _refused_ide_backup,
            pre_run_nongit_omitted,
        ) = await asyncio.to_thread(_run_pre_run_nongit_backup)
        if _refused_ide_backup:
            log(
                f"[SAFETY] Refused full-directory non-Git backup of IDE/app install directory '{cwd}'. "
                "Pass explicit args.work_dir pointing to the target project directory."
            )
        best_nongit_backup = best_nongit_backup or list(pre_run_nongit_backup)
        best_nongit_inventory = list(pre_run_nongit_inventory) if pre_run_nongit_inventory is not None else None
        best_nongit_omitted = list(best_nongit_omitted or pre_run_nongit_omitted)
        state.update({
            "direct_disjoint_write": direct_disjoint_write,
            "nongit_inventory_scopes": nongit_inventory_scopes,
            "pre_run_nongit_backup": pre_run_nongit_backup,
            "pre_run_nongit_inventory": pre_run_nongit_inventory,
            "best_nongit_inventory": best_nongit_inventory,
            "pre_run_nongit_omitted": pre_run_nongit_omitted,
            "best_nongit_omitted": best_nongit_omitted,
        })
        persist_state(run_id, state)

    if _git_snap_task is not None:
        pre_run_git_tree, pre_run_git_files = await _git_snap_task
        _git_snap_task = None
        if not best_git_tree:
            best_git_tree, best_git_files = pre_run_git_tree, set(pre_run_git_files)
        state["pre_run_git_tree"] = pre_run_git_tree
        state["pre_run_git_files"] = sorted(pre_run_git_files)

    # -----------------------------------------------------------------------
    # STAGE 2: FULL PARALLEL COMPETITION / BUILDERS WAVES + HIERARCHICAL INTEGRATION + SYNTHESIS
    # -----------------------------------------------------------------------
    phase(
        "2. Focused Single Specialist"
        if is_focused_single
        else (
            "2. Parallel Module Builders & Lead Integration"
            if is_parallel_builders
            else "2. Parallel Squad Competition & Champion Synthesis"
        )
    )
    emit_live(
        "phase_started",
        {
            "stage_id": "stage_2_compete",
            "stage_label": "Focused Specialist" if is_focused_single else ("Parallel Module Builders" if is_parallel_builders else "Parallel Squad Tracks"),
            "progress_pct": 32,
            "detail_fr": (
                f"Executing focused specialist '{angles[0]['name']}' directly on workspace"
                if is_focused_single
                else (
                    f"Building {len(angles)} disjoint modules in parallel ({comp_workspace} workspace)"
                    if is_parallel_builders
                    else f"Launching {len(angles)} parallel specialists in waves of {wave_size}"
                )
            ),
        },
    )

    competitor_schema = {
        "type": "object",
        "properties": {
            "angle_name": {"type": "string"},
            "summary": {"type": "string"},
            "key_decisions": {"type": "array", "items": {"type": "string"}},
            "solution": {"type": "string"},
            "strengths": {"type": "array", "items": {"type": "string"}},
            "skills_applied": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["angle_name", "summary", "key_decisions", "solution", "strengths"],
    }

    champion_schema = {
        "type": "object",
        "properties": {
            "summary": {"type": "string"},
            "merged_from": {"type": "array", "items": {"type": "string"}},
            "deliverable": {"type": "string"},
            "files_touched": {"type": "array", "items": {"type": "string"}},
            "rendered_artifacts": {"type": "array", "items": {"type": "string"}},
            "ab_variants": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string"},
                        "concept": {"type": "string"},
                        "artifact_path": {"type": "string"},
                    },
                    "required": ["label", "concept", "artifact_path"],
                },
            },
            "self_checks_run": {"type": "array", "items": {"type": "string"}},
            "skills_applied": {"type": "array", "items": {"type": "string"}},
        },
        "required": [
            "summary",
            "merged_from",
            "deliverable",
            "files_touched",
            "rendered_artifacts",
            "ab_variants",
            "self_checks_run",
        ],
    }

    focused_specialist_schema = {
        "type": "object",
        "properties": {
            **competitor_schema["properties"],
            "files_touched": {"type": "array", "items": {"type": "string"}},
            "rendered_artifacts": {"type": "array", "items": {"type": "string"}},
            "ab_variants": champion_schema["properties"]["ab_variants"],
            "self_checks_run": {"type": "array", "items": {"type": "string"}},
        },
        "required": [
            "angle_name",
            "summary",
            "key_decisions",
            "solution",
            "strengths",
            "files_touched",
            "rendered_artifacts",
            "self_checks_run",
        ],
    }

    def _stage2_write_rule(parallel_mode, ws, direct_disjoint=False, focused_mode=False, can_apply=False):
        if focused_mode and can_apply:
            return (
                "FOCUSED DIRECT DISK WRITE MODE (backup saved): Implement your complete solution directly on disk "
                "strictly inside `owned_scope` (NEVER read or edit `do_not_touch`), run verification tests/lint/silent QA "
                "ONCE at the end (100% silent, 0 visible windows), populate `files_touched`, `rendered_artifacts`, and "
                "`self_checks_run`, and return exact changed paths, checks, and concise details in `solution`."
            )
        if focused_mode:
            return (
                "FOCUSED READ-ONLY MODE: Do NOT modify workspace files; deliver the complete publication-grade output "
                "in `solution` with `files_touched: []`, any rendered preview paths in `rendered_artifacts`, and checks in `self_checks_run`."
            )
        if parallel_mode and ws == "inherit" and direct_disjoint:
            return "DIRECT DISJOINT DISK WRITE MODE (backup saved): Edit ONLY `owned_scope` files on disk and run at most 1 fast syntax check. In `solution` (< 600 words), list exact edited paths, changed line ranges/symbols, and syntax check output (no giant diffs)."
        if parallel_mode and ws != "inherit":
            return (
                "Implement and run targeted module tests ONLY inside your assigned `owned_scope` in your "
                "isolated ephemeral `share` workspace copy, NEVER touching `do_not_touch`. CRITICAL: ephemeral "
                "`share` workspaces are deleted on exit, so BEFORE calling `finish` you MUST include the "
                "complete reproducible unified `git diff` (plus full contents of any new files), touched file "
                "paths, and exact observed test results inside `solution`."
            )
        if parallel_mode:
            return (
                "Running on shared `inherit` workspace (non-Git or fallback): do NOT edit shared workspace "
                "files concurrently. Inspect your assigned `owned_scope` thoroughly and return exact "
                "reproducible unified diff patches, new file specs, and targeted test commands honoring "
                "`shared_contracts` inside `solution`."
            )
        if ws == "inherit":
            return (
                "Do NOT modify shared workspace files during competition; return a dense, high-signal "
                "architecture/design blueprint and ready-to-apply code/spec in `solution` (avoid bloated boilerplate)."
            )
        return (
            "Prototype and test cleanly in your isolated ephemeral workspace copy. CRITICAL: branch/share "
            "workspaces are deleted on exit, so BEFORE calling finish you MUST include the complete "
            "reproducible unified git diff/patches and any saved artifact paths inside `solution`."
        )

    waves_run = int(state.get("waves_run", 0) or 0)
    total_succeeded = 0
    total_failed = 0
    any_pipelined_used = bool(state.get("pipelined_group_synthesis_used", False))
    ab_visual_decision = state.get("ab_visual_decision")
    visual_ab_dir = os.path.join(runs_dir, run_id, "visual_ab")

    def _resolve_saved_track_idx(entry):
        if not isinstance(entry, dict):
            return None
        try:
            raw_idx = entry.get("index")
            if raw_idx is not None:
                i_val = int(raw_idx)
                if 1 <= i_val <= len(angles):
                    return i_val
        except (TypeError, ValueError):
            pass
        for field in (entry.get("track_id"), entry.get("rel_path"), entry.get("file_path")):
            m = re.search(r"track_(\d+)", str(field or ""))
            if m:
                i_val = int(m.group(1))
                if 1 <= i_val <= len(angles):
                    return i_val
        nm = arena_core.normalize_text(entry.get("angle_name") or entry.get("name") or "")
        if nm:
            for pos_i, ang_i in enumerate(angles, start=1):
                if arena_core.normalize_text((ang_i.get("name") if isinstance(ang_i, dict) else "") or "") == nm:
                    return pos_i
        return None

    _saved_completed_raw = list(state.get("completed_tracks") or [])
    if _saved_completed_raw:
        _ver_tracks, _corrupt_tracks = arena_core.verify_completed_tracks(_saved_completed_raw, run_dir=run_dir)
        for _vt in _ver_tracks:
            _t_idx = _resolve_saved_track_idx(_vt)
            if _t_idx is None:
                continue
            _t_rec = dict(_vt)
            _t_rec["index"] = _t_idx
            _t_rec.setdefault("track_id", f"track_{_t_idx}")
            _completed_tracks_by_idx[_t_idx] = _t_rec
            _cand_rec = arena_core.read_track_output_candidate(_t_rec.get("file_path"), meta=_t_rec)
            if is_focused_single and _t_idx == 1 and isinstance(state.get("focused_completed_candidate"), dict):
                _fc = dict(state["focused_completed_candidate"])
                for _fk in ("files_touched", "rendered_artifacts", "ab_variants", "self_checks_run", "skills_applied"):
                    if _fk in _fc and _fc[_fk] is not None:
                        _cand_rec[_fk] = _fc[_fk]
                if _fc.get("solution"):
                    _cand_rec["solution"] = _fc["solution"]
            _completed_candidates_by_idx[_t_idx] = _cand_rec
        if _corrupt_tracks:
            log(
                f"[RESUME] {len(_corrupt_tracks)} previously recorded track file(s) missing or SHA-256 invalid; "
                "scheduling re-run."
            )

    s2_resumed = bool(state.get("champion_v1"))
    if s2_resumed:
        best_champion = state["champion_v1"]
        total_succeeded = state.get("competitors_succeeded", len(_completed_tracks_by_idx) or len(angles))
        waves_run = max(1, waves_run)
        log("Stage 2 resumed from checkpoint.")
    if not s2_resumed:
        _current_stage_id = "stage_2_compete"
        visual_artifact_rule = (
            "MANDATORY VISUAL PROOF (100% SILENT): Because this is a visual studio modifying the workspace, "
            "you MUST render real visual proof files on disk silently (headless Playwright/Chrome DevTools, "
            "Blender --background, ffmpeg look, or SVG->PNG, ZERO visible window), visually inspect them with "
            "`read_file`, and list their exact file paths in `rendered_artifacts` (otherwise Stage 3 caps score at 80/100)."
            if require_visual_proof
            else "Put any generated image/video/SVG/PDF preview paths in `rendered_artifacts` (or [] if pure text/code)."
        )
        if launch_rule:
            visual_artifact_rule += f"\n- {launch_rule}"
        if enable_visual_ab:
            os.makedirs(visual_ab_dir, exist_ok=True)
            visual_ab_rule = (
                f"REAL-PIXEL VISUAL A/B PROTOTYPING (SILENT): When designing a visual screen, hero, logo, 3D lookdev, "
                f"or visual layout, silently render 2 genuinely distinct flagship visual variants (A and B, headless/offscreen, "
                f"0 visible window) as PNGs inside `{visual_ab_dir}` (outside the target Git repo), inspect both via `read_file`, "
                f"apply the stronger direction in the workspace, and return both in `ab_variants` "
                f"([{{'label':'A','concept':'...','artifact_path':'...'}}, {{'label':'B',...}}]). "
                f"If the task is purely non-visual logic inside a visual repo, return `ab_variants: []`."
            )
        else:
            visual_ab_rule = "Return `ab_variants: []`."
        video_fast_rule = (
            "VIDEO KEYFRAMES-FIRST RULE: In this Champion v1 pass BEFORE Jury approval, render ONLY crisp "
            "keyframes + a multi-scene contact sheet (or fast low-res preview, ~1-2 min) so the Jury validates "
            "framing, typography, rhythm, and DA first. Do NOT run the heavy 60fps full MP4 export until final approval."
            if is_video_studio
            else ""
        )
        if apply_to_workspace:
            workspace_dirty_unverified = True
            workspace_touched_by_run = True
        stage2_followup_block = await poll_live_followups("stage_2_compete")
        focused_jury_notes_block = arena_core.format_jury_notes_block(arena_core.load_jury_notes(run_dir)) if is_focused_single else ""
        group_synth_threshold = arena_core.resolve_group_synthesis_threshold(
            direct_disjoint_write=direct_disjoint_write
        )
        _pipeline_mod = _load_sibling_module("foxswarm_pipeline")
        _pipeline_fn = getattr(_pipeline_mod, "run_wave_with_pipelined_groups", None) if _pipeline_mod is not None else None

        async def _run_group_synth_for_pass(pass_num, g_idx, g_entries, wave_quota_state=None):
            group_track_index = arena_core.format_track_index_for_prompt(
                g_entries,
                heading_prefix="Builder" if is_parallel_builders else "Specialist",
            )
            group_intro = (
                f"Role: Group Integrator #{g_idx} (Pass {pass_num})\n\n"
                f"Audit compatibility across these {len(g_entries)} builders already edited on disk, flag contract drift, and condense into ONE concise group report."
                if direct_disjoint_write
                else f"Role: Group Integrator #{g_idx} (Pass {pass_num})\n\n"
                f"Verify cross-module interface compatibility across these {len(g_entries)} parallel module builders, "
                "reconcile any contract or file-boundary conflict, and combine all disjoint patches losslessly "
                "into ONE clean group patch set for the Lead Integrator."
                if is_parallel_builders
                else f"Role: Group Synthesizer #{g_idx} (Pass {pass_num})\n\n"
                f"Fuse every concrete breakthrough, architectural choice, and ready-to-apply code/design detail from these "
                f"{len(g_entries)} parallel specialists into ONE dense, lossless group blueprint."
            )
            return await safe_run_agent(
                "stage_2_semi",
                f"""{group_intro}

Mission & Project Dossier
- Goal: {goal_line}
- Look-Dev bar: {look_dev_brief}
{opt_brief_line}
{inline_req_block}{worker_workspace_block}{compact_contracts_block}
Group #{g_idx} Track Files ({len(g_entries)} Agents, Read Every File via read_file)
{group_track_index}

Constraints & Isolation
- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly.
{speed_rule_semi}
- DON'T summarize from the index alone or drop concrete file paths, line numbers, unified diffs, edge-case fixes, or test assertions. INSTEAD call read_file on every listed track file above and merge all compatible decisions/patches within 2,000 words, flagging any cross-module conflict explicitly. BECAUSE Lead Integrator/Synthesizer relies on your group output with zero lost details.
- DON'T emit em-dashes or en-dashes. INSTEAD use short hyphens, colons, or commas. BECAUSE long dashes fail automated quality gates.
""",
                competitor_schema,
                role=(
                    f"Group Integrator P{pass_num} · G{g_idx}"
                    if is_parallel_builders
                    else f"Group Synth P{pass_num} · G{g_idx}"
                ),
                workspace="inherit",
                model=model_tier,
                retries=0,
                detail_fr=(
                    f"Integrating module group {g_idx} ({len(g_entries)} builders) in read-only sandbox"
                    if is_parallel_builders
                    else f"Condensing group {g_idx} ({len(g_entries)} agents) in read-only sandbox"
                ),
                type_name=arena_core.resolve_worker_type_name("stage_2_semi"),
                wave_quota_state=wave_quota_state,
            )

        all_candidates = []
        stalled_or_failed_tracks = []
        pipelined_group_candidates = []
        pipelined_unbatched_entries = []
        pipelined_unbatched_candidates = []
        non_pipelined_wave_winners = []
        _pipe_covered_paths = set()
        _pipe_track_seq = [max(_completed_tracks_by_idx.keys(), default=0)]
        _pipe_group_seq = [len(_completed_groups_records)]
        _pipe_semi_emitted = [False]
        _pipe_cand_by_path = {}
        for _k_idx, _k_entry in _completed_tracks_by_idx.items():
            if _k_entry.get("file_path") and _k_idx in _completed_candidates_by_idx:
                _pipe_cand_by_path[_k_entry["file_path"]] = _completed_candidates_by_idx[_k_idx]

        def _record_completed_track(track_idx, ang_obj, cand_val):
            idx_i = max(1, int(track_idx))
            if idx_i in _completed_tracks_by_idx and idx_i in _completed_candidates_by_idx:
                return _completed_tracks_by_idx[idx_i]
            entry = arena_core.write_single_track_entry(
                run_id,
                cand_val,
                idx_i,
                prefix="track",
                runs_dir=runs_dir,
            )
            sha256_hex, size_bytes = arena_core.compute_file_sha256(entry["file_path"])
            try:
                rel_p = os.path.relpath(entry["file_path"], run_dir).replace("\\", "/")
            except ValueError:
                rel_p = f"tracks/track_{idx_i}.md"
            ang_name = entry.get("angle_name") or ((ang_obj.get("name") if isinstance(ang_obj, dict) else "") or f"Track {idx_i}")
            track_rec = {
                **entry,
                "index": idx_i,
                "track_id": f"track_{idx_i}",
                "name": ang_name,
                "owned_scope": arena_core._strip_raw_md_symbols((ang_obj.get("owned_scope") if isinstance(ang_obj, dict) else "") or ""),
                "rel_path": rel_p,
                "skills_applied": list((cand_val.get("skills_applied") if isinstance(cand_val, dict) else None) or []),
                "sha256": sha256_hex,
                "size_bytes": int(size_bytes),
                "completed_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            }
            _completed_tracks_by_idx[idx_i] = track_rec
            _completed_candidates_by_idx[idx_i] = cand_val
            _pipe_cand_by_path[track_rec["file_path"]] = cand_val
            if is_focused_single and idx_i == 1 and isinstance(cand_val, dict):
                state["focused_completed_candidate"] = arena_core.sanitize_payload_dashes(cand_val)
            _persist_resume_checkpoint(status="running")
            return track_rec

        def _write_one_pipeline_track(cand, track_idx=None, ang_obj=None):
            if track_idx is not None:
                return _record_completed_track(track_idx, ang_obj, cand)
            _pipe_track_seq[0] += 1
            entry = arena_core.write_single_track_entry(
                run_id,
                cand,
                _pipe_track_seq[0],
                prefix="track",
                runs_dir=runs_dir,
            )
            _pipe_cand_by_path[entry["file_path"]] = cand
            return entry

        pending_indexed_angles = [
            (idx_i, ang_i)
            for idx_i, ang_i in enumerate(angles, start=1)
            if idx_i not in _completed_tracks_by_idx
        ]
        if _completed_tracks_by_idx:
            total_succeeded = len(_completed_tracks_by_idx)
            log(
                f"[RESUME] Verified {len(_completed_tracks_by_idx)}/{len(angles)} completed Stage 2 track(s) on disk; "
                f"skipping verified tracks ({len(pending_indexed_angles)} remaining)."
            )
            emit_live(
                "tracks_resumed",
                {
                    "stage_id": "stage_2_compete",
                    "verified_count": len(_completed_tracks_by_idx),
                    "pending_count": len(pending_indexed_angles),
                    "verified_indices": sorted(_completed_tracks_by_idx.keys()),
                    "pending_indices": [i for i, _ in pending_indexed_angles],
                },
            )
        elif pending_indexed_angles:
            _persist_resume_checkpoint(status="running")

        while pending_indexed_angles:
            waves_run += 1
            w_idx = waves_run
            stage2_followup_block = arena_core.format_live_followup_block(live_followups)
            if requested_wave_size is not None and str(requested_wave_size).strip() != "":
                cur_wsz = arena_core.compute_optimal_wave_size(len(pending_indexed_angles), heavy_local, free_ram_gb, override=requested_wave_size, studio_ram_profile=studio_blend["studio_ram_profile"])
            elif len(pending_indexed_angles) >= 20:
                cur_ram = free_ram_gb if w_idx == 1 else arena_core.get_free_ram_gb()
                cur_wsz = arena_core.compute_optimal_wave_size(len(pending_indexed_angles), heavy_local, cur_ram, override=None, studio_ram_profile=studio_blend["studio_ram_profile"])
            else:
                cur_wsz = len(pending_indexed_angles)
            wave_indexed, remaining_indexed = pending_indexed_angles[:cur_wsz], pending_indexed_angles[cur_wsz:]
            wave_angles = [ang_item for _, ang_item in wave_indexed]
            est_waves = w_idx + ((len(remaining_indexed) + max(1, cur_wsz) - 1) // max(1, cur_wsz))
            log(f"Wave {w_idx}/{est_waves}: launching {len(wave_angles)} agents in parallel...")
            emit_live(
                "wave_progress",
                {
                    "wave_idx": w_idx,
                    "total_waves": est_waves,
                    "completed": 0,
                    "total": len(wave_angles),
                    "succeeded": 0,
                    "failed": 0,
                },
            )

            comp_write_rule = _stage2_write_rule(
                is_parallel_builders,
                comp_workspace,
                direct_disjoint=direct_disjoint_write,
                focused_mode=is_focused_single,
                can_apply=apply_to_workspace,
            )
            word_cap_hint = "600 words" if direct_disjoint_write else ("1,400 words" if is_focused_single else ("2,200 words" if is_parallel_builders else "1,200 words"))
            wave_quota_state = arena_core.create_wave_quota_state()

            def _record_wave_quota(q_err_obj):
                arena_core.trip_wave_quota_state(wave_quota_state, q_err_obj)

            async def run_comp(indexed_item):
                pos_idx, pair_or_ang = indexed_item
                if isinstance(pair_or_ang, (tuple, list)) and len(pair_or_ang) == 2 and isinstance(pair_or_ang[0], int):
                    track_idx, a = pair_or_ang
                else:
                    track_idx, a = pos_idx + 1, pair_or_ang
                stagger_s = arena_core.compute_wave_stagger_delay(pos_idx, total_in_wave=len(wave_angles))
                if stagger_s > 0.0:
                    await asyncio.sleep(stagger_s)
                if wave_quota_state["hit"]:
                    return {
                        "ok": False,
                        "label": a.get("name") or f"Track {track_idx}",
                        "stalled": False,
                        "timed_out": False,
                        "quota_exhausted": True,
                        "quota_deferred": True,
                        "quota_error": wave_quota_state["error"],
                        "retry_after_s": max(0, wave_quota_state["delay_s"]),
                        "error": "Deferred because sibling agent in wave hit quota limit",
                    }
                owned_scope = arena_core._strip_raw_md_symbols(a.get("owned_scope") or a.get("name") or "")
                do_not_touch = arena_core._strip_raw_md_symbols(
                    a.get("do_not_touch") or "Shared workspace files outside your assigned track boundaries"
                )
                deliverable_contract = arena_core._strip_raw_md_symbols(
                    a.get("deliverable_contract") or "Exact, ready-to-apply spec/diff + verification checklist"
                )
                strategy_plain = arena_core._strip_raw_md_symbols(a.get("strategy") or "")
                scoped_contracts = arena_core.filter_contracts_for_scope(shared_contracts, owned_scope, a.get("name", ""))
                _scoped_contracts_text = arena_core.format_shared_contracts_block(
                    scoped_contracts,
                    heading="Shared Contracts (Must Honor)",
                    include_guard=True,
                )
                scoped_contracts_block = f"\n{_scoped_contracts_text}\n" if _scoped_contracts_text else ""
                fallback_mission_block = (
                    f"\nMission Context\n{arena_core.truncate_clean_boundary(task_plain, 1200)}\n\nMust-Haves\n{must_haves_inline_md}\n"
                    if len(deliverable_contract) < 160
                    else ""
                )
                look_dev_snippet = arena_core.truncate_clean_boundary(look_dev_plain, 650)
                worker_header = (
                    f"Role: Focused Specialist · {a['name']}\n\n"
                    "Implement and verify this assignment end-to-end strictly inside your owned scope; your verified output proceeds directly to the independent Jury."
                    if is_focused_single
                    else (
                        f"Role: Parallel Module Builder · {a['name']}\n\n"
                        "Implement and verify ONLY your assigned module strictly inside your owned scope, honoring every shared contract."
                        if is_parallel_builders
                        else f"Role: Specialist · {a['name']}\n\n"
                        "Deliver a sharp, non-generic solution honoring every ownership boundary and constraint."
                    )
                )
                curated_vocab_block = ("\n" + curated_vocab_md.strip() + "\n") if curated_vocab_md else ""
                grounding_block = ("\n" + grounding_md.strip() + "\n") if grounding_md else ""
                worker_top_block = f"{stage2_followup_block}{focused_jury_notes_block}" if is_focused_single else stage2_followup_block
                focused_req_block = inline_req_block if is_focused_single else fallback_mission_block
                focused_proof_lines = [
                    f"- Goal: {goal_line}",
                    f"- Visual proof: {visual_artifact_rule}",
                ]
                if enable_visual_ab:
                    focused_proof_lines.append(f"- Visual A/B: {visual_ab_rule}")
                if video_fast_rule:
                    focused_proof_lines.append(f"- Video keyframes-first: {video_fast_rule}")
                if heavy_media_render_hint:
                    focused_proof_lines.append(f"- {heavy_media_render_hint}")
                focused_proof_lines.append(
                    f"- Live jury notes check: Before any heavy final render and before finish, check {jury_notes_path} via read_file if present."
                )
                focused_proof_block = ("\nExecution & Proof Rules\n" + "\n".join(focused_proof_lines) + "\n") if is_focused_single else ""
                worker_heavy_hint_line = f"\n- {heavy_media_render_hint}" if (heavy_media_render_hint and not is_focused_single) else ""
                active_speed_rule = speed_rule_focused if is_focused_single else speed_rule_worker
                isolation_line = (
                    "- Isolation: You are the sole specialist on this run; never invent missing files or APIs, report gaps explicitly."
                    if is_focused_single
                    else "- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly."
                )
                kit_block = ""
                if track_kits and 1 <= track_idx <= len(track_kits):
                    _kit_txt = _toolkit_mod.format_toolkit_block(track_kits[track_idx - 1], arena_core.SKILLS_ROOT, toolkit_catalog_path)
                    kit_block = f"{_kit_txt}\n\n" if _kit_txt else ""
                write_why = (
                    "BECAUSE concise, concrete reporting speeds independent Jury verification."
                    if is_focused_single
                    else "BECAUSE concise diffs prevent context truncation during synthesis."
                )
                res = await safe_run_agent(
                    "stage_2_compete",
                    f"""{worker_header}
{worker_top_block}
Assignment
- Track: {a['name']}
- Strategy: {strategy_plain}
- Owned scope: {owned_scope}
- Do not touch: {do_not_touch}
{opt_brief_line}

{kit_block}{worker_workspace_block}
Deliverable Contract
{deliverable_contract}
{focused_req_block}{scoped_contracts_block}{focused_proof_block}
Look-Dev & Quality Bar
{look_dev_snippet}
{curated_vocab_block}{grounding_block}{smart_memory_specialist_block}
Working Rules
{isolation_line}
{active_speed_rule}{worker_heavy_hint_line}
- DON'T violate workspace write rules or dump whole files/boilerplate. INSTEAD follow: {comp_write_rule} Keep solution under {word_cap_hint} with exact patches/decisions and 3 to 6 sharpest items in key_decisions. {write_why}
- DON'T guess unseen interfaces or emit em-dashes/en-dashes. INSTEAD inspect real files before referencing symbols, report any missing contract explicitly, and keep zero long dashes. BECAUSE fabricated APIs or dash leaks trigger automatic Jury rejection.
""",
                    focused_specialist_schema if is_focused_single else competitor_schema,
                    role=f"Focused · {a['name']}" if is_focused_single else f"W{w_idx} · {a['name']}",
                    workspace=comp_workspace,
                    model=model_tier,
                    retries=1 if is_focused_single else 0,
                    is_focused=is_focused_single,
                    wave_quota_state=wave_quota_state,
                    detail_fr=(
                        f"Executing focused specialist '{a['name']}'"
                        if is_focused_single
                        else (
                            f"Building module '{a['name']}' in parallel"
                            if is_parallel_builders
                            else f"Exploring '{a['name']}' in parallel"
                        )
                    ),
                )
                if isinstance(res, dict) and res.get("ok") and "value" in res:
                    _record_completed_track(track_idx, a, res["value"])
                elif isinstance(res, dict) and res.get("quota_exhausted"):
                    _record_wave_quota(res.get("quota_error"))
                return res

            _use_pipeline = bool(
                not is_focused_single
                and len(angles) > group_synth_threshold
                and len(wave_angles) >= 8
                and callable(_pipeline_fn)
            )
            wave_pipelined_used = False
            if _use_pipeline:
                _wave_meta_by_id = {id(ang_a): (pos_i, t_idx_i, ang_a) for pos_i, (t_idx_i, ang_a) in enumerate(wave_indexed)}

                async def _pipeline_run_comp(*fn_args):
                    if len(fn_args) == 2:
                        slot_i, ang_a = fn_args[0], fn_args[1]
                    elif (
                        len(fn_args) == 1
                        and isinstance(fn_args[0], (tuple, list))
                        and len(fn_args[0]) == 2
                        and isinstance(fn_args[0][0], int)
                    ):
                        slot_i, ang_a = fn_args[0]
                    else:
                        ang_a = fn_args[0]
                        slot_i = _wave_meta_by_id.get(id(ang_a), (0, 1, ang_a))[0]
                    if 0 <= slot_i < len(wave_indexed):
                        t_idx_i, ang_pair = wave_indexed[slot_i]
                    else:
                        _, t_idx_i, ang_pair = _wave_meta_by_id.get(id(ang_a), (slot_i, slot_i + 1, ang_a))
                    return await run_comp((slot_i, (t_idx_i, ang_pair)))

                def _unwrap_pipe_cand(obj):
                    if isinstance(obj, dict) and obj.get("ok") is True and isinstance(obj.get("value"), dict):
                        return obj["value"]
                    return obj

                def _pipeline_write_track(*fn_args, **fn_kwargs):
                    if len(fn_args) == 1 and isinstance(fn_args[0], list):
                        return [_write_one_pipeline_track(_unwrap_pipe_cand(c)) for c in fn_args[0]]
                    cand = fn_kwargs.get("candidate")
                    slot_hint = None
                    ang_hint = None
                    if cand is None:
                        if len(fn_args) >= 3:
                            slot_hint, ang_hint, cand = fn_args[0], fn_args[1], fn_args[2]
                        elif len(fn_args) == 2:
                            ang_hint, cand = fn_args[0], fn_args[1]
                        elif fn_args:
                            cand = fn_args[0]
                    t_idx_hint = None
                    if isinstance(slot_hint, int) and 0 <= slot_hint < len(wave_indexed):
                        t_idx_hint, ang_hint = wave_indexed[slot_hint]
                    elif ang_hint is not None and id(ang_hint) in _wave_meta_by_id:
                        _, t_idx_hint, ang_hint = _wave_meta_by_id[id(ang_hint)]
                    return _write_one_pipeline_track(_unwrap_pipe_cand(cand), track_idx=t_idx_hint, ang_obj=ang_hint)

                async def _pipeline_run_group(*fn_args):
                    if len(fn_args) == 2:
                        g_raw = list(fn_args[1])
                    elif (
                        len(fn_args) == 1
                        and isinstance(fn_args[0], (tuple, list))
                        and len(fn_args[0]) == 2
                        and isinstance(fn_args[0][0], int)
                        and isinstance(fn_args[0][1], (list, tuple))
                    ):
                        g_raw = list(fn_args[0][1])
                    else:
                        g_raw = list(fn_args[0])
                    _pipe_group_seq[0] += 1
                    g_idx_p = _pipe_group_seq[0]
                    g_entries_p = [
                        e if (isinstance(e, dict) and e.get("file_path")) else _write_one_pipeline_track(e)
                        for e in g_raw
                    ]
                    if not _pipe_semi_emitted[0]:
                        _pipe_semi_emitted[0] = True
                        emit_live(
                            "phase_started",
                            {
                                "stage_id": "stage_2_semi",
                                "stage_label": (
                                    "Pipelined Group Integration (Pass 1)"
                                    if is_parallel_builders
                                    else "Pipelined Group Synthesis (Pass 1)"
                                ),
                                "progress_pct": 46,
                                "detail_fr": (
                                    "Streaming completed batches of 8-10 specialists into Group Integrators concurrently"
                                    if is_parallel_builders
                                    else "Streaming completed batches of 8-10 specialists into Group Synthesizers concurrently"
                                ),
                            },
                        )
                    g_res = await _run_group_synth_for_pass(1, g_idx_p, g_entries_p, wave_quota_state=wave_quota_state)
                    if isinstance(g_res, dict) and g_res.get("quota_exhausted"):
                        _record_wave_quota(g_res.get("quota_error"))
                    elif isinstance(g_res, dict) and g_res.get("ok"):
                        for ge in g_entries_p:
                            if isinstance(ge, dict) and ge.get("file_path"):
                                _pipe_covered_paths.add(ge["file_path"])
                    return g_res

                pipe_res = await _pipeline_fn(
                    wave_angles,
                    _pipeline_run_comp,
                    _pipeline_run_group,
                    _pipeline_write_track,
                    group_min=8,
                    group_max=10,
                    enable_pipelining=True,
                )
                outcomes = [
                    o if isinstance(o, dict) else (
                        {
                            "ok": False,
                            "quota_exhausted": True,
                            "quota_error": _build_quota_error_from_exc(o, "stage_2_compete", "stage_2_compete", attempt=quota_wait_cycles_session)[0],
                            "error": str(o)[:300],
                        }
                        if (isinstance(o, BaseException) and (_is_quota_exc(o) or arena_core.is_quota_or_rate_limit_error(str(o))))
                        else {"ok": False, "error": repr(o)}
                    )
                    for o in ((pipe_res or {}).get("outcomes") or [])
                ]
                wave_pipelined_used = bool((pipe_res or {}).get("pipelined_used"))
                if wave_pipelined_used:
                    any_pipelined_used = True
                    for pg_i, pg in enumerate((pipe_res or {}).get("pipelined_groups") or [], start=1):
                        if not isinstance(pg, dict):
                            continue
                        pg_entries = list(pg.get("entries") or pg.get("group_entries") or [])
                        pg_out = (
                            pg.get("outcome")
                            if isinstance(pg.get("outcome"), dict)
                            else (pg.get("result") if isinstance(pg.get("result"), dict) else pg)
                        )
                        if pg_out.get("ok") and isinstance(pg_out.get("value"), dict):
                            pipelined_group_candidates.append(pg_out["value"])
                            for raw_e in pg_entries:
                                if isinstance(raw_e, dict) and raw_e.get("file_path"):
                                    _pipe_covered_paths.add(raw_e["file_path"])
                        elif "ok" not in pg_out and ("solution" in pg_out or "summary" in pg_out):
                            pipelined_group_candidates.append(pg_out)
                            for raw_e in pg_entries:
                                if isinstance(raw_e, dict) and raw_e.get("file_path"):
                                    _pipe_covered_paths.add(raw_e["file_path"])
                        else:
                            if pg_out.get("quota_exhausted"):
                                _record_wave_quota(pg_out.get("quota_error"))
                            for raw_e in pg_entries:
                                if isinstance(raw_e, dict) and raw_e.get("file_path"):
                                    pipelined_unbatched_entries.append(raw_e)
                                    pipelined_unbatched_candidates.append(
                                        _pipe_cand_by_path.get(raw_e["file_path"], raw_e)
                                    )
                                    _pipe_covered_paths.add(raw_e["file_path"])
                            if not pg_out.get("quota_exhausted"):
                                g_names = ", ".join(
                                    str(e.get("angle_name") or f"Track {e.get('index', '?')}")
                                    for e in pg_entries[:6]
                                    if isinstance(e, dict)
                                )
                                g_files = ", ".join(
                                    str(e.get("file_path") or "")
                                    for e in pg_entries[:6]
                                    if isinstance(e, dict) and e.get("file_path")
                                )
                                stalled_or_failed_tracks.append({
                                    "name": f"Pipelined Group W{w_idx} G{pg_i}" + (f" ({len(pg_entries)} tracks: {g_names})" if pg_entries else ""),
                                    "owned_scope": g_files,
                                    "deliverable_contract": "Inspect listed track files via read_file and integrate their changes directly.",
                                    "stalled": bool(pg_out.get("stalled")),
                                    "reason": arena_core.truncate_clean_boundary(
                                        str(pg_out.get("error") or "pipelined group synthesis failed"), 160
                                    ),
                                })
                    for ub in (pipe_res or {}).get("unbatched_entries") or []:
                        if isinstance(ub, dict) and ub.get("file_path"):
                            pipelined_unbatched_entries.append(ub)
                            pipelined_unbatched_candidates.append(_pipe_cand_by_path.get(ub["file_path"], ub))
                            _pipe_covered_paths.add(ub["file_path"])
                        elif isinstance(ub, dict):
                            ub_entry = _write_one_pipeline_track(ub)
                            pipelined_unbatched_entries.append(ub_entry)
                            pipelined_unbatched_candidates.append(ub)
                            if ub_entry.get("file_path"):
                                _pipe_covered_paths.add(ub_entry["file_path"])
            else:
                outcomes = await parallel(list(enumerate(wave_indexed)), run_comp)

            outcomes = [
                o if isinstance(o, dict) else (
                    {
                        "ok": False,
                        "quota_exhausted": True,
                        "quota_error": _build_quota_error_from_exc(o, "stage_2_compete", "stage_2_compete", attempt=quota_wait_cycles_session)[0],
                        "error": str(o)[:300],
                    }
                    if (isinstance(o, BaseException) and (_is_quota_exc(o) or arena_core.is_quota_or_rate_limit_error(str(o))))
                    else {"ok": False, "error": repr(o)}
                )
                for o in (outcomes or [])
            ]
            if comp_workspace != "inherit" and any(isinstance(o, dict) and o.get("workspace_fallback") for o in outcomes):
                log("[WORKSPACE-FALLBACK] Downgrading remaining waves to workspace='inherit'.")
                comp_workspace = "inherit"

            winners = []
            quota_retry_indexed = []
            wave_non_quota_failed = 0
            for (t_idx_item, ang), out_item in zip(wave_indexed, outcomes):
                if isinstance(out_item, dict) and out_item.get("ok") and "value" in out_item:
                    _record_completed_track(t_idx_item, ang, out_item["value"])
                    winners.append(out_item["value"])
                elif isinstance(out_item, dict) and out_item.get("quota_exhausted"):
                    quota_retry_indexed.append((t_idx_item, ang))
                    _record_wave_quota(out_item.get("quota_error"))
                else:
                    wave_non_quota_failed += 1
                    stalled_or_failed_tracks.append({
                        "name": arena_core._strip_raw_md_symbols(ang.get("name") or (out_item.get("label") if isinstance(out_item, dict) else "") or "Track"),
                        "owned_scope": arena_core._strip_raw_md_symbols(ang.get("owned_scope") or ""),
                        "deliverable_contract": arena_core._strip_raw_md_symbols(ang.get("deliverable_contract") or ang.get("strategy") or ""),
                        "stalled": bool(out_item.get("stalled")) if isinstance(out_item, dict) else False,
                        "reason": arena_core.truncate_clean_boundary(
                            str((out_item.get("error") if isinstance(out_item, dict) else repr(out_item)) or "failed"),
                            160,
                        ),
                    })
            total_succeeded = len(_completed_tracks_by_idx)
            total_failed += wave_non_quota_failed
            pending_indexed_angles = quota_retry_indexed + remaining_indexed
            emit_live(
                "wave_progress",
                {
                    "wave_idx": w_idx,
                    "total_waves": est_waves,
                    "completed": len(outcomes),
                    "total": len(wave_angles),
                    "succeeded": len(winners),
                    "failed": wave_non_quota_failed,
                    **({"quota_deferred": len(quota_retry_indexed)} if quota_retry_indexed else {}),
                },
            )
            if winners:
                all_candidates.extend(winners)
                if not wave_pipelined_used:
                    non_pipelined_wave_winners.extend(winners)
            _persist_resume_checkpoint(status="running")
            if quota_retry_indexed or wave_quota_state["hit"]:
                wave_q_err = wave_quota_state["error"] or _extract_quota_error_from_outcomes(outcomes, "stage_2_compete")
                if wave_q_err is None:
                    wave_q_err, _, _ = _build_quota_error_from_exc(
                        RuntimeError("Quota limit reached during Stage 2 wave"),
                        "stage_2_compete",
                        "stage_2_compete",
                        attempt=quota_wait_cycles_session,
                    )
                await handle_quota_pause_or_wait(wave_q_err, paused_stage="stage_2_compete")

        ordered_completed_indices = sorted(_completed_tracks_by_idx.keys())
        if not ordered_completed_indices:
            if git_enabled and pre_run_git_tree:
                arena_core.restore_git_tree(git_root, temp_git_index, pre_run_git_tree, pre_run_git_files)
                workspace_dirty_unverified = False
            elif pre_run_nongit_backup or pre_run_nongit_inventory is not None:
                arena_core.restore_workspace_files(
                    pre_run_nongit_backup,
                    work_dir=cwd,
                    baseline_files=pre_run_nongit_inventory,
                    scopes=nongit_inventory_scopes,
                    exclude_dirs=[runs_dir],
                )
                workspace_dirty_unverified = False
            raise RuntimeError("All competitors failed.")

        if not is_focused_single and any_pipelined_used and pipelined_group_candidates:
            for c_idx in ordered_completed_indices:
                c_entry = _completed_tracks_by_idx[c_idx]
                c_path = c_entry.get("file_path")
                if c_path and c_path not in _pipe_covered_paths:
                    pipelined_unbatched_entries.append(c_entry)
                    pipelined_unbatched_candidates.append(_completed_candidates_by_idx[c_idx])
                    _pipe_covered_paths.add(c_path)
            group_track_entries = arena_core.write_all_track_files(
                run_id,
                pipelined_group_candidates,
                prefix="group_p1_g",
                runs_dir=runs_dir,
            )
            for g_pos, g_ent in enumerate(group_track_entries, start=1):
                g_sha, g_sz = arena_core.compute_file_sha256(g_ent["file_path"])
                g_idx_val = int(g_ent.get("index") if g_ent.get("index") is not None else g_pos)
                _completed_groups_records.append({
                    **g_ent,
                    "pass": 1,
                    "group_idx": g_idx_val,
                    "sha256": g_sha,
                    "size_bytes": int(g_sz),
                })
            all_candidates = list(pipelined_group_candidates) + list(pipelined_unbatched_candidates)
            current_track_entries = list(group_track_entries) + list(pipelined_unbatched_entries)
            synth_pass = 1
            _persist_resume_checkpoint(status="running")
            log(
                f"[PIPELINE] Concurrent Pass 1 condensed wave into {len(pipelined_group_candidates)} group(s) "
                f"+ {len(pipelined_unbatched_entries)} unbatched track(s)."
            )
        else:
            all_candidates = [_completed_candidates_by_idx[i] for i in ordered_completed_indices]
            current_track_entries = [_completed_tracks_by_idx[i] for i in ordered_completed_indices]
            synth_pass = 0
        total_succeeded = len(ordered_completed_indices)
        if is_focused_single:
            spec_val = arena_core.sanitize_payload_dashes(all_candidates[0])
            spec_name = spec_val.get("angle_name") or angles[0].get("name") or "Focused Specialist"
            spec_files = list(spec_val.get("files_touched") or [])
            if not spec_files and apply_to_workspace and focused_resolved_paths:
                spec_files = arena_core.snapshot_workspace_inventory(
                    cwd,
                    scopes=focused_resolved_paths,
                    exclude_dirs=[runs_dir],
                    max_files=64,
                )
            spec_deliv = spec_val.get("solution") or spec_val.get("deliverable") or spec_val.get("summary") or ""
            best_champion = arena_core.sanitize_payload_dashes({
                "summary": spec_val.get("summary") or "",
                "merged_from": [spec_name],
                "deliverable": spec_deliv,
                "files_touched": spec_files,
                "rendered_artifacts": list(spec_val.get("rendered_artifacts") or []),
                "ab_variants": list(spec_val.get("ab_variants") or []),
                "self_checks_run": list(spec_val.get("self_checks_run") or []),
            })
            arena_core.write_champion_deliverable_file(
                run_id,
                best_champion,
                label="champion_r1",
                runs_dir=runs_dir,
                min_chars=0,
            )

    if not s2_resumed and not is_focused_single:

        # Parallel intermediate group synthesis/integration (groups of 8-10):
        # > 18 in direct_disjoint_write mode (code is already on disk + reports are tiny), > 10 otherwise.
        while len(all_candidates) > group_synth_threshold:
            synth_pass += 1
            groups = arena_core.partition_synthesis_groups(current_track_entries, min_group=8, max_group=10)
            log(
                f"Intermediate {'integration' if is_parallel_builders else 'synthesis'} pass {synth_pass}: "
                f"condensing {len(all_candidates)} specialist outputs in parallel across {len(groups)} group(s) of 8-10 agents..."
            )
            emit_live(
                "phase_started",
                {
                    "stage_id": "stage_2_semi",
                    "stage_label": (
                        f"Group Integration (Pass {synth_pass})"
                        if is_parallel_builders
                        else f"Group Synthesis (Pass {synth_pass})"
                    ),
                    "progress_pct": 48,
                    "detail_fr": (
                        f"Integrating {len(all_candidates)} parallel module patches in {len(groups)} group(s) of 8-10"
                        if is_parallel_builders
                        else f"Synthesizing {len(all_candidates)} parallel outputs in {len(groups)} group(s) of 8-10 via disk tracks"
                    ),
                },
            )

            g_wave_quota_state = arena_core.create_wave_quota_state()

            async def run_group_synth(indexed_group):
                g_idx, g_entries = indexed_group
                return await _run_group_synth_for_pass(synth_pass, g_idx, g_entries, wave_quota_state=g_wave_quota_state)

            _current_stage_id = "stage_2_semi"
            pending_groups = list(enumerate(groups, start=1))
            settled_groups_map = {}
            while pending_groups:
                g_wave_quota_state = arena_core.create_wave_quota_state()
                batch_g_outcomes = await parallel(pending_groups, run_group_synth)
                retry_groups = []
                quota_g_outs = []
                for (g_idx_item, g_entries_item), g_out in zip(pending_groups, batch_g_outcomes):
                    if isinstance(g_out, dict) and g_out.get("quota_exhausted"):
                        retry_groups.append((g_idx_item, g_entries_item))
                        quota_g_outs.append(g_out)
                    else:
                        settled_groups_map[g_idx_item] = g_out
                        if isinstance(g_out, dict) and g_out.get("ok") and "value" in g_out:
                            g_ent = arena_core.write_single_track_entry(
                                run_id,
                                g_out["value"],
                                g_idx_item,
                                prefix=f"group_p{synth_pass}_g",
                                runs_dir=runs_dir,
                            )
                            g_sha, g_sz = arena_core.compute_file_sha256(g_ent["file_path"])
                            _completed_groups_records.append({
                                **g_ent,
                                "pass": int(synth_pass),
                                "group_idx": int(g_idx_item),
                                "sha256": g_sha,
                                "size_bytes": int(g_sz),
                            })
                            _persist_resume_checkpoint(status="running")
                if retry_groups:
                    g_q_err = _extract_quota_error_from_outcomes(quota_g_outs, "stage_2_semi")
                    await handle_quota_pause_or_wait(g_q_err, paused_stage="stage_2_semi")
                    pending_groups = retry_groups
                    continue
                break
            group_outcomes = [settled_groups_map[g_i] for g_i in range(1, len(groups) + 1)]
            reduced = []
            for g_idx, (g_entries, o) in enumerate(zip(groups, group_outcomes), start=1):
                if o["ok"]:
                    reduced.append(o["value"])
                else:
                    g_names = ", ".join(str(e.get("angle_name") or f"Track {e.get('index', '?')}") for e in g_entries)
                    g_files = ", ".join(str(e.get("file_path") or "") for e in g_entries if e.get("file_path"))
                    stalled_or_failed_tracks.append({
                        "name": f"Group P{synth_pass} G{g_idx} ({len(g_entries)} tracks: {g_names})",
                        "owned_scope": g_files,
                        "deliverable_contract": "Inspect listed track files via read_file and integrate their changes directly.",
                        "stalled": bool(o.get("stalled")),
                        "reason": arena_core.truncate_clean_boundary(str(o.get("error") or "group synthesis failed"), 160),
                    })
            if not reduced:
                all_candidates = all_candidates[:10]
                current_track_entries = current_track_entries[:10]
                break
            all_candidates = reduced
            current_track_entries = arena_core.write_all_track_files(
                run_id,
                all_candidates,
                prefix=f"group_p{synth_pass}_g",
                runs_dir=runs_dir,
            )

        emit_live(
            "phase_started",
            {
                "stage_id": "stage_2_synth",
                "stage_label": (
                    "Lead Integration & Unified Verification"
                    if is_parallel_builders
                    else "Champion Synthesis & Implementation"
                ),
                "progress_pct": 55,
                "detail_fr": (
                    f"Applies all {len(all_candidates)} parallel module patches onto the real workspace and runs unified tests"
                    if is_parallel_builders
                    else f"Synthesizes the strongest breakthroughs from {len(all_candidates)} tracks into verified Champion v1"
                ),
            },
        )

        synth_action = (
            "All builders ALREADY edited disjoint `owned_scope` files on disk. Batch-read their reports and ONLY the changed line ranges/cross-module glue (never re-read whole untouched files or re-type code), reconcile glue, run final syntax/build/tests/silent QA ONCE in 1-2 combined commands, list all modified paths in `files_touched` and proofs in `rendered_artifacts`."
            if direct_disjoint_write
            else "Apply ALL parallel module patches cleanly onto the real workspace, reconcile any cross-module "
            "contract drift, run the unified build and test suite ONCE at the end (100% silently), list every "
            "modified path in `files_touched` and every rendered proof path in `rendered_artifacts`, and return."
            if (is_parallel_builders and apply_to_workspace)
            else (
                "Implement the winning fused champion cleanly in the active workspace, run ALL verification checks "
                "ONCE at the end of your patch (never loop heavy scans/builds repeatedly), list every modified path "
                "in `files_touched` and every rendered proof path in `rendered_artifacts`, and return the summary."
                if apply_to_workspace
                else "Produce the single strongest, cohesive, publication-grade fused deliverable in `deliverable`."
            )
        )

        lead_track_index = arena_core.format_track_index_for_prompt(
            current_track_entries,
            heading_prefix="Builder Report" if direct_disjoint_write else ("Module Patch" if is_parallel_builders else "Track"),
        )
        missing_tracks_block = ""
        if stalled_or_failed_tracks:
            mt_lines = [
                f"- {mt['name']}"
                + (f" [scope: {mt['owned_scope']}]" if mt["owned_scope"] else "")
                + f" ({'stalled/timed out' if mt['stalled'] else 'failed'}: {mt['reason']}): {mt['deliverable_contract']}"
                for mt in stalled_or_failed_tracks
            ]
            missing_tracks_block = (
                "\nIncomplete / Stalled Tracks (Take Over Directly)\n"
                "The following parallel track(s) stalled or failed after automatic recovery. Complete their assigned scope "
                "cleanly during integration so zero user requirement is lost:\n"
                + "\n".join(mt_lines)
                + "\n"
            )
        synth_followup_block = await poll_live_followups("stage_2_synth")
        synth_jury_notes_block = arena_core.format_jury_notes_block(arena_core.load_jury_notes(run_dir))

        if (
            not is_parallel_builders
            and not is_focused_single
            and len(all_candidates) >= 2
            and _harness_guards_mod is not None
            and _harness_guards_mod.guards_enabled()
            and hasattr(_harness_guards_mod, "check_diversity_collapse")
        ):
            try:
                _cand_texts = [
                    str((c.get("solution") or c.get("summary") or "") if isinstance(c, dict) else c)
                    for c in all_candidates
                ]
                _diversity_check = _harness_guards_mod.check_diversity_collapse(_cand_texts)
                if _diversity_check.get("collapsed"):
                    log(
                        f"[DIVERSITY-GUARD] Competing tracks showed high similarity "
                        f"(mean_line_jaccard={_diversity_check['mean_line_jaccard']}); "
                        "Lead Synthesizer should verify distinct trade-offs."
                    )
            except Exception:
                _diversity_check = None

        contract_drift_block = ""
        if apply_to_workspace and direct_disjoint_write:
            _drift_scopes = []
            if disjoint_check.get("resolved_paths"):
                _drift_scopes.extend(disjoint_check["resolved_paths"])
            else:
                for _ang in angles:
                    for _tok in arena_core._split_scope_tokens(_ang.get("owned_scope")):
                        _norm_p, _err = arena_core._normalize_scope_path(_tok, cwd=cwd)
                        if _err == "ok" and _norm_p:
                            _drift_scopes.append(_norm_p)
            _drift_files = (
                arena_core.snapshot_workspace_inventory(
                    cwd,
                    scopes=_drift_scopes,
                    exclude_dirs=[runs_dir],
                    max_files=128,
                )
                if _drift_scopes
                else []
            )
            if _drift_files:
                try:
                    _drift_report = await asyncio.to_thread(
                        arena_core.check_cross_module_contracts, cwd, _drift_files
                    )
                    if isinstance(_drift_report, dict) and int(_drift_report.get("drift_count") or 0) > 0:
                        _raw_drift = arena_core.format_contract_drift_block(_drift_report)
                        if _raw_drift and _raw_drift.strip():
                            contract_drift_block = "\n" + arena_core.strip_long_dashes(_raw_drift.strip()) + "\n"
                        log(
                            f"[CONTRACT-DRIFT] Detected {_drift_report['drift_count']} cross-module contract drift issue(s) "
                            f"across {_drift_report.get('checked_files', len(_drift_files))} file(s) before Lead Integration."
                        )
                except Exception as _cd_exc:
                    log(
                        f"[CONTRACT-DRIFT] Skipped pre-integration contract scan: "
                        f"{arena_core.strip_long_dashes(str(_cd_exc))[:120]}"
                    )

        synth_header = (
            f"Role: Lead Integrator (Champion v1 · Direct Disk Integration)\n\n"
            f"Verify and integrate ALL {len(current_track_entries)} parallel modules ALREADY written on disk into ONE unified, verified Champion v1."
            if direct_disjoint_write
            else f"Role: Lead Integrator (Champion v1)\n\n"
            f"Integrate ALL {len(current_track_entries)} parallel module patches into ONE unified, verified Champion v1 on the real workspace."
            if is_parallel_builders
            else f"Role: Lead Synthesizer (Champion v1)\n\n"
            f"Fuse the strongest breakthroughs across ALL {len(current_track_entries)} specialist tracks into ONE cohesive, production-ready Champion v1."
        )

        video_fast_line = f"- Video keyframes-first: {video_fast_rule}" if video_fast_rule else ""
        heavy_render_line = f"- {heavy_media_render_hint}\n" if heavy_media_render_hint else ""
        track_files_heading = "Parallel Module Patch Files" if is_parallel_builders else "Specialist Track Files"
        _current_stage_id = "stage_2_synth"
        while True:
            synth_followup_block = arena_core.format_live_followup_block(live_followups)
            synth_res = await safe_run_agent(
                "stage_2_synth",
                f"""{synth_header}
{contract_drift_block}{synth_followup_block}{synth_jury_notes_block}
Execution Mandate
{synth_action}
- Goal: {goal_line}
- Active studios: {active_studios_line} | Selected skills: {selected_skills_line}
{opt_brief_line}
- Visual proof: {visual_artifact_rule}
- Visual A/B: {visual_ab_rule}
{video_fast_line}
{heavy_render_line}- Look-Dev bar: {look_dev_brief}
{lead_kit_block}{inline_req_block}{worker_workspace_block}{compact_contracts_block}{smart_memory_lead_block}{missing_tracks_block}
{track_files_heading} ({len(current_track_entries)} Files, Read Every File via read_file)
{lead_track_index}

Constraints & Isolation
- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly.
{speed_rule_lead}
- Live jury notes check: Before any heavy final render (e.g. MP4 export) and before finish, check {jury_notes_path} via read_file if present (and inspect any attachment paths via read_file) so live remarks fold into this pass without double renders.
- DON'T rely on summaries, loop builds mid-patch, or spawn visible windows. INSTEAD batch-read track files above, honor follow-ups, integrate cleanly, and run tests, builds, and silent captures ONCE at the end. BECAUSE single-pass silent QA cuts wall time.
- DON'T claim unverified proofs or ship em-dashes/en-dashes or personal user paths. INSTEAD list exact files_touched, visually inspect every PNG in rendered_artifacts via read_file, and keep 0 long dashes and portable paths. BECAUSE deterministic preflight probes cap missing proofs at 80/100 and anti-patterns at 75/100.
""",
                champion_schema,
                role="Lead Integrator (Champion v1)" if is_parallel_builders else "Lead Synthesizer (Champion v1)",
                workspace="inherit",
                model=model_tier,
                retries=1,
                detail_fr=(
                    "Integrates parallel module patches and runs unified verification"
                    if is_parallel_builders
                    else "Merges the strongest breakthroughs and implements Champion v1"
                ),
            )
            if isinstance(synth_res, dict) and synth_res.get("quota_exhausted"):
                await handle_quota_pause_or_wait(
                    synth_res.get("quota_error") or _extract_quota_error_from_outcomes([synth_res], "stage_2_synth"),
                    paused_stage="stage_2_synth",
                )
                continue
            break

        if synth_res["ok"]:
            best_champion = arena_core.sanitize_payload_dashes(synth_res["value"])
        else:
            fb_files = (
                arena_core.snapshot_workspace_inventory(
                    cwd,
                    scopes=list(disjoint_check.get("resolved_paths") or []),
                    exclude_dirs=[runs_dir],
                    max_files=64,
                )
                if direct_disjoint_write
                else []
            )
            best_champion = arena_core.sanitize_payload_dashes({
                "summary": all_candidates[0]["summary"],
                "merged_from": [all_candidates[0]["angle_name"]],
                "deliverable": all_candidates[0]["solution"],
                "files_touched": fb_files,
                "rendered_artifacts": [],
                "ab_variants": [],
                "self_checks_run": [],
            })

    if not s2_resumed:

        # Real-Pixel Visual A/B Selector when >= 2 verified PNGs exist on disk
        if enable_visual_ab:
            ab_check = arena_core.verify_visual_ab_variants(best_champion.get("ab_variants"), cwd)
            if ab_check["ready_for_ab"]:
                emit_live(
                    "phase_started",
                    {
                        "stage_id": "stage_2_visual_ab",
                        "stage_label": "Real-Pixel Visual A/B Selection",
                        "progress_pct": 66,
                        "detail_fr": "Comparing 2 rendered PNG variants on real pixels",
                    },
                )
                ab_schema = {
                    "type": "object",
                    "properties": {
                        "winner_label": {"type": "string"},
                        "winner_artifact_path": {"type": "string"},
                        "visual_rationale_fr": {"type": "string"},
                        "borrow_from_other_variant": {"type": "array", "items": {"type": "string"}},
                    },
                    "required": ["winner_label", "winner_artifact_path", "visual_rationale_fr", "borrow_from_other_variant"],
                }
                _use_blind_ab = (
                    os.environ.get("FOXSWARM_BLIND_IDS", "1").strip() != "0"
                    and _harness_guards_mod is not None
                    and _harness_guards_mod.guards_enabled()
                    and hasattr(_harness_guards_mod, "assign_blind_ids")
                )
                _ab_id_to_lbl = {}
                _ab_raw_labels = []
                _ab_seen_lbls = {}
                for idx, v in enumerate(ab_check["verified"]):
                    base_lbl = str(v.get("label") or f"v{idx + 1}").strip() or f"v{idx + 1}"
                    cnt_lbl = _ab_seen_lbls.get(base_lbl, 0) + 1
                    _ab_seen_lbls[base_lbl] = cnt_lbl
                    _ab_raw_labels.append(base_lbl if cnt_lbl == 1 else f"{base_lbl} ({cnt_lbl})")
                if _use_blind_ab:
                    _ab_id_to_lbl, _ab_lbl_to_id = _harness_guards_mod.assign_blind_ids(
                        _ab_raw_labels, run_id=run_id, round_idx=0, mode="visual_ab"
                    )
                    ab_variants_md = "\n".join(
                        f"- Variant {_ab_lbl_to_id.get(_ab_raw_labels[idx], '?')}: "
                        f"{v.get('artifact_path', '')} ({v.get('concept', '')})"
                        for idx, v in sorted(enumerate(ab_check["verified"]), key=lambda p: _ab_lbl_to_id.get(_ab_raw_labels[p[0]], "ZZ"))
                    )
                else:
                    ab_variants_md = "\n".join(
                        f"- Variant {v.get('label', '?')}: {v.get('artifact_path', '')} ({v.get('concept', '')})"
                        for v in ab_check["verified"]
                    )
                ab_bench_line = f"- Reference standards: {bench_standards_line}" if bench_standards_line else ""
                _current_stage_id = "stage_2_visual_ab"
                while True:
                    ab_res = await safe_run_agent(
                        "stage_2_visual_ab",
                        f"""Role: Real-Pixel Visual A/B Art Director

Mandatory: Open EVERY verified artifact image below with read_file and compare them strictly on REAL PIXELS (hierarchy, optical balance, current flagship studio craft, legibility, contrast, alignment) against the Goal and Look-Dev bar below (or optional brief.md if needed).

Mission & Project Dossier
- Goal: {goal_line}
- Look-Dev bar: {look_dev_brief}
{ab_bench_line}
{opt_brief_line}

Verified A/B Variants on Disk
{ab_variants_md}

Decision
Choose the strongest pixel direction (return only its variant ID, such as A or B, in winner_label when variants use anonymized IDs) and list up to 3 micro-details worth borrowing from the runner-up. Zero em-dashes or en-dashes.
""",
                        ab_schema,
                        role="Visual A/B Selector (Real Pixels)",
                        workspace="inherit",
                        model=devil_model,
                        retries=0,
                        detail_fr="Comparing 2 rendered PNG variants to select the stronger direction",
                    )
                    if isinstance(ab_res, dict) and ab_res.get("quota_exhausted"):
                        await handle_quota_pause_or_wait(
                            ab_res.get("quota_error") or _extract_quota_error_from_outcomes([ab_res], "stage_2_visual_ab"),
                            paused_stage="stage_2_visual_ab",
                        )
                        continue
                    break
                if ab_res["ok"]:
                    ab_visual_decision = arena_core.sanitize_payload_dashes(ab_res["value"])
                    if _use_blind_ab and _ab_id_to_lbl:
                        _raw_bid = str(ab_visual_decision.get("winner_label") or "").strip().upper()
                        _norm_bid = re.sub(
                            r"^(?:VARIANT|OPTION|CANDIDATE|TRACK|DIRECTION|DESIGN|CHOICE|ID)[\s:._#-]+",
                            "",
                            _raw_bid,
                        ).strip()
                        _norm_bid = _norm_bid.strip("[]()#.:;\"' ")
                        _chosen_bid = _norm_bid
                        _mapped_lbl = _ab_id_to_lbl.get(_chosen_bid)
                        if not _mapped_lbl and _norm_bid:
                            _lead_tok = re.match(r"^([A-Z]{1,3})(?:$|[\s:.,;)-])", _norm_bid)
                            if _lead_tok and _lead_tok.group(1) in _ab_id_to_lbl:
                                _chosen_bid = _lead_tok.group(1)
                                _mapped_lbl = _ab_id_to_lbl[_chosen_bid]
                        if not _mapped_lbl:
                            _win_art = str(ab_visual_decision.get("winner_artifact_path") or "").strip()
                            if _win_art:
                                _win_real = os.path.normcase(os.path.realpath(arena_core._resolve_workspace_file(_win_art, cwd) or _win_art))
                                for _v_idx, _v_item in enumerate(ab_check["verified"]):
                                    _cand_real = os.path.normcase(os.path.realpath(_v_item.get("artifact_path") or ""))
                                    if _cand_real and _cand_real == _win_real:
                                        _mapped_lbl = _ab_raw_labels[_v_idx]
                                        _chosen_bid = _ab_lbl_to_id.get(_mapped_lbl, _chosen_bid)
                                        break
                        if not _mapped_lbl:
                            _mapped_lbl = _harness_guards_mod.neutral_fallback_label(_ab_raw_labels)
                        ab_visual_decision["blind_winner_id"] = _chosen_bid
                        ab_visual_decision["winner_label"] = _mapped_lbl
                        ab_visual_decision["blind_ids_used"] = True
                    emit_live(
                        "ab_decision",
                        {
                            **ab_visual_decision,
                            "variants": ab_check["verified"],
                        },
                    )
                    log(
                        f"Real-pixel Visual A/B decision: winner={ab_visual_decision.get('winner_label')} "
                        f"({len(ab_check['verified'])} variants inspected)."
                    )

        state["phase_completed"] = "stage_2"
        state["champion_v1"] = best_champion
        state["ab_visual_decision"] = ab_visual_decision
        state["competitors_succeeded"] = total_succeeded
        state["waves_run"] = waves_run
        state["pipelined_group_synthesis_used"] = any_pipelined_used
        _persist_resume_checkpoint(status="running")
        log(
            f"Champion v1 ready directly from focused specialist '{best_champion['merged_from'][0]}' (skipped Group Synthesis & Lead Integrator merge)."
            if is_focused_single
            else f"Champion v1 merged from {len(all_candidates)} tracks ({total_succeeded} succeeded, {total_failed} isolated errors)."
        )

    maybe_emit_final_render_ready(best_champion, "stage_2_compete" if is_focused_single else "stage_2_synth", 0)

    # -----------------------------------------------------------------------
    # STAGE 3: 0-TOKEN PREFLIGHT + HYBRID JURY + VISION-FIRST IMPROVER + GIT SAFETY
    # -----------------------------------------------------------------------
    phase(f"3. Local Probes, Jury ({judges_count} judge(s)) & Vision-First Improver (max {max_rounds} round(s))")

    judge_schema = {
        "type": "object",
        "properties": {
            "judge": {"type": "string"},
            "score": {"type": "integer"},
            "score_engineering": {"type": "integer"},
            "score_design": {"type": "integer"},
            "score_polish": {"type": "integer"},
            "concrete_proof_verified": {"type": "boolean"},
            "world_benchmark_passed": {"type": "boolean"},
            "anti_patterns_triggered": {"type": "array", "items": {"type": "string"}},
            "minor_polish_issues": {"type": "array", "items": {"type": "string"}},
            "blocking_issues": {"type": "array", "items": {"type": "string"}},
            "strengths": {"type": "array", "items": {"type": "string"}},
            "surgical_fix_instructions": {"type": "string"},
            "durable_lessons": {"type": "array", "items": {"type": "string"}},
            "verdict_summary": {"type": "string"},
            "verdict": {"type": "string"},
        },
        "required": [
            "judge",
            "score",
            "score_engineering",
            "score_design",
            "score_polish",
            "concrete_proof_verified",
            "world_benchmark_passed",
            "anti_patterns_triggered",
            "minor_polish_issues",
            "blocking_issues",
            "strengths",
            "surgical_fix_instructions",
            "durable_lessons",
            "verdict_summary",
            "verdict",
        ],
    }

    tech_judge_system_prompt = f"""Role: Engineering & Proof Judge (FoxSwarm)

Focused read-only technical audit across all rounds: take the time to open every risky change. Rely on unforgeable 0-token local preflight probes, git diff, and targeted file reads. NEVER re-run heavy multi-minute full network scans, full builds, or full video renders.

Mandate
- Goal: {goal_line}
- Active studios: {active_studios_line} | Selected skills: {selected_skills_line}
{opt_brief_line}
- {speed_rule_judge}
- Audit technical correctness, every must-have, selected skills compliance, security boundaries, and real proofs.
- Set concrete_proof_verified: true when probes/tests prove real execution; set world_benchmark_passed: true unless engineering quality, architecture, or correctness falls below studio bar (never fail it for visual aesthetics owned by the Benchmark Judge).
- Return 3 genuine 0-100 sub-scores (score_engineering, score_design, score_polish) alongside overall score.
- Write verdict_summary (1 crisp everyday English sentence, <= 22 words), strengths (2-3 short scannable bullets, <= 16 words each), minor_polish_issues, and blocking_issues in plain English. Return [] when none exist. Zero em-dashes or en-dashes.
{inline_req_block}{worker_workspace_block}{compact_contracts_block}
Constraints & Isolation
- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly.
- DON'T penalize invisible internal code comments, private naming preferences, or formatting nitpicks when user-facing output, tests, and code quality are clean. INSTEAD score strictly on correctness, verified proofs, security boundaries, and user-visible craft, returning minor_polish_issues: [] when nothing improves user experience. BECAUSE nitpick deductions unfairly fail clean builds and waste Improver rounds.
- DON'T put minor optional polish tweaks in blocking_issues or anti_patterns_triggered. INSTEAD place real critical defects there and reserve minor_polish_issues (-1 pt each, max -3, never triggers a hard cap) for real user-visible micro-polish only. BECAUSE severity discipline keeps scoring fair and calibrated.
"""
    if judges_count >= 2:
        _tagged_tech_sys = arena_core.attach_arena_tag(tech_judge_system_prompt, run_id, "stage_3_tech_judge")
        for _tj_try in range(2):
            try:
                tech_judge_handle = agent(
                    _tagged_tech_sys,
                    schema=judge_schema,
                    role="Engineering & Proof Judge",
                    type_name="self",
                    workspace="inherit",
                    model=model_tier,
                )
                break
            except Exception as exc:
                if _is_quota_exc(exc) or (
                    arena_core.is_quota_or_rate_limit_error(str(exc))
                    and not arena_core.is_transient_transport_error(exc)
                ):
                    _tj_q_err, _, _ = _build_quota_error_from_exc(
                        exc, "stage_3_judge", "Engineering & Proof Judge", attempt=quota_wait_cycles_session
                    )
                    await handle_quota_pause_or_wait(_tj_q_err, paused_stage="stage_3_judge")
                    if _tj_try == 0:
                        continue
                    tech_judge_handle = None
                    break
                if arena_core.is_unsupported_agent_type_error(exc):
                    try:
                        tech_judge_handle = agent(
                            _tagged_tech_sys,
                            schema=judge_schema,
                            role="Engineering & Proof Judge",
                            workspace="inherit",
                            model=model_tier,
                        )
                    except Exception as exc2:
                        if _is_quota_exc(exc2) or (
                            arena_core.is_quota_or_rate_limit_error(str(exc2))
                            and not arena_core.is_transient_transport_error(exc2)
                        ):
                            _tj_q_err2, _, _ = _build_quota_error_from_exc(
                                exc2, "stage_3_judge", "Engineering & Proof Judge", attempt=quota_wait_cycles_session
                            )
                            await handle_quota_pause_or_wait(_tj_q_err2, paused_stage="stage_3_judge")
                            if _tj_try == 0:
                                continue
                        log(
                            "[ANTI-CRASH] Stateful Engineering & Proof Judge handle unavailable "
                            f"({arena_core.strip_long_dashes(str(exc2))[:120]}); falling back to stateless per-round judge."
                        )
                        tech_judge_handle = None
                else:
                    log(
                        "[ANTI-CRASH] Stateful Engineering & Proof Judge handle unavailable "
                        f"({arena_core.strip_long_dashes(str(exc))[:120]}); falling back to stateless per-round judge."
                    )
                    tech_judge_handle = None
                break
        tech_judge_state["handle"] = tech_judge_handle

    start_round = 1
    current_candidate = best_champion
    best_rank_tuple = (-1, -999, -1.0, 0)
    best_min_score = 0
    best_avg_score = 0.0
    best_verdicts = []
    best_ranking = {}
    best_preflight = {}
    best_preflight_md = ""
    experiment_log = []
    stagnation_count = 0
    last_preflight = {}
    preflight_probe_cache = {}
    pre_jury_fix_used = bool(state.get("pre_jury_fix_used", False))
    prev_round_visual_snapshots = dict(state.get("prev_round_visual_snapshots") or {})
    prev_visual_round_idx = state.get("prev_visual_round_idx")

    if state.get("stage_3_completed_rounds"):
        start_round = int(state["stage_3_completed_rounds"]) + 1
        best_champion = state.get("best_champion", best_champion)
        current_candidate = state.get("next_candidate", best_champion)
        best_rank_tuple = tuple(state.get("best_rank_tuple", best_rank_tuple))
        best_min_score = int(state.get("best_min_score", 0))
        best_avg_score = float(state.get("best_avg_score", 0.0))
        best_verdicts = state.get("best_verdicts", [])
        best_ranking = state.get("best_ranking") or arena_core.compute_round_ranking(best_verdicts)
        best_preflight = state.get("best_preflight") or {}
        best_preflight_md = state.get("best_preflight_md") or (
            arena_core.format_preflight_markdown(best_preflight) if best_preflight else ""
        )
        experiment_log = state.get("experiment_log", [])
        stagnation_count = int(state.get("stagnation_count", 0))
        best_nongit_backup = state.get("best_nongit_backup", best_nongit_backup)
        best_nongit_inventory = state.get("best_nongit_inventory", best_nongit_inventory)
        has_verified_keep = True
        log(f"Stage 3 resumed from Round {start_round} (best score={best_min_score}/100).")

    effective_max_rounds = max_rounds
    express_r3_used = False
    jury_note_extra_rounds = 0
    pending_jury_fix_round = False
    round1_all_judges_failed = False
    round1_judge_failure_reason = ""
    round_idx = start_round
    bench_standards_bullet = f"- Reference standards: {bench_standards_line}" if bench_standards_line else ""
    while round_idx <= effective_max_rounds:
        _current_round_num = round_idx
        _current_stage_id = f"stage_3_r{round_idx}_judge"
        base_pct = 72 if round_idx == 1 else (86 if round_idx == 2 else 94)
        emit_live(
            "phase_started",
            {
                "stage_id": f"stage_3_r{round_idx}_judge",
                "stage_label": f"Local Probes & Jury (Round {round_idx}/{effective_max_rounds})",
                "progress_pct": base_pct,
                "detail_fr": f"Running 0-token disk probes and independent Jury review (Round {round_idx})",
            },
        )
        preflight = await asyncio.to_thread(
            arena_core.run_local_preflight_probes,
            cwd,
            files_touched=current_candidate.get("files_touched") or [],
            rendered_artifacts=current_candidate.get("rendered_artifacts") or [],
            active_studios=active_studios,
            apply_to_workspace=apply_to_workspace,
            git_root=git_root,
            temp_git_index=temp_git_index,
            base_tree_sha=pre_run_git_tree,
            raw_task=raw_task,
            backup_entries=pre_run_nongit_backup,
            run_id=run_id,
            round_idx=round_idx,
            runs_dir=runs_dir,
            require_visual_proof=require_visual_proof,
            probe_cache=preflight_probe_cache,
        )
        if round_idx == 1 and not pre_jury_fix_used and apply_to_workspace:
            _archive_launch_proof(current_candidate)
            mech_gate = arena_core.classify_mechanical_preflight_blockers(preflight)
            if isinstance(mech_gate, dict) and mech_gate.get("has_mechanical_blockers"):
                pre_jury_fix_used = True
                state["pre_jury_fix_used"] = True
                mech_blockers = list(mech_gate.get("blockers") or [])
                mech_fix_brief = arena_core.strip_long_dashes(str(mech_gate.get("fix_brief") or "").strip())
                log(
                    f"[PRE-JURY-FIX] {len(mech_blockers)} mechanical preflight blocker(s) detected before Round 1 Jury; "
                    "running 1-shot fast mechanical fix pass."
                )
                emit_live(
                    "phase_started",
                    {
                        "stage_id": "stage_3_pre_jury_fix",
                        "stage_label": "Pre-Jury Mechanical Fix Pass",
                        "progress_pct": 70,
                        "detail_fr": f"Auto-fixing {len(mech_blockers)} deterministic mechanical blocker(s) before Round 1 Jury",
                    },
                )
                _pre_scope_lines = ""
                if is_focused_single and angles:
                    _pf_own = arena_core._strip_raw_md_symbols(angles[0].get("owned_scope") or angles[0].get("name") or "")
                    _pf_dnt = arena_core._strip_raw_md_symbols(angles[0].get("do_not_touch") or "")
                    if _pf_own:
                        _pre_scope_lines += f"\n- Owned scope (strict): {_pf_own}"
                    if _pf_dnt:
                        _pre_scope_lines += f"\n- Do not touch: {_pf_dnt}"
                _pre_fix_bullets = arena_core.format_markdown_bullets(mech_blockers, max_item_chars=220)
                _pre_fix_prompt = f"""Role: Pre-Jury Mechanical Auto-Fixer (1-Shot Gate)

Resolve ONLY the deterministic mechanical preflight blockers listed below BEFORE Round 1 Jury runs. Do NOT redesign features, do NOT alter visual layout, and do NOT touch unrelated files.

Mechanical Blockers Detected on Disk
{_pre_fix_bullets}

{mech_fix_brief}

Mission Context
- Goal: {goal_line}
{opt_brief_line}{_pre_scope_lines}
{worker_workspace_block}
Constraints
- Fix EVERY listed mechanical blocker (syntax/JSON/JS/TS error, em/en dash, personal user path leak, or secret leak) surgically.
- Run 1 fast silent syntax/verification check on the modified files, keep existing files_touched and rendered_artifacts intact, and call finish immediately.
- Zero em-dashes or en-dashes. Zero personal user paths.
"""
                _current_stage_id = "stage_3_pre_jury_fix"
                while True:
                    pre_fix_res = await safe_run_agent(
                        "stage_3_pre_jury_fix",
                        _pre_fix_prompt,
                        champion_schema,
                        role="Pre-Jury Mechanical Fix",
                        workspace="inherit",
                        model=model_tier,
                        retries=0,
                        detail_fr="Fixing deterministic mechanical preflight blockers before Round 1 Jury",
                    )
                    if isinstance(pre_fix_res, dict) and pre_fix_res.get("quota_exhausted"):
                        await handle_quota_pause_or_wait(
                            pre_fix_res.get("quota_error") or _extract_quota_error_from_outcomes([pre_fix_res], "stage_3_pre_jury_fix"),
                            paused_stage="stage_3_pre_jury_fix",
                        )
                        continue
                    break
                _current_stage_id = f"stage_3_r{round_idx}_judge"
                if pre_fix_res["ok"] and isinstance(pre_fix_res.get("value"), dict):
                    _prev_cand = current_candidate if isinstance(current_candidate, dict) else {}
                    _fixed_cand = arena_core.sanitize_payload_dashes(pre_fix_res["value"])
                    _fixed_cand["files_touched"] = arena_core._dedupe_str_list(
                        list(_prev_cand.get("files_touched") or []) + list(_fixed_cand.get("files_touched") or [])
                    )
                    _fixed_cand["self_checks_run"] = arena_core._dedupe_str_list(
                        list(_prev_cand.get("self_checks_run") or []) + list(_fixed_cand.get("self_checks_run") or [])
                    )
                    if _prev_cand.get("rendered_artifacts"):
                        _fixed_cand["rendered_artifacts"] = arena_core._dedupe_str_list(
                            list(_fixed_cand.get("rendered_artifacts") or []) + list(_prev_cand["rendered_artifacts"])
                        )
                    if not (_fixed_cand.get("merged_from") or []) and _prev_cand.get("merged_from"):
                        _fixed_cand["merged_from"] = list(_prev_cand["merged_from"])
                    if not (_fixed_cand.get("ab_variants") or []) and _prev_cand.get("ab_variants"):
                        _fixed_cand["ab_variants"] = list(_prev_cand["ab_variants"])
                    current_candidate = _fixed_cand
                    preflight = await asyncio.to_thread(
                        arena_core.run_local_preflight_probes,
                        cwd,
                        files_touched=current_candidate.get("files_touched") or [],
                        rendered_artifacts=current_candidate.get("rendered_artifacts") or [],
                        active_studios=active_studios,
                        apply_to_workspace=apply_to_workspace,
                        git_root=git_root,
                        temp_git_index=temp_git_index,
                        base_tree_sha=pre_run_git_tree,
                        raw_task=raw_task,
                        backup_entries=pre_run_nongit_backup,
                        run_id=run_id,
                        round_idx=round_idx,
                        runs_dir=runs_dir,
                        require_visual_proof=require_visual_proof,
                        probe_cache=preflight_probe_cache,
                    )
                    log("[PRE-JURY-FIX] Re-probed disk after 1-shot mechanical fix pass.")
                emit_live(
                    "phase_started",
                    {
                        "stage_id": f"stage_3_r{round_idx}_judge",
                        "stage_label": f"Local Probes & Jury (Round {round_idx}/{effective_max_rounds})",
                        "progress_pct": base_pct,
                        "detail_fr": f"Running independent Jury review after pre-jury mechanical fix (Round {round_idx})",
                    },
                )
        last_preflight = preflight
        emit_live("preflight_done", {"round": round_idx, **preflight})

        vis_verified = preflight["visual_artifacts"]["verified"]
        # Strictly backstage Round N-1 vs Round N visual comparison sheets ONLY for Stage 3 Round 2+ Jury judges.
        # NEVER added to rendered_artifacts, final_render_ready, or UI state.
        backstage_visual_diff_block = ""
        if round_idx >= 2 and prev_round_visual_snapshots and prev_visual_round_idx is not None and vis_verified:
            try:
                _diff_sheets = await asyncio.to_thread(
                    arena_core.build_backstage_before_after_sheets,
                    run_dir,
                    int(prev_visual_round_idx),
                    int(round_idx),
                    prev_round_visual_snapshots,
                    vis_verified,
                )
                if _diff_sheets:
                    _raw_diff_block = arena_core.format_backstage_diff_block(_diff_sheets)
                    if _raw_diff_block and _raw_diff_block.strip():
                        backstage_visual_diff_block = "\n" + arena_core.strip_long_dashes(_raw_diff_block.strip()) + "\n"
            except (OSError, ValueError, TypeError, RuntimeError) as exc:
                backstage_visual_diff_block = ""
                log(f"[VISUAL-DIFF] Round {round_idx} backstage diff sheet build failed: {type(exc).__name__}: {exc}")
        vis_inspect_rule = (
            "Mandatory visual inspection: Open and inspect EVERY verified file below via read_file before setting world_benchmark_passed: true:\n"
            + arena_core.format_markdown_bullets(vis_verified)
            if vis_verified
            else (
                "Warning: ZERO verified visual artifact files exist on disk yet for this visual studio (automatic 80/100 visual proof cap applies unless fixed)."
                if require_visual_proof
                else "No rendered visual artifact required for this non-visual deliverable."
            )
        )

        launch_check = _check_launch(current_candidate)
        launch_line = ""
        if launch_check["required"]:
            launch_line = f"- {_toolkit_mod.format_launch_line(launch_check)}\n"
            log(f"[LAUNCH] {_toolkit_mod.format_launch_line(launch_check)}")
        preflight_md = arena_core.format_preflight_markdown(preflight)
        champ_file_path = arena_core.write_champion_deliverable_file(
            run_id,
            current_candidate,
            label=f"champion_r{round_idx}",
            runs_dir=runs_dir,
        )
        candidate_md = arena_core.format_champion_markdown(
            current_candidate,
            max_deliverable_chars=600 if champ_file_path else 1600,
            deliverable_file_path=champ_file_path,
        )

        maybe_emit_final_render_ready(current_candidate, f"stage_3_r{round_idx}_judge", round_idx)
        round_jury_notes = arena_core.load_jury_notes(run_dir)
        queued_before_judge = [n for n in round_jury_notes if n.get("status") == "queued"]
        if queued_before_judge:
            queued_ids = [n["id"] for n in queued_before_judge]
            arena_core.mark_jury_notes_status(run_dir, queued_ids, "seen_by_jury")
            round_jury_notes = arena_core.load_jury_notes(run_dir)
            emit_live(
                "jury_notes_seen",
                {
                    "round": round_idx,
                    "stage_id": f"stage_3_r{round_idx}_judge",
                    "note_ids": queued_ids,
                    "count": len(queued_ids),
                },
            )
            log(f"[JURY-NOTES] Marked {len(queued_ids)} queued Jury note(s) as seen_by_jury before Round {round_idx} Judge.")
        active_judge_notes = [n for n in round_jury_notes if n.get("status") != "resolved"]
        judge_jury_notes_block = arena_core.format_jury_notes_block(active_judge_notes)
        judge_followup_block = await poll_live_followups(f"stage_3_r{round_idx}_judge")
        pre_judge_followup_count = len(live_followups)

        ab_judge_md = (
            f"\nReal-Pixel Visual A/B Decision\n- Winner: {ab_visual_decision.get('winner_label', '?')} ({ab_visual_decision.get('winner_artifact_path', '')})\n- Rationale: {arena_core.truncate_clean_boundary(ab_visual_decision.get('visual_rationale_fr', ''), 200)}\n"
            if isinstance(ab_visual_decision, dict) and ab_visual_decision
            else ""
        )
        if judges_count == 1:
            combined_prompt = f"""Role: Full Jury Judge (Round {round_idx}/{effective_max_rounds})

Focused read-only audit of proofs and world benchmark: take the time to open every rendered proof and risky change. Rely on 0-token local preflight probes and targeted file/image reads. NEVER re-run heavy multi-minute scans, full builds, or full video renders.

Audit Mandate
- Goal: {goal_line}
- Active studios: {active_studios_line} | Selected skills: {selected_skills_line}
- Look-Dev bar: {look_dev_brief}
{opt_brief_line}
- {speed_rule_judge}
{bench_standards_bullet}
- Visual & probe rule: {vis_inspect_rule}
- Strict concrete proof required: {requires_concrete_proof} (unverified -> auto-capped 80/100); strict world benchmark: {strict_world_benchmark}.
- Animation & opportunistic probes: Never approve if animation_quality.low_fps_hits is non-empty; check active web/media probes below (ignore skipped ones).
{launch_line}{judge_kit_block}{inline_req_block}{judge_followup_block}{judge_jury_notes_block}{ab_judge_md}{backstage_visual_diff_block}{worker_workspace_block}{compact_contracts_block}
{preflight_md}
{candidate_md}

Scoring Rules & Constraints
- Return 3 genuine 0-100 sub-scores (score_engineering, score_design, score_polish) alongside overall score.
- Write verdict_summary (1 crisp everyday English sentence, <= 22 words), strengths (2-3 crisp bullets, <= 16 words each), minor_polish_issues, and blocking_issues in plain English ([] if none). Give exact edits in surgical_fix_instructions ONLY if score < {target_score} or blockers exist, and 1 concise reusable lesson in durable_lessons.
- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly.
- DON'T penalize invisible internal code comments, private naming style, or formatting nitpicks when user-facing output, tests, and code quality are clean. INSTEAD score strictly on correctness, verified proofs, security boundaries, and real visual/UX craft, returning minor_polish_issues: [] when nothing improves user experience. BECAUSE nitpick deductions unfairly fail clean builds.
- DON'T misuse blocking_issues or anti_patterns_triggered for minor polish. INSTEAD reserve them for real critical/in-scope defects and put genuine user-visible polish tweaks in minor_polish_issues (-1 pt each, max -3, never triggers a hard cap). BECAUSE fair calibration avoids wasted revision loops. Zero em-dashes or en-dashes.
"""
            while True:
                j_single = await safe_run_agent(
                    f"stage_3_r{round_idx}_judge",
                    combined_prompt,
                    judge_schema,
                    role=f"R{round_idx} · Full Jury Judge",
                    workspace="inherit",
                    model=devil_model,
                    retries=0,
                    detail_fr="Auditing engineering proofs, design craft, and world benchmark",
                )
                if isinstance(j_single, dict) and j_single.get("quota_exhausted"):
                    await handle_quota_pause_or_wait(
                        j_single.get("quota_error") or _extract_quota_error_from_outcomes([j_single], f"stage_3_r{round_idx}_judge"),
                        paused_stage=f"stage_3_r{round_idx}_judge",
                    )
                    continue
                j_outcomes = [j_single]
                break
        else:
            delta_note = (
                "First evaluation round: verify every requirement, skill rule, and test proof thoroughly."
                if round_idx == 1
                else f"Delta verification round: focus on the git diff, whether all Round {round_idx - 1} blockers are truly resolved, and zero regressions."
            )
            tech_turn_prompt = f"""Role: Engineering & Proof Audit (Round {round_idx}/{effective_max_rounds})

{delta_note}
{opt_brief_line}
{launch_line}{judge_followup_block}{judge_jury_notes_block}{backstage_visual_diff_block}
{preflight_md}
{candidate_md}

Scoring Rules
- Strict concrete proof required: {requires_concrete_proof} (unverified -> auto-capped 80/100).
- Give concise exact edits in surgical_fix_instructions ONLY if score < {target_score} or blockers exist, and 1 concise reusable lesson in durable_lessons (plain English, zero long dashes).
"""

            bench_prompt = f"""Role: World Benchmark Judge (Round {round_idx}/{effective_max_rounds})

Fresh-eyes read-only audit: take the time to open every rendered proof at full size. {speed_rule_judge}

Audit Mandate
- Goal: {goal_line}
- Look-Dev bar: {look_dev_brief}
{bench_standards_bullet}
{opt_brief_line}
- Visual & probe rule: {vis_inspect_rule}
- Strict world benchmark required: {strict_world_benchmark}; set concrete_proof_verified: true when local preflight probes, self-checks, and required visual artifacts are clean on disk.
- Animation & opportunistic probes: Any choppy low-frame slideshow (< 20 frames or < 15 fps) on an animation/mascot/video request is a hard blocker; check active web/media probes below (ignore skipped ones).
{launch_line}{judge_kit_block}{inline_req_block}{judge_followup_block}{judge_jury_notes_block}{ab_judge_md}{backstage_visual_diff_block}{worker_workspace_block}{compact_contracts_block}
{preflight_md}
{candidate_md}

Scoring Rules & Constraints
- Return 3 genuine 0-100 sub-scores (score_engineering, score_design, score_polish) alongside overall score.
- Write verdict_summary (1 crisp everyday English sentence, <= 22 words), strengths (2-3 crisp bullets, <= 16 words each), minor_polish_issues, and blocking_issues in plain English ([] if none). Zero em-dashes or en-dashes.
- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly.
- DON'T penalize invisible internal code comments or formatting nitpicks when user-facing output, tests, and code quality are clean. INSTEAD evaluate real rendered pixels, usability, and in-scope craft, returning minor_polish_issues: [] when clean. BECAUSE internal style nitpicks degrade signal and trigger unnecessary retries.
- DON'T set world_benchmark_passed: false or anti_patterns_triggered for minor polish or out-of-scope viewports. INSTEAD reserve them for real critical defects and place optional user-visible polish tweaks in minor_polish_issues (-1 pt each, max -3, never triggers a hard cap). BECAUSE fair scoring separates polish from blockers.
"""

            judge_wave_quota_state = arena_core.create_wave_quota_state()

            async def run_dual_judge(slot):
                if slot == "tech":
                    active_handle = tech_judge_state.get("handle")
                    if active_handle is not None:
                        res_t = await safe_call_stateful_agent(
                            active_handle,
                            f"stage_3_r{round_idx}_judge",
                            tech_turn_prompt,
                            judge_schema,
                            role=f"R{round_idx} · Engineering & Proof Judge",
                            model_label=model_tier,
                            detail_fr=f"Auditing proofs and engineering quality (round {round_idx})",
                            fallback_tag_key="stage_3_tech_judge",
                            known_conv_id=tech_judge_state["conv_id"],
                            wave_quota_state=judge_wave_quota_state,
                        )
                        if res_t.get("conversation_id"):
                            tech_judge_state["conv_id"] = res_t["conversation_id"]
                        if res_t.get("ok"):
                            return res_t
                        tech_judge_state["handle"] = None
                        tech_judge_state["conv_id"] = None
                        if res_t.get("quota_exhausted"):
                            return res_t
                        if res_t.get("stalled") and recover_on_stall:
                            log(
                                f"[ANTI-HANG] Stateful Engineering Judge stalled in Round {round_idx}; "
                                "retrying once with a fresh stateless Engineering & Proof Judge."
                            )
                            return await safe_run_agent(
                                f"stage_3_r{round_idx}_judge",
                                f"{tech_judge_system_prompt}\n\n{tech_turn_prompt}",
                                judge_schema,
                                role=f"R{round_idx} · Engineering & Proof Judge",
                                workspace="inherit",
                                model=model_tier,
                                retries=0,
                                detail_fr=f"Fresh stateless engineering recovery audit (round {round_idx})",
                                wave_quota_state=judge_wave_quota_state,
                            )
                        return res_t
                    return await safe_run_agent(
                        f"stage_3_r{round_idx}_judge",
                        f"{tech_judge_system_prompt}\n\n{tech_turn_prompt}",
                        judge_schema,
                        role=f"R{round_idx} · Engineering & Proof Judge",
                        workspace="inherit",
                        model=model_tier,
                        retries=0,
                        detail_fr=f"Auditing proofs and engineering quality (round {round_idx})",
                        wave_quota_state=judge_wave_quota_state,
                    )
                extra_num = int(slot.split("_", 1)[1]) if slot != "bench" else 2
                j_title = "World Benchmark Judge" if slot == "bench" else {3: "Adversarial Edge-Case & Security Judge", 4: "Spec Traceability & UX Flow Judge"}.get(extra_num, f"Independent Specialist Judge #{extra_num}")
                extra_focus = {
                    3: "\nSpecialist Focus: Probe adversarial edge cases, trust/security boundaries, race conditions, and unhandled error paths.",
                    4: "\nSpecialist Focus: Verify end-to-end spec-to-code traceability, user flows, and state transitions against every requirement.",
                }.get(extra_num, "")
                slot_prompt = bench_prompt if slot == "bench" else (bench_prompt.replace("Role: World Benchmark Judge", f"Role: {j_title}", 1) + extra_focus)
                return await safe_run_agent(
                    f"stage_3_r{round_idx}_judge",
                    slot_prompt,
                    judge_schema,
                    role=f"R{round_idx} · {j_title}",
                    workspace="inherit",
                    model=devil_model,
                    retries=0,
                    detail_fr=(
                        f"Comparing pixels against Apple/Linear/Pixar benchmark (round {round_idx})"
                        if slot == "bench"
                        else f"Running {j_title.lower()} audit (round {round_idx})"
                    ),
                    wave_quota_state=judge_wave_quota_state,
                )

            all_judge_slots = ["tech", "bench"] + [f"extra_{k}" for k in range(3, judges_count + 1)]
            pending_judge_slots = list(all_judge_slots)
            settled_judge_map = {}
            while pending_judge_slots:
                judge_wave_quota_state = arena_core.create_wave_quota_state()
                batch_j_out = await parallel(pending_judge_slots, run_dual_judge)
                retry_judge_slots = []
                quota_j_outs = []
                for slot_k, out_j in zip(pending_judge_slots, batch_j_out):
                    if isinstance(out_j, dict) and out_j.get("quota_exhausted"):
                        retry_judge_slots.append(slot_k)
                        quota_j_outs.append(out_j)
                    else:
                        settled_judge_map[slot_k] = out_j
                if retry_judge_slots:
                    j_q_err = _extract_quota_error_from_outcomes(quota_j_outs, f"stage_3_r{round_idx}_judge")
                    await handle_quota_pause_or_wait(j_q_err, paused_stage=f"stage_3_r{round_idx}_judge")
                    pending_judge_slots = retry_judge_slots
                    continue
                break
            j_outcomes = [settled_judge_map[s] for s in all_judge_slots]

        raw_verdicts = []
        for o in j_outcomes:
            if o["ok"]:
                v_copy = dict(o["value"])
                v_copy["judge"] = o["label"]
                raw_verdicts.append(v_copy)
        if not raw_verdicts:
            if round_idx == 1 and not best_verdicts:
                round1_all_judges_failed = True
                _j_errs = [
                    str(o.get("error") or "judge unavailable").strip()
                    for o in j_outcomes
                    if isinstance(o, dict) and not o.get("ok")
                ]
                round1_judge_failure_reason = arena_core.strip_long_dashes(
                    "; ".join(_j_errs[:3]) or "All Round 1 Jury judges failed"
                )
                log(
                    "Round 1: all Jury judges failed; marking run failed while preserving valid workspace edits without rollback."
                )
                break
            if round_idx > 1 and apply_to_workspace and workspace_dirty_unverified:
                preflight_probe_cache.clear()
                if git_enabled and best_git_tree:
                    await asyncio.to_thread(arena_core.restore_git_tree, git_root, temp_git_index, best_git_tree, best_git_files)
                    workspace_dirty_unverified = False
                elif best_nongit_backup or best_nongit_inventory is not None:
                    arena_core.restore_workspace_files(
                        best_nongit_backup,
                        work_dir=cwd,
                        baseline_files=best_nongit_inventory,
                        scopes=nongit_inventory_scopes,
                        candidate_files=current_candidate.get("files_touched") or [],
                        exclude_dirs=[runs_dir],
                    )
                    workspace_dirty_unverified = False
                maybe_emit_final_render_ready(best_champion, f"stage_3_r{round_idx}_rollback", round_idx)
            log(f"Round {round_idx}: judges unavailable, keeping current best champion.")
            break

        verdicts = arena_core.enforce_dual_caps(
            raw_verdicts,
            strict_proof=requires_concrete_proof,
            strict_benchmark=strict_world_benchmark,
            deliverable_text=_deliverable_text(current_candidate),
            disk_dash_hits=preflight["disk_long_dashes"],
            require_visual_proof=bool(require_visual_proof),
            verified_visual_artifacts=preflight["visual_artifacts"]["verified"],
            static_errors=preflight["static_checks"],
            animation_quality=preflight.get("animation_quality"),
            web_probe=preflight.get("web_probe"),
            media_probe=preflight.get("media_probe"),
            contract_drift=preflight.get("contract_drift"),
            launch_proof=launch_check,
            raw_task=raw_task,
            active_studios=(None if _explicit_require_launch_proof else active_studios),
            work_dir=cwd,
        )
        ranking = arena_core.compute_round_ranking(verdicts)
        telemetry.record_round_caps(ranking)

        git_action = "none"
        benchmark_gate_ok = ranking["all_benchmarks_passed"] if strict_world_benchmark else True
        round_meets_target = bool(
            ranking["min_score"] >= target_score
            and ranking["blocking_total"] == 0
            and benchmark_gate_ok
        )
        keep_candidate = bool(
            round_idx == 1
            or ranking["rank_tuple"] > best_rank_tuple
            or (pending_jury_fix_round and (round_meets_target or ranking["rank_tuple"] >= best_rank_tuple))
        )
        pending_jury_fix_round = False
        if keep_candidate:
            decision = "KEEP"
            best_rank_tuple = ranking["rank_tuple"]
            best_min_score = ranking["min_score"]
            best_avg_score = ranking["avg_score"]
            best_champion = current_candidate
            best_launch_check = launch_check
            best_verdicts = verdicts
            best_ranking = ranking
            best_preflight = preflight
            best_preflight_md = preflight_md
            has_verified_keep = True
            workspace_dirty_unverified = False
            stagnation_count = 0
            if vis_verified:
                try:
                    _snaps = await asyncio.to_thread(
                        arena_core.snapshot_round_visuals,
                        run_dir,
                        int(round_idx),
                        vis_verified,
                    )
                    if isinstance(_snaps, dict) and _snaps:
                        prev_round_visual_snapshots = _snaps
                        prev_visual_round_idx = int(round_idx)
                except (OSError, ValueError, TypeError, RuntimeError) as exc:
                    log(f"[VISUAL-DIFF] Round {round_idx} visual snapshot failed: {type(exc).__name__}: {exc}")
            if git_enabled:
                snap_tree, snap_files = await asyncio.to_thread(arena_core.snapshot_git_tree, git_root, temp_git_index)
                if snap_tree:
                    best_git_tree, best_git_files = snap_tree, snap_files
                    git_action = f"checkpoint:{snap_tree[:8]}"
            elif apply_to_workspace and backup_safety:
                bak_dir = os.path.join(runs_dir, run_id, "backups", f"round_{round_idx}")
                bak_paths = arena_core._dedupe_str_list(
                    list(current_candidate.get("files_touched") or [])
                    + (list(disjoint_check.get("resolved_paths") or []) if direct_disjoint_write else [])
                    + (list(focused_resolved_paths) if is_focused_single else [])
                )
                round_omitted = []
                saved_bak = await asyncio.to_thread(
                    arena_core.snapshot_owned_scopes_backup,
                    cwd,
                    bak_paths,
                    bak_dir,
                    exclude_dirs=[runs_dir],
                    omitted_out=round_omitted,
                )
                best_nongit_inventory = await asyncio.to_thread(
                    arena_core.snapshot_workspace_inventory,
                    cwd,
                    scopes=nongit_inventory_scopes,
                    exclude_dirs=[runs_dir],
                )
                if round_omitted:
                    best_nongit_omitted = arena_core._dedupe_str_list(list(best_nongit_omitted) + round_omitted)
                if saved_bak:
                    best_nongit_backup = arena_core.merge_nongit_backup_entries(
                        best_nongit_backup or pre_run_nongit_backup,
                        saved_bak,
                    )
                    git_action = f"backup:{len(saved_bak)}files" + ("(partial)" if round_omitted else "")
                elif not best_nongit_backup and pre_run_nongit_backup:
                    best_nongit_backup = list(pre_run_nongit_backup)
        else:
            decision = "DISCARD"
            stagnation_count += 1
            preflight_probe_cache.clear()
            if git_enabled and best_git_tree:
                ok_r = await asyncio.to_thread(arena_core.restore_git_tree, git_root, temp_git_index, best_git_tree, best_git_files)
                git_action = f"rollback:{best_git_tree[:8]}({'ok' if ok_r else 'err'})"
                workspace_dirty_unverified = False
            elif best_nongit_backup or best_nongit_inventory is not None:
                ok_r = arena_core.restore_workspace_files(
                    best_nongit_backup,
                    work_dir=cwd,
                    baseline_files=best_nongit_inventory,
                    scopes=nongit_inventory_scopes,
                    candidate_files=current_candidate.get("files_touched") or [],
                    exclude_dirs=[runs_dir],
                    omitted_files=best_nongit_omitted or pre_run_nongit_omitted,
                )
                git_action = f"backup_restore({'ok' if ok_r else 'partial_err'})"
                workspace_dirty_unverified = not ok_r
            maybe_emit_final_render_ready(best_champion, f"stage_3_r{round_idx}_rollback", round_idx)

        round_entry = {
            "round": round_idx,
            "decision": decision,
            "git_action": git_action,
            "scores": {v["judge"]: v["score"] for v in verdicts if v.get("graded", True) is not False},
            "min_score": ranking["min_score"],
            "avg_score": ranking["avg_score"],
            "blocking_issues": ranking["blocking_total"],
            "visual_artifacts_verified": len(preflight["visual_artifacts"]["verified"]),
            "disk_long_dashes": preflight["disk_long_dashes"]["total_count"],
            "caps_applied": sorted({c for v in verdicts for c in (v.get("caps_applied") or [])}),
            "ungraded_count": int(ranking.get("ungraded_count", 0)),
            "probe_cache_stats": preflight.get("probe_cache_stats"),
        }
        experiment_log.append(round_entry)
        emit_live(
            "round_judged",
            {
                **round_entry,
                "verdicts": verdicts,
                "rendered_artifacts": preflight["visual_artifacts"]["verified"],
            },
        )
        log(
            f"Round {round_idx} [{decision}]: min={ranking['min_score']}/100, avg={ranking['avg_score']}/100, "
            f"blockers={ranking['blocking_total']} | visuals={len(preflight['visual_artifacts']['verified'])} | backup={git_action}"
        )

        # Crash-safe checkpoint after EVERY Stage 3 round
        state["phase_completed"] = f"stage_3_round_{round_idx}"
        state["stage_3_completed_rounds"] = round_idx
        state["best_champion"] = best_champion
        state["best_launch_check"] = best_launch_check
        state["best_rank_tuple"] = list(best_rank_tuple)
        state["best_min_score"] = best_min_score
        state["best_avg_score"] = best_avg_score
        state["best_verdicts"] = best_verdicts
        state["best_ranking"] = best_ranking
        state["best_preflight"] = best_preflight
        state["best_preflight_md"] = best_preflight_md
        state["experiment_log"] = experiment_log
        state["stagnation_count"] = stagnation_count
        state["best_nongit_backup"] = best_nongit_backup
        state["best_nongit_inventory"] = best_nongit_inventory
        state["best_git_tree"] = best_git_tree
        state["best_git_files"] = sorted(best_git_files) if best_git_files else []
        state["pre_jury_fix_used"] = pre_jury_fix_used
        state["prev_round_visual_snapshots"] = prev_round_visual_snapshots
        state["prev_visual_round_idx"] = prev_visual_round_idx
        _persist_resume_checkpoint(status="running")

        post_judge_notes = arena_core.load_jury_notes(run_dir)
        unseen_queued_notes = [n for n in post_judge_notes if n.get("status") == "queued"]
        await poll_live_followups(f"stage_3_r{round_idx}_post_judge")
        new_midround_followups = len(live_followups) > pre_judge_followup_count
        held_for_jury_notes = False

        if round_meets_target:
            if not unseen_queued_notes and not (new_midround_followups and jury_note_extra_rounds < 3):
                to_resolve_ids = [
                    n["id"]
                    for n in post_judge_notes
                    if n.get("status") in ("seen_by_jury", "applying")
                ]
                if to_resolve_ids and decision == "KEEP":
                    arena_core.mark_jury_notes_status(run_dir, to_resolve_ids, "resolved")
                    emit_live(
                        "jury_notes_resolved",
                        {
                            "round": round_idx,
                            "note_ids": to_resolve_ids,
                            "count": len(to_resolve_ids),
                        },
                    )
                    log(f"[JURY-NOTES] Verified and marked {len(to_resolve_ids)} Jury note(s) resolved on Round {round_idx}.")
                log(f"World-class target reached (>= {target_score}/100, 0 blockers) on Round {round_idx}!")
                break
            held_for_jury_notes = True
            unseen_ids = [n["id"] for n in unseen_queued_notes]
            if unseen_ids:
                emit_live(
                    "jury_notes_hold_approval",
                    {
                        "round": round_idx,
                        "note_ids": unseen_ids,
                        "count": len(unseen_ids),
                    },
                )
                log(
                    f"[JURY-NOTES] Holding approval after Round {round_idx}: "
                    f"{len(unseen_ids)} unseen queued note(s) arrived mid-round; running targeted fix pass."
                )
            else:
                log(
                    f"[STEERING] Holding approval after Round {round_idx}: "
                    "new live user follow-up arrived mid-round; running targeted fix pass."
                )

        wall_elapsed_s = time.monotonic() - run_t0
        if not held_for_jury_notes and max_wall_minutes is not None and max_wall_minutes > 0.0 and wall_elapsed_s >= max_wall_minutes * 60.0:
            log(f"Wall-time budget reached ({wall_elapsed_s / 60.0:.1f} min >= {max_wall_minutes:.0f} min); stopping cleanly on best champion.")
            break
        if not held_for_jury_notes and not unseen_queued_notes and not new_midround_followups and stagnation_count >= 2:
            log("Stagnation guard (>= 2 non-improving rounds); stopping on best champion.")
            break

        if round_idx == effective_max_rounds:
            kept_ranking = best_ranking or ranking
            has_pending_user_steering = bool(
                unseen_queued_notes
                or new_midround_followups
                or (queued_before_judge and not round_meets_target)
            )
            if has_pending_user_steering and jury_note_extra_rounds < 3:
                jury_note_extra_rounds += 1
                effective_max_rounds += 1
                log(
                    f"[JURY-NOTES] Extending Stage 3 to Round {effective_max_rounds} "
                    f"(extra pass {jury_note_extra_rounds}/3) for pending live user notes/steering."
                )
            elif round_idx >= 2 and not express_r3_used and arena_core.should_run_express_round_3(
                kept_ranking, target_score, profile_name, wall_elapsed_s=wall_elapsed_s, max_wall_minutes=max_wall_minutes
            ):
                express_r3_used = True
                effective_max_rounds += 1
                log(f"Express Round 3 activated (best kept score {kept_ranking['min_score']}/100 close to {target_score}/100, <= 2 polish points).")
            else:
                log("Maximum rounds reached; keeping best verified champion.")
                break

        # Full-context Vision-First Surgical Improver
        fix_mode = (
            "TARGETED_JURY_FIX"
            if held_for_jury_notes
            else ("CREATIVE_FORK" if stagnation_count >= 1 else "SURGICAL_UPGRADE")
        )
        creative_fork_note = (
            "\nCreative Fork Mandate: The prior surgical tweak stalled or regressed; replace the brittle root cause with a cleaner approach rather than repeating the same patch.\n"
            if fix_mode == "CREATIVE_FORK"
            else ""
        )
        targeted_jury_note = (
            "\nTargeted Jury Fix Mandate: Quality gates already passed, and fresh Live Jury Notes arrived mid-round. Apply ONLY surgical updates needed to satisfy every active Live Jury Note (inspecting every attachment via read_file) without regressing existing strengths.\n"
            if held_for_jury_notes
            else ""
        )
        emit_live(
            "phase_started",
            {
                "stage_id": f"stage_3_r{round_idx}_improve",
                "stage_label": f"Vision-First Surgical Improver (Round {round_idx + 1})",
                "progress_pct": min(92, base_pct + 9),
                "detail_fr": (
                    "Applying live Jury notes surgically and refreshing visual deliverables"
                    if held_for_jury_notes
                    else "Inspecting captures and fixing every Jury finding surgically"
                ),
            },
        )
        if decision == "DISCARD" and best_verdicts:
            improver_verdicts = best_verdicts
            improver_preflight = best_preflight or preflight
            improver_preflight_md = best_preflight_md or preflight_md
            discard_issues = arena_core._dedupe_str_list(
                [b for v in verdicts for b in (v.get("blocking_issues") or [])]
                + [a for v in verdicts for a in (v.get("anti_patterns_triggered") or [])]
            )[:4]
            discard_bullets = (
                "\n" + arena_core.format_markdown_bullets(discard_issues, max_item_chars=180)
                if discard_issues
                else ""
            )
            discard_note_block = (
                f"\nRollback Notice (Round {round_idx} Discarded)\n"
                f"Round {round_idx} regressed (min {ranking['min_score']}/100, {ranking['blocking_total']} blocker(s)) "
                f"and the workspace was rolled back to best_champion (min {best_min_score}/100). "
                "The Jury findings and preflight below reflect the restored best_champion on disk; "
                f"do NOT repeat what Round {round_idx} broke:{discard_bullets}\n"
            )
        else:
            improver_verdicts = verdicts
            improver_preflight = preflight
            improver_preflight_md = preflight_md
            discard_note_block = ""

        fix_briefs = [
            {
                "judge": v["judge"],
                "score": v["score"],
                "sub_scores": {
                    "engineering": v.get("score_engineering"),
                    "design": v.get("score_design"),
                    "polish": v.get("score_polish"),
                },
                "caps_applied": v.get("caps_applied", []),
                "blocking_issues": v["blocking_issues"],
                "minor_polish_issues": v.get("minor_polish_issues", []),
                "strengths_to_preserve": v.get("strengths") or v.get("points_forts_fr") or [],
                "anti_patterns": v["anti_patterns_triggered"],
                "surgical_fix_instructions": v.get("surgical_fix_instructions", ""),
            }
            for v in improver_verdicts
        ]
        imp_ws_note = (
            "Patch real workspace files cleanly on top of best champion, list all modified files in `files_touched` "
            "and refreshed visual proof paths in `rendered_artifacts`, and return."
            if apply_to_workspace
            else "Return the complete upgraded deliverable in `deliverable` strictly resolving every blocking issue."
        )

        vis_to_inspect = (improver_preflight.get("visual_artifacts") or {}).get("verified") or []
        if vis_to_inspect:
            imp_vision_rule = (
                "Vision-First Mandate\n"
                "Before editing any visual/UI/3D/video/brand code, open and inspect these current rendered files via read_file:\n"
                + arena_core.format_markdown_bullets(vis_to_inspect)
                + "\nAfter fixing, re-render silently (headless/offscreen, 0 visible window), inspect the updated PNGs via read_file, and return the refreshed paths in rendered_artifacts.\n"
            )
        elif require_visual_proof:
            imp_vision_rule = (
                "Vision-First Mandate\n"
                "ZERO verified visual artifacts exist on disk yet. After fixing, render real visual proof PNGs silently "
                "(headless/offscreen, 0 visible window), inspect them via read_file, and list their exact paths in rendered_artifacts.\n"
            )
        else:
            imp_vision_rule = ""
        if launch_rule or launch_check["required"]:
            imp_vision_rule += f"{_toolkit_mod.launch_proof_rule(launch_proof_path, launch_check['kind'])}\n"

        ab_block = (
            f"\nVisual A/B Decision to Honor\n- Winner: {ab_visual_decision.get('winner_label', '?')} ({ab_visual_decision.get('winner_artifact_path', '')})\n- Rationale: {arena_core.truncate_clean_boundary(ab_visual_decision.get('visual_rationale_fr', ''), 200)}\n"
            if isinstance(ab_visual_decision, dict) and ab_visual_decision
            else ""
        )

        imp_followup_block = await poll_live_followups(f"stage_3_r{round_idx}_improve")
        imp_jury_notes = arena_core.load_jury_notes(run_dir)
        active_imp_notes = [
            n for n in imp_jury_notes if n.get("status") in ("queued", "seen_by_jury", "applying")
        ]
        to_mark_applying = [
            n["id"] for n in active_imp_notes if n.get("status") in ("queued", "seen_by_jury")
        ]
        if to_mark_applying:
            arena_core.mark_jury_notes_status(run_dir, to_mark_applying, "applying")
            imp_jury_notes = arena_core.load_jury_notes(run_dir)
            active_imp_notes = [
                n for n in imp_jury_notes if n.get("status") in ("queued", "seen_by_jury", "applying")
            ]
            emit_live(
                "jury_notes_applying",
                {
                    "round": round_idx + 1,
                    "stage_id": f"stage_3_r{round_idx}_improve",
                    "note_ids": to_mark_applying,
                    "count": len(to_mark_applying),
                },
            )
            log(f"[JURY-NOTES] Marked {len(to_mark_applying)} Jury note(s) as applying before Round {round_idx + 1} Improver.")
        imp_jury_notes_block = arena_core.format_jury_notes_block(active_imp_notes)

        critique_md = arena_core.format_judge_critique_markdown(fix_briefs)
        best_champ_file_path = arena_core.write_champion_deliverable_file(
            run_id,
            best_champion,
            label=f"champion_best_r{round_idx}",
            runs_dir=runs_dir,
        )
        best_champ_md = arena_core.format_champion_markdown(
            best_champion,
            max_deliverable_chars=420 if best_champ_file_path else 1600,
            deliverable_file_path=best_champ_file_path,
        )

        imp_scope_lines = ""
        if is_focused_single and angles:
            _f_own = arena_core._strip_raw_md_symbols(angles[0].get("owned_scope") or angles[0].get("name") or "")
            _f_dnt = arena_core._strip_raw_md_symbols(angles[0].get("do_not_touch") or "")
            if _f_own:
                imp_scope_lines += f"\n- Owned scope (strict): {_f_own}"
            if _f_dnt:
                imp_scope_lines += f"\n- Do not touch: {_f_dnt}"
        imp_heavy_hint_line = f"\n- {heavy_media_render_hint}" if heavy_media_render_hint else ""
        imp_prompt = f"""Role: Surgical Improver (Round {round_idx + 1} · {fix_mode})

Fix EVERY blocking issue, minor polish issue, cap trigger, disk error, and anti-pattern listed right below WITHOUT breaking existing strengths, Look-Dev, or quality gates.
{creative_fork_note}{targeted_jury_note}{imp_followup_block}{imp_jury_notes_block}
{critique_md}{discard_note_block}
{improver_preflight_md}
{imp_vision_rule}
Mission & Project Dossier
- Goal: {goal_line}
- Look-Dev bar: {look_dev_brief}
{opt_brief_line}{imp_scope_lines}
{lead_kit_block}{inline_req_block}{ab_block}{worker_workspace_block}{compact_contracts_block}
{best_champ_md}

Constraints & Execution Rule
- Isolation: You have zero visibility into other concurrent workers beyond this brief; never invent missing files or APIs, report gaps explicitly.
{speed_rule_lead}{imp_heavy_hint_line}
- Live jury notes check: Before any heavy final render (e.g. MP4 export) and before finish, re-read {jury_notes_path} via read_file (and inspect any new attachment paths via read_file) so fresh remarks fold into this pass without double renders.
- DON'T return the prior deliverable unchanged or regress strengths_to_preserve. INSTEAD resolve every blocker, minor polish item, cap trigger, and Live User Follow-Up Steering surgically. BECAUSE regressions trigger automatic Git/backup rollback.
- DON'T edit visual UI blind, spawn visible windows, or loop heavy builds mid-patch. INSTEAD inspect current PNGs via read_file, apply patches, run the full verification suite ONCE silently (headless, 0 visible windows), and inspect refreshed PNGs via read_file. BECAUSE verified pixels and single-pass QA protect quality and wall budget.
- DON'T emit em-dashes/en-dashes or personal user paths. INSTEAD keep portable paths and zero long dashes. BECAUSE preflight probes auto-cap anti-patterns at 75/100.
- Execution rule: {imp_ws_note}
"""
        if apply_to_workspace:
            workspace_dirty_unverified = True
            workspace_touched_by_run = True
        _current_stage_id = f"stage_3_r{round_idx}_improve"
        _imp_base_followups = len(live_followups)
        while True:
            _imp_prompt_cur = imp_prompt
            if len(live_followups) > _imp_base_followups:
                _imp_prompt_cur = imp_prompt + "\n" + arena_core.format_live_followup_block(live_followups[_imp_base_followups:])
            imp_res = await safe_run_agent(
                f"stage_3_r{round_idx}_improve",
                _imp_prompt_cur,
                champion_schema,
                role=f"R{round_idx + 1} · Vision-First Improver",
                workspace="inherit",
                model=model_tier,
                retries=0,
                detail_fr="Fixing every Jury note and re-verifying silently",
            )
            if isinstance(imp_res, dict) and imp_res.get("quota_exhausted"):
                await handle_quota_pause_or_wait(
                    imp_res.get("quota_error") or _extract_quota_error_from_outcomes([imp_res], f"stage_3_r{round_idx}_improve"),
                    paused_stage=f"stage_3_r{round_idx}_improve",
                )
                continue
            break
        if not imp_res["ok"]:
            if apply_to_workspace:
                preflight_probe_cache.clear()
                if git_enabled and best_git_tree:
                    await asyncio.to_thread(arena_core.restore_git_tree, git_root, temp_git_index, best_git_tree, best_git_files)
                elif best_nongit_backup or best_nongit_inventory is not None:
                    arena_core.restore_workspace_files(
                        best_nongit_backup,
                        work_dir=cwd,
                        baseline_files=best_nongit_inventory,
                        scopes=nongit_inventory_scopes,
                        candidate_files=(current_candidate.get("files_touched") or []) if isinstance(current_candidate, dict) else [],
                        exclude_dirs=[runs_dir],
                    )
                workspace_dirty_unverified = False
            log("Surgical Improver failed; stopping cleanly on best verified champion.")
            break
        current_candidate = arena_core.sanitize_payload_dashes(imp_res["value"])
        if isinstance(current_candidate, dict) and isinstance(best_champion, dict):
            current_candidate["files_touched"] = arena_core._dedupe_str_list(
                list(best_champion.get("files_touched") or []) + list(current_candidate.get("files_touched") or [])
            )
            current_candidate["self_checks_run"] = arena_core._dedupe_str_list(
                list(best_champion.get("self_checks_run") or []) + list(current_candidate.get("self_checks_run") or [])
            )
            if not (current_candidate.get("rendered_artifacts") or []) and best_champion.get("rendered_artifacts"):
                current_candidate["rendered_artifacts"] = list(best_champion["rendered_artifacts"])
            if not (current_candidate.get("merged_from") or []) and best_champion.get("merged_from"):
                current_candidate["merged_from"] = list(best_champion["merged_from"])
            if not (current_candidate.get("ab_variants") or []) and best_champion.get("ab_variants"):
                current_candidate["ab_variants"] = list(best_champion["ab_variants"])
        pending_jury_fix_round = bool(active_imp_notes or new_midround_followups)
        maybe_emit_final_render_ready(current_candidate, f"stage_3_r{round_idx}_improve", round_idx + 1)
        state["next_candidate"] = current_candidate
        _persist_resume_checkpoint(status="running")
        round_idx += 1

    if tech_judge_handle is not None:
        del tech_judge_handle
        tech_judge_handle = None
    tech_judge_state["handle"] = None

    # -----------------------------------------------------------------------
    # DOMAIN MEMORY UPDATE & FINAL TELEMETRY
    # -----------------------------------------------------------------------
    collected_lessons = []
    for v in best_verdicts:
        collected_lessons.extend(v.get("durable_lessons") or v.get("durable_lessons_fr") or [])
    collected_lessons = arena_core._dedupe_str_list(collected_lessons)[:3]

    _final_unseen_jury = [n for n in arena_core.load_jury_notes(run_dir) if n.get("status") == "queued"]
    final_approved = bool(
        best_verdicts
        and best_min_score >= target_score
        and int((best_ranking or {}).get("blocking_total", 999)) == 0
        and (bool((best_ranking or {}).get("all_benchmarks_passed", False)) if strict_world_benchmark else True)
        and not _final_unseen_jury
    )

    # Gate durable memory writes strictly AFTER final_approved and validate against verdict leakage.
    memory_saved = False
    _validate_exp_fn = (
        _harness_guards_mod.validate_experience_entry
        if (_harness_guards_mod is not None and _harness_guards_mod.guards_enabled())
        else None
    )
    if save_memory and collected_lessons and final_approved:
        _admitted_lessons = []
        for _ls in collected_lessons:
            if callable(_validate_exp_fn):
                _ok_l, _, _clean_l = _validate_exp_fn(
                    _ls,
                    final_approved=final_approved,
                    strict=(os.environ.get("FOXSWARM_STRICT_EXPERIENCE", "0").strip() == "1"),
                )
                if _ok_l and _clean_l:
                    _admitted_lessons.append(_clean_l if isinstance(_clean_l, str) else _clean_l.get("lesson", ""))
            else:
                _admitted_lessons.append(_ls)
        _admitted_lessons = [x for x in _admitted_lessons if str(x).strip()]
        if _admitted_lessons:
            memory_saved = arena_core.append_memory_lessons(
                raw_task, _admitted_lessons, studios=active_studios, memory_path=_mem_file_path
            )
            if _lesson_attr_mod is not None and _attr_mode != "off" and hasattr(_lesson_attr_mod, "admit_lesson"):
                _dom_tag = active_studios[0] if active_studios else "global"
                for _ls_txt in _admitted_lessons:
                    try:
                        _sig_hash = hashlib.sha256(_ls_txt.strip().lower().encode("utf-8", errors="ignore")).hexdigest()[:8]
                        _lesson_attr_mod.admit_lesson(
                            _mem_dir_path,
                            {
                                "domain": _dom_tag,
                                "studio_tags": active_studios or ["global"],
                                "cue": effective_goal_title or "",
                                "lesson": _ls_txt,
                                "error_signature": f"run_{profile_name}_{_dom_tag}_{_sig_hash}",
                                "source_score": best_min_score,
                                "files_touched": list((best_champion or {}).get("files_touched") or []) if isinstance(best_champion, dict) else [],
                            },
                            final_approved=final_approved,
                            run_id=run_id,
                        )
                    except Exception:
                        pass

    if (
        _allow_attr_writes
        and _lesson_attr_mod is not None
        and _attr_mode in ("shadow", "enforce")
        and hasattr(_lesson_attr_mod, "record_outcome")
        and (_tracked_injected_ids or _tracked_holdout_ids)
    ):
        _has_blockers = int((best_ranking or {}).get("blocking_total", 999)) > 0
        _n_inj = max(1, len(_tracked_injected_ids))
        _inj_cohort = "applied" if _attr_enforced_used else "injected_only"
        for _lid in _tracked_injected_ids:
            try:
                try:
                    _lesson_attr_mod.record_outcome(
                        _mem_dir_path,
                        _lid,
                        cohort=_inj_cohort,
                        error_recurred=not final_approved,
                        regression=_has_blockers,
                        isolated=(_n_inj == 1),
                        outcome_class="prevented" if final_approved else "failed_to_prevent",
                        n_coapplied=_n_inj,
                        task_id=run_id,
                        run_id=run_id,
                    )
                except TypeError:
                    _lesson_attr_mod.record_outcome(
                        _mem_dir_path,
                        _lid,
                        cohort=_inj_cohort,
                        error_recurred=not final_approved,
                        regression=_has_blockers,
                        isolated=(_n_inj == 1),
                        outcome_class="prevented" if final_approved else "failed_to_prevent",
                        n_coapplied=_n_inj,
                    )
            except Exception:
                pass
        for _lid in _tracked_holdout_ids:
            try:
                try:
                    _lesson_attr_mod.record_outcome(
                        _mem_dir_path,
                        _lid,
                        cohort="holdout",
                        error_recurred=not final_approved,
                        regression=_has_blockers,
                        isolated=False,
                        outcome_class="neutral" if final_approved else "failed_to_prevent",
                        n_coapplied=1,
                        task_id=run_id,
                        run_id=run_id,
                    )
                except TypeError:
                    _lesson_attr_mod.record_outcome(
                        _mem_dir_path,
                        _lid,
                        cohort="holdout",
                        error_recurred=not final_approved,
                        regression=_has_blockers,
                        isolated=False,
                        outcome_class="neutral" if final_approved else "failed_to_prevent",
                        n_coapplied=1,
                    )
            except Exception:
                pass
    final_status = "failed" if round1_all_judges_failed else "done"
    summary_line = (
        f"FoxSwarm v1.0 ({profile_name}): Round 1 Jury failed (all judges unavailable); edits preserved without rollback."
        if round1_all_judges_failed
        else f"FoxSwarm v1.0 ({profile_name}): min score {best_min_score}/100, avg {best_avg_score}/100."
    )
    blind_audit = {
        "approved": final_approved,
        "final_score": best_min_score,
        "verified_evidence": [v.get("verdict_summary") or v.get("verdict_fr") or v.get("verdict", "") for v in best_verdicts],
        "durable_lessons": collected_lessons,
        "durable_lessons_fr": collected_lessons,
        "executive_summary": summary_line,
        "executive_summary_fr": summary_line,
    }

    telemetry_summary = telemetry.summary()
    token_usage = telemetry_summary["token_usage"]
    if token_usage:
        log(f"[TOKENS] {token_usage['line']}")
    result = {
        "engine_version": "foxswarm-1.0-adaptive",
        "status": final_status,
        **({"error": round1_judge_failure_reason} if round1_all_judges_failed else {}),
        "profile": profile_name,
        "execution_mode": execution_mode,
        "effective_workspace": comp_workspace,
        "direct_disjoint_write": direct_disjoint_write,
        "pipelined_group_synthesis_used": any_pipelined_used,
        "pre_jury_fix_used": pre_jury_fix_used,
        "fast_start": fast_start_enabled,
        "fast_start_sharpen_fallback": fast_start_needs_sharpen,
        "max_wall_minutes": max_wall_minutes,
        "run_id": run_id,
        "raw_task": raw_task,
        **({"goal_title": effective_goal_title} if effective_goal_title else {}),
        **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
        "active_studios": active_studios,
        "active_studio_names": studio_blend["active_studio_names"],
        "is_hybrid_studio": studio_blend["is_hybrid"],
        "conversation_context_used": bool(conversation_context),
        "free_ram_gb_at_start": free_ram_gb,
        "competitors_requested": competitors_count,
        "wave_size": wave_size,
        "waves_run": waves_run,
        "competitors_succeeded": total_succeeded,
        "competitors_isolated_failures": total_failed,
        "judges_panel_size": judges_count,
        "skills_used": director_pack.get("selected_skills", []),
        "mcp_servers_used": director_pack.get("selected_mcp_servers", []),
        "skills_by_agent": [
            {
                "track": str(a.get("name") or ""),
                "assigned": [d["name"] for d in k["assigned"]],
                "applied": _toolkit_mod.normalize_names((_completed_candidates_by_idx.get(i) or {}).get("skills_applied")),
            }
            for i, (a, k) in enumerate(zip(angles, track_kits), start=1)
        ],
        **(
            {"launch_proof": _final_launch, "launch_proof_line": _toolkit_mod.format_launch_line(_final_launch)}
            if (_final_launch := best_launch_check or launch_check)["required"]
            else {}
        ),
        "grounding_enabled": enable_grounding,
        "grounding_sources_count": len(grounding_dossier.get("verified_references", [])),
        "git_safety_active": git_enabled,
        "pre_run_git_tree": pre_run_git_tree[:12] if pre_run_git_tree else None,
        "require_visual_proof": require_visual_proof,
        "visual_ab_enabled": enable_visual_ab,
        "ab_visual_decision": ab_visual_decision,
        "preflight_final": best_preflight or last_preflight,
        "final_render_artifacts": arena_core.select_final_render_artifacts(
            ((best_preflight or last_preflight or {}).get("visual_artifacts") or {}).get("verified") or []
        ),
        "memory_updated": memory_saved,
        "attribution_mode": _attr_mode,
        "best_min_score": best_min_score,
        "best_avg_score": best_avg_score,
        "rounds_run": len(experiment_log),
        "experiment_log": experiment_log,
        "best_verdicts": best_verdicts,
        "blind_audit": blind_audit,
        "best_champion": best_champion,
        "quota_wait_attempts": int(quota_wait_attempts),
        **({"run_ledger": _run_ledger.summary()} if _run_ledger is not None else {}),
        **({"diversity_check": _diversity_check} if isinstance(_diversity_check, dict) else {}),
        **({"token_usage_line": token_usage["line"]} if token_usage else {}),
        "telemetry": telemetry_summary,
    }
    if final_approved and final_status == "done":
        _backups_dir = os.path.join(run_dir, "backups")
        if os.path.isdir(_backups_dir):
            try:
                await asyncio.to_thread(shutil.rmtree, _backups_dir, True)
            except Exception:
                pass
    state["phase_completed"] = final_status
    state["status"] = final_status
    if round1_all_judges_failed:
        state["error"] = round1_judge_failure_reason
    state["execution_mode"] = execution_mode
    state["effective_workspace"] = comp_workspace
    state["telemetry"] = telemetry_summary
    state["final_summary"] = {
        "engine_version": "foxswarm-1.0-adaptive",
        "status": final_status,
        "profile": profile_name,
        "execution_mode": execution_mode,
        "best_min_score": best_min_score,
        "best_avg_score": best_avg_score,
        "total_agents_spawned": telemetry_summary["total_agents_spawned"],
        "total_wall_s": telemetry_summary["total_wall_s"],
    }
    _persist_resume_checkpoint(status=final_status)
    emit_live(
        "run_finished",
        {
            "status": final_status,
            **({"error": round1_judge_failure_reason} if round1_all_judges_failed else {}),
            "execution_mode": execution_mode,
            "effective_workspace": comp_workspace,
            "direct_disjoint_write": direct_disjoint_write,
            "best_min_score": best_min_score,
            "best_avg_score": best_avg_score,
            "rounds_run": len(experiment_log),
            "total_agents_spawned": telemetry_summary["total_agents_spawned"],
            "total_wall_s": telemetry_summary["total_wall_s"],
            "approved": final_approved,
            "summary_fr": summary_line,
        },
    )
    _run_finished_emitted = True
    arena_core.update_latest_run_pointer(
        run_id,
        final_status,
        raw_task=raw_task,
        extra={
            "profile": profile_name,
            "active_studios": active_studios,
            "execution_mode": execution_mode,
            "fast_start": fast_start_enabled,
            "best_min_score": best_min_score,
            "best_avg_score": best_avg_score,
            **({"error": round1_judge_failure_reason} if round1_all_judges_failed else {}),
            **({"goal_title": effective_goal_title} if effective_goal_title else {}),
            **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
        },
        runs_dir=runs_dir,
    )
    _final_workflow_output = result
except BaseException as exc:
    if _is_quota_exc(exc):
        q_exc = exc
        if _git_snap_task is not None and not _git_snap_task.done():
            try:
                pre_run_git_tree, pre_run_git_files = await asyncio.wait_for(asyncio.shield(_git_snap_task), timeout=2.0)
                _git_snap_task = None
                if not best_git_tree:
                    best_git_tree, best_git_files = pre_run_git_tree, set(pre_run_git_files)
                state["pre_run_git_tree"] = pre_run_git_tree
                state["pre_run_git_files"] = sorted(pre_run_git_files)
            except BaseException:
                pass
        # Rollback-safe graceful paused_quota exit: NEVER roll back completed tracks or workspace progress.
        paused_stage = str(getattr(q_exc, "stage_id", "") or _current_stage_id or "unknown")
        clean_reason = arena_core.sanitize_quota_reason(getattr(q_exc, "reason", "") or str(q_exc))
        resume_after_s = max(1, int(getattr(q_exc, "retry_after_s", 0) or quota_default_wait_seconds))
        resume_at_iso = str(getattr(q_exc, "resume_at_iso", "") or "")
        if not resume_at_iso:
            resume_at_iso = datetime.datetime.fromtimestamp(
                time.time() + resume_after_s, tz=datetime.timezone.utc
            ).isoformat(timespec="seconds").replace("+00:00", "Z")
        state["execution_mode"] = execution_mode
        state["effective_workspace"] = comp_workspace if "comp_workspace" in locals() else workspace_mode
        paused_token_line = ""
        try:
            state["telemetry"] = telemetry.summary()
            paused_token_line = (state["telemetry"].get("token_usage") or {}).get("line", "")
            if paused_token_line:
                log(f"[TOKENS] {paused_token_line}")
        except Exception:
            pass
        try:
            paused_ckpt = _persist_resume_checkpoint(
                status="paused_quota",
                paused_stage=paused_stage,
                quota_reason=clean_reason,
                resume_after_s=resume_after_s,
                resume_at_iso=resume_at_iso,
                auto_resume_enabled=False,
                force_write=True,
            )
        except Exception:
            state["status"] = "paused_quota"
            state["paused_stage"] = paused_stage
            state["quota_reason"] = clean_reason
            state["resume_after_s"] = int(resume_after_s)
            state["resume_at_iso"] = resume_at_iso
            paused_ckpt = {}
        try:
            handoff = arena_core.build_paused_quota_handoff(
                run_id,
                paused_ckpt,
                workflow_script_path="skills/foxswarm/scripts/foxswarm_workflow.py",
            )
        except Exception:
            handoff = {}
        if not isinstance(handoff, dict):
            handoff = {}
        r_args_final = dict((paused_ckpt or {}).get("resume_args") or _build_resume_args())
        r_args_final["resume_run_id"] = str(run_id)
        handoff["status"] = "paused_quota"
        if paused_token_line:
            handoff["token_usage_line"] = paused_token_line
        handoff["approved"] = False
        handoff["run_id"] = str(run_id)
        handoff["resume_run_id"] = str(run_id)
        handoff.setdefault("paused_stage", paused_stage)
        handoff.setdefault("quota_reason", clean_reason)
        handoff.setdefault("resume_after_s", int(resume_after_s))
        handoff.setdefault("resume_at_iso", resume_at_iso)
        handoff.setdefault("quota_wait_attempts", int(quota_wait_attempts))
        handoff.setdefault("completed_tracks", _get_completed_tracks_list())
        handoff.setdefault("pending_tracks", _get_pending_tracks_list())
        handoff.setdefault("completed_groups", list(_completed_groups_records))
        handoff.setdefault("current_round", int(_current_round_num or 0))
        handoff.setdefault("best_git_tree", best_git_tree)
        handoff.setdefault("resume_args", r_args_final)
        if not isinstance(handoff.get("schedule_tool_call"), dict) or not handoff["schedule_tool_call"].get("Prompt"):
            handoff["schedule_tool_call"] = {
                "DurationSeconds": int(resume_after_s),
                "Prompt": (
                    f"Resume FoxSwarm run {run_id} after quota reset by calling run_workflow with "
                    f"ScriptPath=skills/foxswarm/scripts/foxswarm_workflow.py and resume_run_id={run_id}."
                ),
            }
        handoff.setdefault("resume_cli_command", f"python skills/foxswarm/scripts/foxswarm_resume.py --run-id {run_id}")
        try:
            emit_live(
                "quota_paused",
                {
                    "status": "paused_quota",
                    "stage_id": paused_stage,
                    "paused_stage": paused_stage,
                    "quota_reason": clean_reason,
                    "reason": clean_reason,
                    "resume_after_s": int(resume_after_s),
                    "retry_after_s": int(resume_after_s),
                    "resume_at_iso": resume_at_iso,
                    "quota_wait_attempts": int(quota_wait_attempts),
                    "auto_resume": False,
                    "auto_resume_enabled": False,
                    "handoff_ready": True,
                    "completed_tracks_count": len(handoff["completed_tracks"]),
                    "pending_tracks_count": len(handoff["pending_tracks"]),
                    "current_round": int(handoff["current_round"]),
                    "schedule_tool_call": handoff["schedule_tool_call"],
                    "detail_fr": f"Paused cleanly on quota at {paused_stage}; resume scheduled for {resume_at_iso}",
                },
            )
        except Exception:
            pass
        emit_live(
            "run_finished",
            {
                "status": "paused_quota",
                "approved": False,
                "run_id": str(run_id),
                "resume_run_id": str(run_id),
                "paused_stage": paused_stage,
                "quota_reason": clean_reason,
                "resume_at_iso": resume_at_iso,
                "resume_after_s": int(resume_after_s),
                "quota_wait_attempts": int(quota_wait_attempts),
                "completed_tracks_count": len(handoff["completed_tracks"]),
                "pending_tracks_count": len(handoff["pending_tracks"]),
                "summary_fr": f"Paused cleanly on quota at {paused_stage}; resume scheduled for {resume_at_iso}",
            },
        )
        _run_finished_emitted = True
        try:
            arena_core.update_latest_run_pointer(
                run_id,
                "paused_quota",
                raw_task=raw_task,
                extra={
                    "profile": profile_name,
                    "active_studios": active_studios,
                    "execution_mode": execution_mode,
                    "fast_start": fast_start_enabled,
                    "paused_stage": paused_stage,
                    "quota_reason": clean_reason,
                    "resume_after_s": int(resume_after_s),
                    "resume_at_iso": resume_at_iso,
                    "quota_wait_attempts": int(quota_wait_attempts),
                    "completed_tracks_count": len(handoff["completed_tracks"]),
                    "pending_tracks_count": len(handoff["pending_tracks"]),
                    **({"goal_title": effective_goal_title} if effective_goal_title else {}),
                    **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
                },
                runs_dir=runs_dir,
            )
        except Exception:
            pass
        log(
            f"[QUOTA-HANDOFF] Run {run_id} paused cleanly at '{paused_stage}' "
            f"(0 rollback, {len(handoff['completed_tracks'])} completed track(s) preserved, "
            f"{len(handoff['pending_tracks'])} pending, ETA {resume_at_iso})."
        )
        _final_workflow_output = handoff
    else:
        if _git_snap_task is not None and not _git_snap_task.done():
            _git_snap_task.cancel()
        try:
            exc_name = type(exc).__name__
            low_exc = str(exc).lower()
            is_user_cancel_sentinel = arena_core.is_run_cancelled_sentinel(run_id, runs_dir=runs_dir)
            is_explicit_user_cancel = is_user_cancel_sentinel or any(
                tok in low_exc for tok in ("cancelled by user", "workflow cancelled", "canceled by user")
            )
            if state.get("status") == "paused_quota" and not is_explicit_user_cancel:
                # Interrupted externally while already parked in paused_quota wait: preserve paused_quota & emit run_finished.
                paused_stage = str(state.get("paused_stage") or _current_stage_id or "unknown")
                clean_reason = str(state.get("quota_reason") or "Quota or rate limit reached")
                resume_at_iso = str(state.get("resume_at_iso") or "")
                resume_after_s = max(0, int(state.get("resume_after_s") or 0))
                emit_live(
                    "run_finished",
                    {
                        "status": "paused_quota",
                        "approved": False,
                        "run_id": str(run_id),
                        "resume_run_id": str(run_id),
                        "paused_stage": paused_stage,
                        "quota_reason": clean_reason,
                        "resume_at_iso": resume_at_iso,
                        "resume_after_s": resume_after_s,
                        "quota_wait_attempts": int(quota_wait_attempts),
                        "completed_tracks_count": len(_get_completed_tracks_list()),
                        "pending_tracks_count": len(_get_pending_tracks_list()),
                        "summary_fr": f"Paused cleanly on quota at {paused_stage}; resume scheduled for {resume_at_iso}" if resume_at_iso else f"Paused cleanly on quota at {paused_stage}",
                    },
                )
                _run_finished_emitted = True
            else:
                is_cancel = (
                    isinstance(exc, (asyncio.CancelledError, KeyboardInterrupt, GeneratorExit))
                    or exc_name in ("CancelledError", "KeyboardInterrupt", "GeneratorExit")
                    or is_explicit_user_cancel
                )
                term_status = "cancelled" if is_cancel else "failed"
                err_msg = f"{exc_name}: {str(exc)[:220]}"
                rollback_action = "none"
                if apply_to_workspace and workspace_touched_by_run and (not has_verified_keep or workspace_dirty_unverified):
                    try:
                        if git_enabled:
                            rb_tree = pre_run_git_tree if not has_verified_keep else (best_git_tree or pre_run_git_tree)
                            rb_files = pre_run_git_files if not has_verified_keep else (best_git_files if best_git_tree else pre_run_git_files)
                            if rb_tree:
                                ok_rb = arena_core.restore_git_tree(git_root, temp_git_index, rb_tree, rb_files)
                                rollback_action = f"git_rollback:{rb_tree[:8]}({'ok' if ok_rb else 'err'})"
                        elif backup_safety:
                            rb_bak = pre_run_nongit_backup if not has_verified_keep else (best_nongit_backup or pre_run_nongit_backup)
                            rb_inv = pre_run_nongit_inventory if not has_verified_keep else (
                                best_nongit_inventory if best_nongit_inventory is not None else pre_run_nongit_inventory
                            )
                            if rb_bak or rb_inv is not None:
                                ok_rb = arena_core.restore_workspace_files(
                                    rb_bak,
                                    work_dir=cwd,
                                    baseline_files=rb_inv,
                                    scopes=nongit_inventory_scopes,
                                    candidate_files=(current_candidate.get("files_touched") or []) if "current_candidate" in locals() and isinstance(current_candidate, dict) else [],
                                    exclude_dirs=[runs_dir],
                                )
                                rollback_action = f"nongit_rollback({'ok' if ok_rb else 'err'})"
                    except Exception as rb_exc:
                        rollback_action = f"rollback_err:{str(rb_exc)[:80]}"
                state["status"] = term_status
                state["error"] = err_msg
                state["rollback_action"] = rollback_action
                _persist_resume_checkpoint(status=term_status)
                emit_live(
                    "run_finished",
                    {
                        "status": term_status,
                        "error": err_msg,
                        "rollback_action": rollback_action,
                        "approved": False,
                        "summary_fr": "Swarm cancelled by user" if is_cancel else f"Swarm stopped ({exc_name})",
                    },
                )
                _run_finished_emitted = True
                arena_core.update_latest_run_pointer(
                    run_id,
                    term_status,
                    raw_task=raw_task,
                    extra={
                        "profile": profile_name,
                        "active_studios": active_studios,
                        "execution_mode": execution_mode,
                        "fast_start": fast_start_enabled,
                        "error": err_msg,
                        "rollback_action": rollback_action,
                        **({"goal_title": effective_goal_title} if effective_goal_title else {}),
                        **({"goal_subtitle": effective_goal_subtitle} if effective_goal_subtitle else {}),
                    },
                    runs_dir=runs_dir,
                )
        except Exception:
            pass
        raise
finally:
    if not _run_finished_emitted and state.get("status") == "paused_quota":
        try:
            _fin_paused_stage = str(state.get("paused_stage") or _current_stage_id or "unknown")
            _fin_resume_at = str(state.get("resume_at_iso") or "")
            emit_live(
                "run_finished",
                {
                    "status": "paused_quota",
                    "approved": False,
                    "run_id": str(run_id),
                    "resume_run_id": str(run_id),
                    "paused_stage": _fin_paused_stage,
                    "quota_reason": str(state.get("quota_reason") or "Quota or rate limit reached"),
                    "resume_at_iso": _fin_resume_at,
                    "resume_after_s": max(0, int(state.get("resume_after_s") or 0)),
                    "quota_wait_attempts": int(quota_wait_attempts),
                    "completed_tracks_count": len(_get_completed_tracks_list()),
                    "pending_tracks_count": len(_get_pending_tracks_list()),
                    "summary_fr": (
                        f"Paused cleanly on quota at {_fin_paused_stage}; resume scheduled for {_fin_resume_at}"
                        if _fin_resume_at
                        else f"Paused cleanly on quota at {_fin_paused_stage}"
                    ),
                },
            )
            _run_finished_emitted = True
        except Exception:
            pass
    if _git_snap_task is not None and not _git_snap_task.done():
        try:
            await asyncio.wait_for(asyncio.shield(_git_snap_task), timeout=2.0)
        except BaseException:
            pass
    try:
        await transcript_poller.aclose()
    except BaseException:
        pass
    if tech_judge_handle is not None:
        del tech_judge_handle
    tech_judge_state["handle"] = None
    if temp_git_dir and os.path.exists(temp_git_dir):
        shutil.rmtree(temp_git_dir, ignore_errors=True)

if _final_workflow_output is not None:
    print(json.dumps(_final_workflow_output, indent=2, ensure_ascii=False))
