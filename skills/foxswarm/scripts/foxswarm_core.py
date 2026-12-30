"""
Pure-Python standard-library core engine for FoxSwarm v1.0 ("Adaptive Multi-Agent Swarm + Jury").

Loaded deterministically by `foxswarm_workflow.py` via `importlib.util.spec_from_file_location`
and directly importable by automated test suites (zero top-level await, zero third-party deps).

Provides:
- Studio profile loading, schema validation, accent-safe multi-studio auto-detection & blending
- Universal dynamic skill & MCP auto-discovery (global + plugins + project-local)
- Deterministic 0-token local preflight probes (real disk long-dash scan, visual artifact check,
  Playwright web probe, FFmpeg media probe, git diff stat, JSON/Python syntax, ruff lint, secret guard)
- Dual code-enforced score caps (80/100 missing proof/visual/benchmark, 75/100 critical anti-pattern)
- Swarm-grade Markdown brief formatters (zero raw JSON walls, clean trailing tracking tag)
- Unconstrained parallel launch with balanced 8-10 intermediate group synthesis
- Domain-tagged persistent memory with portable ~/.gemini/foxswarm storage
- Hardened non-destructive Git + non-Git automatic backup rollback & crash-safe checkpointing
"""

import ast
import asyncio
import concurrent.futures
import copy
import ctypes
import datetime
import difflib
import fnmatch
import functools
import hashlib
import importlib.util
import inspect
import json
import os
import pathlib
import posixpath
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.parse

# ---------------------------------------------------------------------------
# SIBLING MODULE LOADER (CWD-INDEPENDENT VIA Path(__file__).resolve().parent)
# ---------------------------------------------------------------------------
_SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.append(str(_SCRIPTS_DIR))
_SIBLING_LOAD_LOCK = threading.RLock()


def load_sibling_module(module_name):
    """Load a sibling FoxSwarm module relative to Path(__file__).resolve().parent regardless of CWD."""
    with _SIBLING_LOAD_LOCK:
        existing = sys.modules.get(module_name)
        if existing is not None:
            return existing
        mod_path = _SCRIPTS_DIR / f"{module_name}.py"
        if not mod_path.is_file():
            return None
        spec = importlib.util.spec_from_file_location(module_name, str(mod_path))
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = mod
        try:
            spec.loader.exec_module(mod)
        except (ImportError, OSError, SyntaxError, RuntimeError, ValueError, TypeError, AttributeError):
            sys.modules.pop(module_name, None)
            return None
        return mod

# ---------------------------------------------------------------------------
# PORTABLE CROSS-PLATFORM PATH AUTO-DISCOVERY (ZERO HARDCODED USER PATHS)
# ---------------------------------------------------------------------------
_HOME_DIR = os.path.expanduser("~")
_GEMINI_DIR = os.path.join(_HOME_DIR, ".gemini")
ARENA_ROOT = os.environ.get("FOXSWARM_ROOT") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STUDIO_PROFILES_PATH = os.path.join(ARENA_ROOT, "studios", "studio_profiles.json")


def _discover_skills_root():
    env_root = os.environ.get("FOXSWARM_SKILLS_ROOT")
    if env_root and os.path.isdir(env_root):
        return env_root
    default_cfg = os.path.join(_GEMINI_DIR, "config", "skills")
    if os.path.isdir(default_cfg):
        return default_cfg
    parent_dir = os.path.dirname(ARENA_ROOT)
    if os.path.isdir(parent_dir) and os.path.basename(parent_dir).lower() == "skills":
        return parent_dir
    return parent_dir


SKILLS_ROOT = _discover_skills_root()


def _discover_skills_index():
    env_idx = os.environ.get("FOXSWARM_SKILLS_INDEX")
    if env_idx and os.path.isfile(env_idx):
        return env_idx
    sibling = os.path.join(os.path.dirname(SKILLS_ROOT), "skills_index.md")
    if os.path.isfile(sibling):
        return sibling
    return ""


SKILLS_INDEX_PATH = _discover_skills_index()
GATEWAY_REGISTRY_PATH = os.environ.get("FOXSWARM_MCP_REGISTRY") or os.path.join(
    _GEMINI_DIR, "mcp-servers", "mcp-lazy-gateway", "data", "registry.json"
)
PLUGINS_DIR_PATH = os.environ.get("FOXSWARM_PLUGINS_DIR") or os.path.join(_GEMINI_DIR, "config", "plugins")
FOXSWARM_DATA_DIR = os.environ.get("FOXSWARM_DATA_DIR") or os.path.join(_GEMINI_DIR, "foxswarm")
MEMORY_FILE_PATH = os.environ.get("FOXSWARM_MEMORY_FILE") or os.path.join(
    FOXSWARM_DATA_DIR, "memory", "lessons_learned.md"
)
RUNS_DIR_PATH = os.environ.get("FOXSWARM_RUNS_DIR") or os.path.join(FOXSWARM_DATA_DIR, "runs")
BRAIN_DIR_PATH = os.environ.get("FOXSWARM_BRAIN_DIR") or os.path.join(_GEMINI_DIR, "antigravity", "brain")

READ_ONLY_LOCAL_STAGES = frozenset({"stage_2_semi"})
ALLOWED_AGENT_TYPES = frozenset({"self", "research"})
_CONV_ID_SAFE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$")

VISUAL_STUDIO_IDS = frozenset({
    "apps_web_ui",
    "mobile_native",
    "video_motion",
    "3d_webgl",
    "games",
    "ai_visuals_brand",
})

VISUAL_ARTIFACT_EXTS = frozenset({
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".svg",
    ".gif",
    ".mp4",
    ".webm",
    ".mov",
    ".pdf",
})

FINAL_RENDER_VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov"})
FINAL_RENDER_IMAGE_EXTS = frozenset({".png", ".webp", ".jpg", ".jpeg", ".gif"})
FINAL_RENDER_EXTS = FINAL_RENDER_VIDEO_EXTS | FINAL_RENDER_IMAGE_EXTS
JURY_NOTE_STATUSES = frozenset({"queued", "seen_by_jury", "applying", "resolved"})

TEXT_SCAN_EXTS = frozenset({
    ".py", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".json", ".toml", ".md", ".html", ".css", ".scss", ".gd", ".gdshader",
    ".txt", ".yml", ".yaml", ".ps1", ".sql", ".swift", ".kt", ".vue", ".svelte",
})

SECRET_LEAK_PATTERNS = (
    ("21st_key", re.compile(r"21st_sk_[A-Za-z0-9_-]{12,}")),
    ("figma_token", re.compile(r"figd_[A-Za-z0-9_-]{16,}")),
    ("supabase_token", re.compile(r"sbp_[A-Za-z0-9]{20,}")),
    ("anthropic_key", re.compile(r"sk-ant-[A-Za-z0-9_-]{16,}")),
    ("github_token", re.compile(r"gh[po]_[A-Za-z0-9]{20,}")),
    ("google_api_key", re.compile(r"AIzaSy[A-Za-z0-9_-]{20,}")),
    ("private_key_block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
)

NO_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)

REQUIRED_STUDIO_IDS = (
    "video_motion",
    "3d_webgl",
    "games",
    "apps_web_ui",
    "ai_visuals_brand",
    "code_strategy",
    "documents_research",
    "general",
)

REQUIRED_STUDIO_FIELDS = (
    "id",
    "display_name",
    "memory_tag",
    "local_ram_profile",
    "render_concurrency",
    "priority_weight",
    "benchmark_targets",
    "detection_keywords",
    "workspace_signals",
    "mandatory_local_skills",
    "situational_local_skills",
    "mandatory_mcp_servers",
    "billing_and_tool_rules",
    "pre_creation_grounding",
    "hard_quality_gates",
    "world_benchmark_rubric",
    "anti_patterns_instant_reject",
)

SKIP_SCAN_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    "dist",
    "build",
    "out",
    ".turbo",
    ".cache",
    ".ruff_cache",
    ".pytest_cache",
    ".mypy_cache",
}

_REPO_SKIP_DIRS = SKIP_SCAN_DIRS | {
    ".idea",
    ".vscode",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "target",
    "bin",
    "obj",
    "coverage",
    ".godot",
    ".nuxt",
    ".svelte-kit",
    "vendor",
    "Pods",
    "runs",
}

_SOURCE_LANG_MAP = {
    ".py": "Python",
    ".ts": "TypeScript",
    ".tsx": "TypeScript",
    ".js": "JavaScript",
    ".jsx": "JavaScript",
    ".mjs": "JavaScript",
    ".cjs": "JavaScript",
    ".go": "Go",
    ".rs": "Rust",
    ".java": "Java",
    ".kt": "Kotlin",
    ".swift": "Swift",
    ".cs": "C#",
    ".c": "C/C++",
    ".h": "C/C++",
    ".cpp": "C/C++",
    ".cc": "C/C++",
    ".hpp": "C/C++",
    ".gd": "GDScript",
    ".gdshader": "GDScript",
    ".vue": "Vue",
    ".svelte": "Svelte",
    ".html": "HTML",
    ".htm": "HTML",
    ".css": "CSS",
    ".scss": "CSS",
    ".less": "CSS",
    ".sql": "SQL",
    ".sh": "Shell",
    ".ps1": "Shell",
    ".rb": "Ruby",
    ".php": "PHP",
    ".glsl": "Shader",
    ".wgsl": "Shader",
    ".scad": "OpenSCAD",
}

_ENTRYPOINT_NAMES = frozenset({
    "main.py",
    "app.py",
    "server.py",
    "manage.py",
    "index.ts",
    "index.tsx",
    "index.js",
    "main.ts",
    "main.tsx",
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "project.godot",
    "Makefile",
    "Dockerfile",
    "SKILL.md",
})

WEB_PROBE_EXTS = frozenset({".html", ".htm"})
MEDIA_PROBE_EXTS = frozenset({".mp4", ".mov", ".webm", ".mkv", ".wav", ".mp3", ".m4a"})

FAKE_NONE_PREFIXES = (
    "aucun",
    "aucune",
    "none",
    "n/a",
    "na",
    "pas de blocage",
    "no blocking",
    "no anti-pattern",
    "no issues",
    "rien",
    "ras",
    "zero",
    "0 ",
)

RAM_RANK = {"light": 0, "medium": 1, "heavy": 2}


def resolve_worker_type_name(
    stage_id,
    requested_type=None,
    requires_write=False,
    requires_network_or_mcp=False,
    requires_external_artifacts=False,
):
    """Return safe run_workflow agent type_name ('self' or 'research')."""
    needs_full = bool(requires_write or requires_network_or_mcp or requires_external_artifacts)
    if requested_type is not None:
        cleaned = str(requested_type).strip().lower()
        if cleaned not in ALLOWED_AGENT_TYPES:
            return "self"
        if cleaned == "research" and needs_full:
            return "self"
        return cleaned
    if needs_full:
        return "self"
    sid = str(stage_id or "").strip().lower()
    return "research" if sid in READ_ONLY_LOCAL_STAGES else "self"


def is_unsupported_agent_type_error(exc):
    """True only when harness rejects type_name kwarg or an unknown agent type."""
    msg = str(exc or "").lower()
    if isinstance(exc, TypeError) and "type_name" in msg:
        return True
    return any(
        tok in msg
        for tok in (
            "unknown agent type",
            "unknown type_name",
            "invalid type_name",
            "unsupported type_name",
            "agent type not found",
        )
    )


_WORKSPACE_SHARE_ERROR_PATTERNS = (
    "unsupported workspace",
    "invalid workspace",
    "unknown workspace",
    "workspace share",
    "share workspace",
    "workspace isolation",
    "cannot share workspace",
    "share mode not supported",
    "failed to create workspace",
    "failed to create shared workspace",
    "failed to clone workspace",
    "failed to branch workspace",
    "not a git repository",
    "no git repository",
    "requires git",
    "requires a git",
    "git worktree",
    "worktree",
)
_PARALLEL_EXPLICIT_RE = re.compile(
    r"\b(?:parallel\s+builders?|batisseurs?\s+paralleles?|mode\s+batisseur)\b", re.I
)
_COMPETE_VETO_RE = re.compile(
    r"\b(?:competing|compare\s+(?:approaches|options|variants)|pistes\s+concurrentes|"
    r"a/b\s+concepts?|brainstorm|logo\s+concepts?|slogan)\b",
    re.I,
)
_MULTIMODULE_CUE_RE = re.compile(
    r"(?:\b(?:multi[\s-]?module|monorepo|micro[\s-]?services?)\b"
    r"|\b(?:disjoint|separate|independent|independants?)\s+(?:modules?|packages?|services?|workstreams?|pillars?|piliers?)\b"
    r"|\b(?:[3-9]|\d{2})\s+(?:modules?|pillars?|piliers?|packages?|services?|subsystems?|workstreams?)\b"
    r"|\b(?:backend\s+and\s+frontend|frontend\s+and\s+backend|client\s+and\s+server|api\s+and\s+ui|engine\s+and\s+ui)\b)",
    re.I,
)
_BUILD_VERB_RE = re.compile(
    r"\b(?:build|implement|develop|refactor|migrate|wire|create|ship|architect|"
    r"construi\w*|implement\w*|developp\w*|refond\w*|migr\w*|cree\w*)\b",
    re.I,
)
_PURE_CREATIVE_STUDIOS = frozenset({"ai_visuals_brand", "video_motion"})


def is_workspace_share_error(exc):
    """True when harness rejects workspace='share'/'branch' or fails isolated copy creation."""
    if exc is None:
        return False
    msg = str(exc).lower()
    if not msg:
        return False
    if isinstance(exc, TypeError) and "workspace" in msg:
        return True
    if "workspace" in msg and any(
        k in msg for k in ("share", "branch", "unsupported", "invalid", "isolation", "worktree", "clone")
    ):
        return True
    return any(pat in msg for pat in _WORKSPACE_SHARE_ERROR_PATTERNS)


def _has_multimodule_build_signal(raw_task, studio_blend):
    norm = normalize_text(raw_task)
    if not norm:
        return False
    if _PARALLEL_EXPLICIT_RE.search(norm):
        return True
    if _COMPETE_VETO_RE.search(norm):
        return False
    studios = {str(s).strip().lower() for s in ((studio_blend or {}).get("active_studios") or []) if s}
    if studios and studios.issubset(_PURE_CREATIVE_STUDIOS):
        return False
    return bool(_MULTIMODULE_CUE_RE.search(norm) and _BUILD_VERB_RE.search(norm))


def can_use_workspace_share(work_dir, git_enabled=False, git_root=None):
    """0ms pre-check detecting whether workspace='share' is supported in work_dir."""
    mod = load_sibling_module("foxswarm_fastpath")
    fn = getattr(mod, "can_use_workspace_share", None) if mod is not None else None
    if callable(fn):
        return fn(work_dir, git_enabled=git_enabled, git_root=git_root)
    if not git_enabled or not work_dir or not os.path.isdir(work_dir):
        return False, "not_git_repo"
    root = git_root or work_dir
    if not os.path.exists(os.path.join(root, ".git")):
        return False, "missing_git_dir"
    return True, "ok"


def resolve_direct_disjoint_write(
    apply_to_workspace,
    is_parallel_builders,
    disjoint_check,
    git_enabled,
    nongit_backup_ready,
):
    """Resolve whether parallel builders can safely write directly to disjoint owned_scope files."""
    mod = load_sibling_module("foxswarm_fastpath")
    fn = getattr(mod, "resolve_direct_disjoint_write", None) if mod is not None else None
    if callable(fn):
        return fn(
            apply_to_workspace,
            is_parallel_builders,
            disjoint_check,
            git_enabled,
            nongit_backup_ready,
        )
    if not apply_to_workspace:
        return False, "readonly_run"
    if not is_parallel_builders:
        return False, "not_parallel_builders"
    if not (isinstance(disjoint_check, dict) and disjoint_check.get("disjoint")):
        return False, str((disjoint_check or {}).get("reason") or "scopes_not_disjoint")
    if not (git_enabled or nongit_backup_ready):
        return False, "no_safety_backup"
    return True, "ok"


def resolve_execution_mode(
    raw_task,
    studio_blend,
    apply_to_workspace,
    competitors_count,
    git_enabled=False,
    requested_mode="auto",
    director_mode=None,
    disjoint_scopes=False,
    work_dir=None,
    git_root=None,
):
    """Deterministic Stage 2 planner returning mode, effective_workspace, and reason."""
    req = str(requested_mode or "auto").strip().lower()
    if req not in ("auto", "compete", "parallel_builders", "focused"):
        req = "auto"
    dir_m = str(director_mode or "").strip().lower()
    if dir_m not in ("compete", "parallel_builders", "focused"):
        dir_m = None
    try:
        raw_count = int(competitors_count)
    except (TypeError, ValueError):
        raw_count = None
    count = max(1, raw_count) if raw_count is not None else 2
    can_apply = bool(apply_to_workspace)
    is_git = bool(git_enabled)
    has_disjoint = bool(disjoint_scopes)

    if req == "focused":
        mode, reason = "focused", "explicit_focused"
    elif req == "compete":
        mode, reason = "compete", "explicit_compete"
    elif req == "parallel_builders":
        mode = "parallel_builders"
        reason = "explicit_parallel_builders" if is_git else "explicit_parallel_builders_nongit_fallback"
    elif raw_count == 1:
        mode, reason = "focused", "auto_single_track_focused"
    elif not can_apply:
        mode, reason = "compete", "auto_readonly_compete"
    elif count >= 8:
        mode = "parallel_builders"
        reason = "auto_large_squad" if is_git else "auto_large_squad_nongit_fallback"
    elif dir_m == "parallel_builders":
        mode = "parallel_builders"
        reason = "auto_director_parallel_builders" if is_git else "auto_director_parallel_builders_nongit_fallback"
    elif dir_m == "compete":
        mode, reason = "compete", "auto_director_compete"
    elif _has_multimodule_build_signal(raw_task, studio_blend):
        mode = "parallel_builders"
        reason = "auto_multimodule_signal" if is_git else "auto_multimodule_signal_nongit_fallback"
    else:
        mode, reason = "compete", "auto_default_compete"

    share_check_reason = ""
    if mode == "parallel_builders" and can_apply and has_disjoint:
        effective_workspace = "inherit"
        reason = f"{reason}_direct_disjoint"
    elif mode == "parallel_builders" and is_git:
        if work_dir is not None:
            can_share, share_check_reason = can_use_workspace_share(
                work_dir, git_enabled=is_git, git_root=git_root
            )
            if can_share:
                effective_workspace = "share"
            else:
                effective_workspace = "inherit"
                reason = f"{reason}_share_unavailable"
        else:
            effective_workspace = "share"
    else:
        effective_workspace = "inherit"
    res = {"mode": mode, "effective_workspace": effective_workspace, "reason": reason}
    if share_check_reason:
        res["share_check_reason"] = share_check_reason
    return res


def resolve_group_synthesis_threshold(direct_disjoint_write=False):
    """Return candidate count threshold before spawning Stage 2 intermediate Group Integrators/Synthesizers."""
    env_raw = os.environ.get("FOXSWARM_GROUP_SYNTH_THRESHOLD", "").strip()
    if env_raw:
        try:
            val = int(env_raw)
            if val >= 2:
                return val
        except ValueError:
            pass
    return 10 if direct_disjoint_write else 6


# ---------------------------------------------------------------------------
# TEXT HYGIENE & NORMALIZATION
# ---------------------------------------------------------------------------
def strip_long_dashes(text):
    """Replace forbidden em-dashes and en-dashes with standard short hyphens."""
    if text is None:
        return ""
    return str(text).replace("\u2014", "-").replace("\u2013", "-")


def detect_long_dashes(text):
    """Return count and sample snippets of any em-dash or en-dash in text."""
    if not text:
        return {"found": False, "count": 0, "samples": []}
    s = str(text)
    matches = [m.start() for m in re.finditer(r"[\u2014\u2013]", s)]
    samples = []
    for idx in matches[:3]:
        start = max(0, idx - 20)
        end = min(len(s), idx + 21)
        samples.append(s[start:end].replace("\n", " "))
    return {"found": len(matches) > 0, "count": len(matches), "samples": samples}


def sanitize_payload_dashes(obj):
    """Recursively strip em-dashes and en-dashes from strings inside nested JSON objects."""
    if isinstance(obj, str):
        return strip_long_dashes(obj)
    if isinstance(obj, list):
        return [sanitize_payload_dashes(x) for x in obj]
    if isinstance(obj, dict):
        return {k: sanitize_payload_dashes(v) for k, v in obj.items()}
    return obj


def normalize_text(text):
    """Accent-folded lowercase string for deterministic keyword matching."""
    if not text:
        return ""
    decomposed = unicodedata.normalize("NFKD", str(text).replace("\u2019", "'"))
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return stripped.lower()


@functools.lru_cache(maxsize=512)
def _compile_keyword_pattern(normalized_kw):
    return re.compile(r"(?<![a-z0-9])" + re.escape(normalized_kw) + r"(?![a-z0-9])")


def keyword_matches_text(keyword, normalized_text):
    """Word-boundary match preventing false substring hits (e.g. 'ui' inside 'suite')."""
    # French elisions: "s'ouvre" and "s ouvre" are the same words.
    kw = normalize_text(keyword).replace("'", " ").strip()
    normalized_text = (normalized_text or "").replace("'", " ")
    if not kw or kw not in normalized_text:
        return False
    return _compile_keyword_pattern(kw).search(normalized_text) is not None


_FAKE_NONE_EXACT = frozenset({
    "0", "none", "aucun", "aucune", "rien", "ras", "n/a", "na", "null", "false",
})
_FAKE_NONE_PREFIX_RE = re.compile(
    r"^(?:"
    r"(?:aucun|aucune|pas de blocage|no blocking|no anti-pattern|no issues)(?:$|[^a-z0-9])"
    r"|(?:none|n/a|na|ras|rien)(?:\s*[:.,;(-]|$|\s+(?:found|detected|observed|identified|applicable|to\s+report|a\s+signaler|trouve\w*|detecte\w*)\b)"
    r"|(?:zero|0)\s+(?:blocking|blockers?|issues?|defects?|errors?|anti-patterns?|problems?|problemes?|blocages?|defauts?)\b"
    r")"
)


def clean_issue_list(items):
    """Strip empty or fake 'Aucun'/'None' strings and deduplicate while preserving order."""
    cleaned = []
    seen = set()
    for raw in items or []:
        s = strip_long_dashes(str(raw)).strip()
        if not s:
            continue
        low = normalize_text(s)
        if low in _FAKE_NONE_EXACT:
            continue
        if _FAKE_NONE_PREFIX_RE.match(low):
            continue
        key = low
        if key not in seen:
            seen.add(key)
            cleaned.append(s)
    return cleaned


def _dedupe_str_list(items):
    out = []
    seen = set()
    for item in items:
        s = str(item).strip()
        if not s:
            continue
        key = s.lower()
        if key not in seen:
            seen.add(key)
            out.append(s)
    return out


# ---------------------------------------------------------------------------
# STUDIO PROFILES: LOADING, VALIDATION, AUTO-DETECTION & HYBRID BLENDING
# ---------------------------------------------------------------------------
def load_studio_profiles(path=STUDIO_PROFILES_PATH):
    """Load and validate studio_profiles.json deterministically."""
    if not os.path.exists(path):
        raise FileNotFoundError(f"Studio profiles file not found: {path}")
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    errors = validate_studio_profiles(data)
    if errors:
        raise ValueError("Invalid studio_profiles.json: " + "; ".join(errors))
    return data


def validate_studio_profiles(data):
    """Return a list of schema validation error strings (empty list means valid)."""
    errors = []
    if not isinstance(data, dict):
        return ["Root object must be a dict."]
    if not data.get("schema_version"):
        errors.append("Missing schema_version.")
    studios = data.get("studios")
    if not isinstance(studios, dict):
        return ["Missing or invalid 'studios' object."]

    for req_id in REQUIRED_STUDIO_IDS:
        if req_id not in studios:
            errors.append(f"Missing required studio profile: {req_id}")

    for sid, profile in studios.items():
        if not isinstance(profile, dict):
            errors.append(f"Studio '{sid}' must be a dict.")
            continue
        for field in REQUIRED_STUDIO_FIELDS:
            if field not in profile:
                errors.append(f"Studio '{sid}' missing required field '{field}'.")
        if profile.get("id") != sid:
            errors.append(f"Studio '{sid}' id mismatch: {profile.get('id')!r}.")
        if profile.get("local_ram_profile") not in RAM_RANK:
            errors.append(f"Studio '{sid}' invalid local_ram_profile: {profile.get('local_ram_profile')!r}.")
        dk = profile.get("detection_keywords")
        if not isinstance(dk, dict) or not isinstance(dk.get("high_weight"), list) or not isinstance(dk.get("standard"), list):
            errors.append(f"Studio '{sid}' detection_keywords must have 'high_weight' and 'standard' lists.")
        ws = profile.get("workspace_signals")
        if not isinstance(ws, dict):
            errors.append(f"Studio '{sid}' workspace_signals must be a dict.")
        rubric = profile.get("world_benchmark_rubric")
        if not isinstance(rubric, dict) or not rubric.get("97_to_100_world_class"):
            errors.append(f"Studio '{sid}' world_benchmark_rubric missing '97_to_100_world_class'.")
        if not isinstance(profile.get("hard_quality_gates"), list) or not profile["hard_quality_gates"]:
            errors.append(f"Studio '{sid}' hard_quality_gates must be a non-empty list.")
        if not isinstance(profile.get("anti_patterns_instant_reject"), list) or not profile["anti_patterns_instant_reject"]:
            errors.append(f"Studio '{sid}' anti_patterns_instant_reject must be a non-empty list.")

    return errors


def _inspect_native_project_types(work_dir, folders, rel_paths):
    """Return platform evidence from bounded build metadata, not generic language files."""
    kinds = set()
    root = os.path.realpath(work_dir)

    def project_file(relative):
        full = os.path.realpath(os.path.join(root, relative))
        try:
            if os.path.commonpath((root, full)) != root or not os.path.isfile(full):
                return None
        except ValueError:
            return None
        return full

    def read_metadata(relative):
        full = project_file(relative)
        if not full:
            return ""
        try:
            with open(full, "r", encoding="utf-8", errors="ignore") as file:
                return file.read(128 * 1024)
        except OSError:
            return ""

    # Android modules can use version-catalog plugin aliases, so a manifest is
    # independent corroboration even when the build file has no literal plugin ID.
    module_dirs = [""] + sorted(f for f in folders if "/" not in f and f not in SKIP_SCAN_DIRS)[:200]
    for module in module_dirs:
        manifest = os.path.join(module, "src/main/AndroidManifest.xml")
        if project_file(manifest):
            kinds.add("android")
            break
    android_plugin = re.compile(r"""(?:\bid\s*\(?\s*|\bapply\s+plugin:\s*)['"]com\.android\.(?:application|library|test|dynamic-feature)['"]""")
    gradle_files = sorted(
        path for path in rel_paths
        if path.rsplit("/", 1)[-1] in ("build.gradle", "build.gradle.kts")
    )[:32]
    for relative in gradle_files:
        if android_plugin.search(read_metadata(relative)):
            kinds.add("android")
            break

    # Xcode bundles also support macOS and other Apple targets. Require an
    # iPhone/iPad platform marker in the project metadata, not just the bundle
    # suffix or a .swift source file. Only shallow discovered projects are read.
    ios_settings = re.compile(
        r"\b(?:IPHONEOS_DEPLOYMENT_TARGET\s*=|SDKROOT\s*=\s*\"?iphone(?:os|simulator)\b|SUPPORTED_PLATFORMS\s*=\s*[^;]*\biphone(?:os|simulator)\b)",
        re.IGNORECASE,
    )
    xcode_projects = sorted(f for f in folders if f.lower().endswith(".xcodeproj"))[:32]
    for directory in xcode_projects:
        if ios_settings.search(read_metadata(directory + "/project.pbxproj")):
            kinds.add("ios")
            break
    if re.search(r"""\bplatform\s+:ios\b""", read_metadata("Podfile")):
        kinds.add("ios")
    return kinds


def inspect_workspace_facts(work_dir):
    """Inspect top-level and 1-level nested workspace files, extensions, and package deps."""
    facts = {
        "exists": False,
        "entries": set(),
        "rel_paths": set(),
        "folders": set(),
        "extensions": set(),
        "package_json_deps": set(),
        "pyproject_text": "",
        "native_project_types": set(),
    }
    if not work_dir or not os.path.isdir(work_dir):
        return facts

    facts["exists"] = True
    try:
        top_entries = os.listdir(work_dir)
    except OSError:
        return facts

    for name in top_entries:
        facts["entries"].add(name)
        facts["rel_paths"].add(name)
        full = os.path.join(work_dir, name)
        if os.path.isdir(full):
            facts["folders"].add(name)
            if name in SKIP_SCAN_DIRS:
                continue
            try:
                sub_entries = os.listdir(full)[:200]
            except OSError:
                sub_entries = []
            for sub in sub_entries:
                rel = f"{name}/{sub}"
                facts["rel_paths"].add(rel)
                sub_full = os.path.join(full, sub)
                if os.path.isdir(sub_full):
                    facts["folders"].add(rel)
                else:
                    _, ext = os.path.splitext(sub)
                    if ext:
                        facts["extensions"].add(ext.lower())
        else:
            _, ext = os.path.splitext(name)
            if ext:
                facts["extensions"].add(ext.lower())

    pkg_path = os.path.join(work_dir, "package.json")
    if os.path.isfile(pkg_path):
        try:
            with open(pkg_path, "r", encoding="utf-8", errors="ignore") as f:
                pkg = json.load(f)
            for section in ("dependencies", "devDependencies", "peerDependencies"):
                deps = pkg.get(section)
                if isinstance(deps, dict):
                    facts["package_json_deps"].update(k.lower() for k in deps)
        except Exception:
            pass

    py_chunks = []
    for fname in ("pyproject.toml", "requirements.txt"):
        fpath = os.path.join(work_dir, fname)
        if os.path.isfile(fpath):
            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                    py_chunks.append(f.read()[:16000])
            except OSError:
                pass
    facts["pyproject_text"] = normalize_text("\n".join(py_chunks))
    facts["native_project_types"] = _inspect_native_project_types(
        work_dir, facts["folders"], facts["rel_paths"]
    )
    return facts


_YAML_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$")
_YAML_BLOCK_MARKERS = frozenset({">", ">-", ">+", "|", "|-", "|+"})


def _parse_skill_frontmatter(raw_text):
    """Pure-Python YAML frontmatter parser for SKILL.md (name + description, zero external deps)."""
    txt = str(raw_text or "").lstrip("\ufeff")
    if not txt.startswith("---"):
        return {"name": "", "description": ""}
    lines = txt.splitlines()
    end_idx = next((i for i in range(1, len(lines)) if lines[i].strip() in ("---", "...")), -1)
    if end_idx == -1:
        return {"name": "", "description": ""}
    meta = {}
    i = 1
    while i < end_idx:
        ln = lines[i]
        if not ln.strip() or ln[:1].isspace():
            i += 1
            continue
        m = _YAML_KEY_RE.match(ln)
        if not m:
            i += 1
            continue
        key, val = m.group(1).strip().lower(), m.group(2).strip()
        if key in ("name", "description"):
            if val in _YAML_BLOCK_MARKERS or val == "":
                buf = []
                i += 1
                while i < end_idx:
                    sub = lines[i]
                    if sub.strip() == "":
                        buf.append("")
                        i += 1
                    elif sub[:1].isspace():
                        buf.append(sub.strip())
                        i += 1
                    else:
                        break
                val = " ".join(x for x in buf if x)
            else:
                i += 1
                while i < end_idx and lines[i][:1].isspace() and lines[i].strip():
                    val = f"{val} {lines[i].strip()}"
                    i += 1
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            meta[key] = strip_long_dashes(re.sub(r"\s+", " ", val).strip())
        else:
            i += 1
    return {"name": meta.get("name", ""), "description": meta.get("description", "")[:220]}


_PLUGIN_MANIFEST_RELPATHS = (
    "plugin.json",
    os.path.join(".antigravity-plugin", "plugin.json"),
    os.path.join(".gemini-plugin", "plugin.json"),
    os.path.join(".claude-plugin", "plugin.json"),
)


def _read_plugin_manifest(plugin_dir):
    for rel in _PLUGIN_MANIFEST_RELPATHS:
        cand = os.path.join(plugin_dir, rel)
        if os.path.isfile(cand):
            data = _read_json_safe(cand)
            if isinstance(data, dict):
                return data
    return {}


def _load_plugin_enablement_overrides(config_root=None, plugins_dir=None):
    """Read boolean plugin enable/disable overrides from config.json (best-effort, zero secrets exposed)."""
    if config_root is not None:
        cfg_root = config_root
    elif plugins_dir is not None:
        cfg_root = os.path.dirname(os.path.abspath(plugins_dir)) if plugins_dir else ""
    else:
        cfg_root = os.path.join(_GEMINI_DIR, "config")
    if not cfg_root:
        return {}
    data = _read_json_safe(os.path.join(cfg_root, "config.json"))
    if not isinstance(data, dict):
        return {}
    overrides = {}
    raw_plugins = data.get("plugins")
    if isinstance(raw_plugins, dict):
        for pname, cfg in raw_plugins.items():
            key = str(pname or "").strip()
            if not key:
                continue
            if isinstance(cfg, bool):
                overrides[key] = cfg
            elif isinstance(cfg, dict):
                if "enabled" in cfg and isinstance(cfg["enabled"], bool):
                    overrides[key] = cfg["enabled"]
                elif "disabled" in cfg and isinstance(cfg["disabled"], bool):
                    overrides[key] = not cfg["disabled"]
    raw_disabled = data.get("disabledPlugins") or data.get("disabled_plugins")
    if isinstance(raw_disabled, list):
        for item in raw_disabled:
            key = str(item or "").strip()
            if key and key not in overrides:
                overrides[key] = False
    return overrides


def _is_plugin_disabled(plugin_dir, overrides=None, manifest=None):
    pname = os.path.basename(os.path.normpath(plugin_dir))
    if isinstance(overrides, dict) and overrides:
        if pname in overrides:
            return not bool(overrides[pname])
        low_p = pname.lower()
        for k, v in overrides.items():
            if str(k).lower() == low_p:
                return not bool(v)
    if pname.endswith(".disabled") or os.path.isfile(os.path.join(plugin_dir, ".disabled")):
        return True
    data = manifest if isinstance(manifest, dict) else _read_plugin_manifest(plugin_dir)
    if isinstance(data, dict) and (data.get("disabled") is True or data.get("enabled") is False):
        return True
    return False


_SELF_EXCLUDED_SKILLS = frozenset({"max-quality-arena", "foxswarm"})


def discover_installed_skills(
    work_dir=None,
    extra_roots=None,
    plugins_dir=None,
    global_skills_dir=None,
    config_root=None,
    _plugin_overrides=None,
    _plugin_manifests=None,
):
    """
    Dynamically scan ALL installed SKILL.md files with Antigravity precedence:
    Project-local (.agents/skills, .agent/skills, .gemini/skills) > Plugin skills > Global skills.
    """
    skills = {}
    seen_roots = set()

    def _scan_root(root_dir, scope, source):
        if not root_dir or not os.path.isdir(root_dir):
            return
        real = os.path.normcase(os.path.realpath(root_dir))
        if real in seen_roots:
            return
        seen_roots.add(real)
        try:
            with os.scandir(root_dir) as it:
                entries = sorted((e.name, e.path) for e in it if e.is_dir(follow_symlinks=True))
        except OSError:
            return
        for folder, sdir in entries:
            smd = os.path.join(sdir, "SKILL.md")
            if not os.path.isfile(smd):
                if os.name == "nt":
                    continue
                smd = os.path.join(sdir, "skill.md")
                if not os.path.isfile(smd):
                    continue
            try:
                with open(smd, "r", encoding="utf-8", errors="ignore") as f:
                    head = f.read(4096)
            except OSError:
                continue
            fm = _parse_skill_frontmatter(head)
            cname = fm["name"] or folder
            if cname.lower() in _SELF_EXCLUDED_SKILLS or folder.lower() in _SELF_EXCLUDED_SKILLS:
                continue
            skills[cname.lower()] = {
                "name": cname,
                "folder": folder,
                "description": fm["description"] or "Installed skill",
                "path": smd,
                "scope": scope,
                "source": source,
            }

    # 1. Global skills (lowest precedence)
    if global_skills_dir is not None:
        g_roots = [global_skills_dir] if global_skills_dir else []
    else:
        g_roots = [os.path.join(_GEMINI_DIR, "config", "skills"), SKILLS_ROOT]
    for root in g_roots + list(extra_roots or []):
        _scan_root(root, "global", "global")

    # 2. Plugin skills (override global on collision; honor config.json and manifest disablement)
    p_dir = PLUGINS_DIR_PATH if plugins_dir is None else plugins_dir
    plugin_overrides = (
        _plugin_overrides
        if isinstance(_plugin_overrides, dict)
        else _load_plugin_enablement_overrides(config_root=config_root, plugins_dir=p_dir)
    )
    if p_dir and os.path.isdir(p_dir):
        try:
            for pname in sorted(os.listdir(p_dir)):
                pdir = os.path.join(p_dir, pname)
                if not os.path.isdir(pdir):
                    continue
                if isinstance(_plugin_manifests, dict):
                    if pdir not in _plugin_manifests:
                        _plugin_manifests[pdir] = _read_plugin_manifest(pdir)
                    pjson = _plugin_manifests[pdir]
                else:
                    pjson = _read_plugin_manifest(pdir)
                if not _is_plugin_disabled(pdir, overrides=plugin_overrides, manifest=pjson):
                    _scan_root(os.path.join(pdir, "skills"), "plugin", f"plugin:{pname}")
        except OSError:
            pass

    # 3. Project-local skills (highest precedence)
    if work_dir and os.path.isdir(work_dir):
        _scan_root(os.path.join(work_dir, ".gemini", "skills"), "project", "project:.gemini")
        _scan_root(os.path.join(work_dir, ".agent", "skills"), "project", "project:.agent")
        _scan_root(os.path.join(work_dir, ".agents", "skills"), "project", "project:.agents")

    return skills


def resolve_skill_paths_for_prompt(skill_names, discovered_skills=None):
    """Map skill identifiers to exact discovered SKILL.md paths for Stage 1 Director reading."""
    disc = discovered_skills if isinstance(discovered_skills, dict) else {}
    by_folder = {}
    for rec in disc.values():
        if isinstance(rec, dict) and rec.get("folder"):
            by_folder[str(rec["folder"]).strip().lower()] = rec
    out = []
    for sk in skill_names or []:
        s = strip_long_dashes(str(sk or "").strip())
        if not s:
            continue
        low = s.lower()
        rec = disc.get(low) or by_folder.get(low)
        if isinstance(rec, dict) and rec.get("path"):
            out.append(f"{s}: {rec['path']}")
        else:
            out.append(s)
    return out


def format_discovered_skills_index(skills):
    """Build searchable markdown index lines dynamically from discovered SKILL.md entries."""
    if not skills:
        return ""
    lines = []
    for key in sorted(skills.keys()):
        rec = skills[key]
        name = strip_long_dashes(rec.get("name") or key)
        folder = strip_long_dashes(rec.get("folder") or name)
        scope = rec.get("scope") or "global"
        desc = strip_long_dashes(rec.get("description") or "Installed skill")[:160]
        if folder.lower() != name.lower():
            lines.append(f"- **{folder}** (`{name}`) [{scope}] : {desc}")
        else:
            lines.append(f"- **{name}** [{scope}] : {desc}")
    return "\n".join(lines)


def extract_installed_skill_names(workspace_facts=None, skills_index_text=""):
    """Return normalized installed skill identifiers from workspace_facts or skills index fallback."""
    names = set()
    raw = (workspace_facts or {}).get("installed_skill_names")
    if isinstance(raw, (set, list, tuple, dict)):
        names.update(str(k).strip().lower() for k in raw if str(k).strip())
    if not names and skills_index_text:
        for m in re.finditer(r"(?:\*\*([^*]+)\*\*|`([^`]+)`)", skills_index_text):
            tok = (m.group(1) or m.group(2) or "").strip().lower()
            if tok:
                names.add(tok)
    return names


def _extract_mcp_servers_from_dict(data):
    """Extract enabled MCP server entries from a parsed JSON manifest dict."""
    if not isinstance(data, dict):
        return []
    out = []
    raw_block = None
    for key in ("mcpServers", "mcp_servers", "servers"):
        if key in data:
            raw_block = data[key]
            break
    if isinstance(raw_block, dict):
        for srv_name, cfg in sorted(raw_block.items()):
            s_name = str(srv_name or "").strip()
            if not s_name:
                continue
            if isinstance(cfg, dict) and (cfg.get("disabled") is True or cfg.get("enabled") is False):
                continue
            keep_warm = bool(isinstance(cfg, dict) and cfg.get("keepWarm"))
            out.append((s_name, keep_warm))
        return out
    if isinstance(raw_block, list):
        for entry in raw_block:
            if isinstance(entry, str) and entry.strip():
                out.append((entry.strip(), False))
            elif isinstance(entry, dict):
                if entry.get("disabled") is True or entry.get("enabled") is False:
                    continue
                s_name = str(entry.get("name") or entry.get("id") or entry.get("server") or "").strip()
                if s_name:
                    out.append((s_name, bool(entry.get("keepWarm"))))
        return out
    # Fallback: top-level server map (e.g. .mcp.json mapping server -> {command|url})
    for srv_name, cfg in sorted(data.items()):
        if isinstance(cfg, dict) and any(k in cfg for k in ("command", "url", "serverUrl", "httpUrl")):
            if cfg.get("disabled") is True or cfg.get("enabled") is False:
                continue
            out.append((str(srv_name).strip(), bool(cfg.get("keepWarm"))))
    return out


def _read_json_safe(path):
    if not path or not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            return json.load(f)
    except (OSError, ValueError, TypeError):
        return None


def _safe_plugin_relpath(plugin_dir, rel_target):
    """Resolve a plugin-declared relative path strictly inside plugin_dir (zero traversal)."""
    if not rel_target or not isinstance(rel_target, str):
        return None
    cand = os.path.join(plugin_dir, rel_target)
    try:
        real_base = os.path.realpath(plugin_dir)
        real_cand = os.path.realpath(cand)
        if os.path.commonpath([real_base, real_cand]) != real_base:
            return None
        return real_cand if os.path.isfile(real_cand) else None
    except (OSError, ValueError):
        return None


def discover_installed_mcps(
    config_root=None,
    gateway_registry_path=None,
    plugins_dir=None,
    gateway_cache_path=None,
    _plugin_overrides=None,
    _plugin_manifests=None,
):
    """
    Dynamically discover installed MCP servers from:
    1. ~/.gemini/config/mcp_config.json (best-effort)
    2. Every enabled plugin under ~/.gemini/config/plugins/* (plugin.json + mcp_config.json/.mcp.json)
    3. Optional lazy-gateway registry.json + sibling cache.json collision map (silent skip when absent)
    """
    cfg_root = os.path.join(_GEMINI_DIR, "config") if config_root is None else config_root
    if plugins_dir is not None:
        p_dir = plugins_dir
    elif config_root is not None:
        p_dir = os.path.join(cfg_root, "plugins")
    else:
        p_dir = PLUGINS_DIR_PATH
    gw_path = GATEWAY_REGISTRY_PATH if gateway_registry_path is None else gateway_registry_path
    plugin_overrides = (
        _plugin_overrides
        if isinstance(_plugin_overrides, dict)
        else _load_plugin_enablement_overrides(config_root=cfg_root, plugins_dir=p_dir)
    )

    names = set()
    display = []
    seen_display = set()
    servers = {}

    def _register(srv_name, display_label, source, aliases=None, extra=None):
        s_clean = str(srv_name or "").strip()
        if not s_clean:
            return
        names.add(s_clean)
        for al in aliases or ():
            if al:
                names.add(al)
        if display_label not in seen_display:
            seen_display.add(display_label)
            display.append(display_label)
        rec = servers.setdefault(s_clean, {"name": s_clean, "source": source, "aliases": list(aliases or ())})
        if isinstance(extra, dict):
            rec.update(extra)

    # 1. Direct config mcp_config.json
    if cfg_root:
        cfg_data = _read_json_safe(os.path.join(cfg_root, "mcp_config.json"))
        for srv_name, keep_warm in _extract_mcp_servers_from_dict(cfg_data):
            tag = " [keepWarm]" if keep_warm else ""
            _register(srv_name, f"{srv_name}{tag}", "mcp_config")

    # 2. Installed plugins (dynamic scan of plugin.json, mcp_config.json, .mcp.json)
    if p_dir and os.path.isdir(p_dir):
        try:
            plugin_entries = sorted(os.listdir(p_dir))
        except OSError:
            plugin_entries = []
        for pname in plugin_entries:
            pdir = os.path.join(p_dir, pname)
            if not os.path.isdir(pdir):
                continue
            if isinstance(_plugin_manifests, dict):
                if pdir not in _plugin_manifests:
                    _plugin_manifests[pdir] = _read_plugin_manifest(pdir)
                pjson = _plugin_manifests[pdir]
            else:
                pjson = _read_plugin_manifest(pdir)
            if _is_plugin_disabled(pdir, overrides=plugin_overrides, manifest=pjson):
                continue
            plugin_id = str((pjson.get("name") if isinstance(pjson, dict) else "") or pname).strip()
            found_srvs = []
            if isinstance(pjson, dict):
                raw_ref = pjson.get("mcpServers") or pjson.get("mcp_servers")
                if isinstance(raw_ref, str):
                    safe_target = _safe_plugin_relpath(pdir, raw_ref)
                    if safe_target:
                        found_srvs.extend(_extract_mcp_servers_from_dict(_read_json_safe(safe_target)))
                elif raw_ref is not None:
                    found_srvs.extend(_extract_mcp_servers_from_dict(pjson))
            for rel_cfg in (
                "mcp_config.json",
                "mcp.json",
                ".mcp.json",
                os.path.join(".antigravity-plugin", "mcp_config.json"),
            ):
                cand = os.path.join(pdir, rel_cfg)
                if os.path.isfile(cand):
                    found_srvs.extend(_extract_mcp_servers_from_dict(_read_json_safe(cand)))

            seen_in_plugin = set()
            for srv_key, _kw in found_srvs:
                if srv_key in seen_in_plugin:
                    continue
                seen_in_plugin.add(srv_key)
                namespaced = f"{plugin_id}_{srv_key}" if plugin_id and not srv_key.startswith(f"{plugin_id}_") else srv_key
                label = f"{namespaced} [plugin]" if srv_key.lower() == plugin_id.lower() else f"{srv_key} [plugin:{plugin_id}]"
                _register(srv_key, label, f"plugin:{plugin_id}", aliases=[namespaced] if namespaced != srv_key else [])

    # 3. Optional local lazy-gateway registry.json + sibling cache.json collision resolution
    gw_enabled_names = []
    if gw_path and os.path.isfile(gw_path):
        reg_data = _read_json_safe(gw_path)
        for srv_name, keep_warm in _extract_mcp_servers_from_dict(reg_data):
            gw_enabled_names.append(srv_name)
            tag = " [keepWarm]" if keep_warm else ""
            _register(
                srv_name,
                f"{srv_name}{tag}",
                "gateway_registry",
                extra={"transport_parent": "mcp-gateway"},
            )

    gateway_active = bool(gw_enabled_names)
    gateway_collisions = {}
    gateway_tool_overrides = {}
    if gateway_active:
        cache_path = (
            gateway_cache_path
            if gateway_cache_path is not None
            else os.path.join(os.path.dirname(os.path.abspath(gw_path)), "cache.json")
        )
        cache_data = _read_json_safe(cache_path) if cache_path else None
        cache_servers = cache_data.get("servers") if isinstance(cache_data, dict) else None
        if isinstance(cache_servers, dict):
            raw_tool_owners = {}
            tools_by_server = {}
            for srv_name in sorted(set(gw_enabled_names)):
                sc = cache_servers.get(srv_name)
                if not isinstance(sc, dict):
                    continue
                raw_tools = []
                about = []
                for entry in sc.get("tools") or []:
                    if isinstance(entry, dict):
                        t_name = str(entry.get("name") or "").strip()
                        about.append(str(entry.get("description") or "")[:120])
                    elif isinstance(entry, str):
                        t_name = entry.strip()
                    else:
                        t_name = ""
                    if t_name:
                        raw_tools.append(t_name)
                        owners = raw_tool_owners.setdefault(t_name, [])
                        if srv_name not in owners:
                            owners.append(srv_name)
                tools_by_server[srv_name] = raw_tools
                if isinstance(servers.get(srv_name), dict):
                    servers[srv_name]["about"] = " ".join(about)[:2400]

            for raw_t, owners in sorted(raw_tool_owners.items()):
                if len(owners) > 1:
                    gateway_collisions[raw_t] = list(owners)

            for srv_name, raw_tools in tools_by_server.items():
                colliding_map = {}
                tool_map = {}
                for raw_t in raw_tools:
                    if raw_t in gateway_collisions:
                        prefixed = f"{srv_name}__{raw_t}"
                        colliding_map[raw_t] = prefixed
                        tool_map[raw_t] = prefixed
                    else:
                        tool_map[raw_t] = raw_t
                if colliding_map:
                    gateway_tool_overrides[srv_name] = colliding_map
                srv_rec = servers.get(srv_name)
                if isinstance(srv_rec, dict):
                    srv_rec["transport_parent"] = "mcp-gateway"
                    srv_rec["colliding_tools"] = colliding_map
                    srv_rec["tool_map"] = tool_map

    routing_hint = ""
    if gateway_active:
        sample_pairs = []
        for srv_name in sorted(gateway_tool_overrides.keys()):
            for _raw, pref in sorted(gateway_tool_overrides[srv_name].items()):
                sample_pairs.append(pref)
                if len(sample_pairs) >= 6:
                    break
            if len(sample_pairs) >= 6:
                break
        if sample_pairs:
            routing_hint = (
                "Gateway routing: gateway-backed MCP servers run via mcp-gateway; "
                "use disambiguated '<server>__<tool>' names on colliding tools (e.g. "
                + ", ".join(sample_pairs)
                + ")."
            )
        else:
            routing_hint = (
                "Gateway routing: gateway-backed MCP servers run via mcp-gateway "
                "(shared tool names across servers use '<server>__<tool>')."
            )

    return {
        "names": names,
        "display": display,
        "servers": servers,
        "gateway_active": gateway_active,
        "gateway_collisions": gateway_collisions,
        "gateway_tool_overrides": gateway_tool_overrides,
        "routing_hint": routing_hint,
    }


def _scan_repo_structure(work_dir, max_files=2000, max_depth=4):
    """Single-pass bounded (<100ms) repository scanner (followlinks=False, no file reads of source)."""
    res = {
        "exists": False,
        "source_file_count": 0,
        "is_monorepo": False,
        "packages": [],
        "top_folders": {},
        "entrypoints": [],
        "languages": {},
        "truncated": False,
    }
    if not work_dir or not os.path.isdir(work_dir):
        return res
    res["exists"] = True
    root = os.path.abspath(work_dir)
    try:
        top_set = set(os.listdir(root))
    except OSError:
        return res

    if top_set & {"pnpm-workspace.yaml", "lerna.json", "turbo.json", "nx.json"}:
        res["is_monorepo"] = True
    for manifest, needle in (("package.json", '"workspaces"'), ("Cargo.toml", "[workspace]")):
        mp = os.path.join(root, manifest)
        if manifest in top_set and os.path.isfile(mp):
            try:
                with open(mp, "r", encoding="utf-8", errors="ignore") as f:
                    if needle in f.read(16384):
                        res["is_monorepo"] = True
            except OSError:
                pass
    for pkg_root in ("packages", "apps", "services", "libs", "crates"):
        pdir = os.path.join(root, pkg_root)
        if os.path.isdir(pdir) and not os.path.islink(pdir):
            try:
                subs = [
                    d
                    for d in sorted(os.listdir(pdir))[:30]
                    if os.path.isdir(os.path.join(pdir, d)) and not d.startswith(".")
                ]
            except OSError:
                subs = []
            if len(subs) >= 2:
                res["is_monorepo"] = True
            res["packages"].extend(f"{pkg_root}/{d}" for d in subs[:12])

    scanned = 0
    for dirpath, dirs, files in os.walk(root, topdown=True, followlinks=False):
        rel = os.path.relpath(dirpath, root)
        depth = 0 if rel == "." else rel.count(os.sep) + 1
        dirs[:] = [
            d
            for d in sorted(dirs)
            if d not in _REPO_SKIP_DIRS
            and (not d.startswith(".") or d in (".github", ".agent", ".gemini"))
            and not os.path.islink(os.path.join(dirpath, d))
        ]
        if depth >= max_depth:
            dirs[:] = []
        top_key = "(root)" if rel == "." else rel.split(os.sep, 1)[0]
        for fname in files:
            scanned += 1
            if scanned > max_files:
                res["truncated"] = True
                return res
            rel_file = fname if rel == "." else rel.replace(os.sep, "/") + "/" + fname
            if depth <= 2 and fname in _ENTRYPOINT_NAMES and len(res["entrypoints"]) < 14:
                res["entrypoints"].append(rel_file)
            lang = _SOURCE_LANG_MAP.get(os.path.splitext(fname)[1].lower())
            if lang:
                res["source_file_count"] += 1
                res["languages"][lang] = res["languages"].get(lang, 0) + 1
                res["top_folders"][top_key] = res["top_folders"].get(top_key, 0) + 1
    return res


def _format_repo_structure_map(scan, max_chars=2200):
    if not scan.get("exists") or (scan["source_file_count"] == 0 and not scan["entrypoints"]):
        return ""
    langs = ", ".join(
        f"{k} ({v})" for k, v in sorted(scan["languages"].items(), key=lambda kv: (-kv[1], kv[0]))[:8]
    )
    folders = ", ".join(
        f"{k}/ ({v})" if k != "(root)" else f"(root) ({v})"
        for k, v in sorted(scan["top_folders"].items(), key=lambda kv: (-kv[1], kv[0]))[:10]
    )
    trunc = "+" if scan.get("truncated") else ""
    lines = [f"REPO STRUCTURE MAP ({scan['source_file_count']}{trunc} source files, monorepo={scan['is_monorepo']}):"]
    if langs:
        lines.append(f"- Languages: {langs}")
    if folders:
        lines.append(f"- Top folders: {folders}")
    if scan["packages"]:
        lines.append(f"- Workspace packages: {', '.join(scan['packages'][:10])}")
    if scan["entrypoints"]:
        lines.append(f"- Key entrypoints: {', '.join(scan['entrypoints'][:10])}")
    return strip_long_dashes("\n".join(lines))[:max_chars]


def build_fast_repo_structure_map(work_dir, max_files=2000, max_depth=4, max_chars=2200):
    """Return compact 0-token structural summary (top folders, packages, entrypoints, languages)."""
    return _format_repo_structure_map(_scan_repo_structure(work_dir, max_files=max_files, max_depth=max_depth), max_chars)


def detect_large_repo_and_accelerators(
    work_dir,
    installed_skills=None,
    installed_mcps=None,
    large_repo_threshold=25,
):
    """
    Detect large repos (>=25 source files or monorepo).
    - Emits Graphify/CodeGraph Stage 0/1 directive ONLY when detected among installed tools.
    - Otherwise injects a compact 0-token Python repo structure map into shared_context_block.
    """
    scan = _scan_repo_structure(work_dir)
    is_large = (scan["source_file_count"] >= int(large_repo_threshold)) or bool(scan["is_monorepo"])
    sk = {str(x).strip().lower() for x in (installed_skills or []) if str(x).strip()}
    mcps = {str(x).strip().lower() for x in (installed_mcps or []) if str(x).strip()}
    has_graphify = ("graphify" in sk) or ("graphify" in mcps)
    has_codegraph = ("codegraph" in mcps) or ("codegraph" in sk) or any("codegraph" in m for m in mcps)
    accels = (["codegraph"] if has_codegraph else []) + (["graphify"] if has_graphify else [])

    if not is_large:
        return {
            "is_large_repo": False,
            "source_file_count": scan["source_file_count"],
            "is_monorepo": scan["is_monorepo"],
            "accelerators": accels,
            "mode": "small_repo",
            "directive": "",
            "structure_map": "",
            "context_block": "",
        }
    if accels:
        parts = []
        if has_codegraph:
            parts.append("CodeGraph (codegraph_explore)")
        if has_graphify:
            parts.append("Graphify")
        directive = (
            f"LARGE REPO ACCELERATOR ({scan['source_file_count']} source files): "
            f"Query {' and '.join(parts)} first in Stage 0/1 for instant architectural and dependency mapping."
        )
        return {
            "is_large_repo": True,
            "source_file_count": scan["source_file_count"],
            "is_monorepo": scan["is_monorepo"],
            "accelerators": accels,
            "mode": "accelerator",
            "directive": directive,
            "structure_map": "",
            "context_block": directive + "\n",
        }
    smap = _format_repo_structure_map(scan)
    return {
        "is_large_repo": True,
        "source_file_count": scan["source_file_count"],
        "is_monorepo": scan["is_monorepo"],
        "accelerators": [],
        "mode": "python_map",
        "directive": "",
        "structure_map": smap,
        "context_block": (smap + "\n") if smap else "",
    }


def detect_available_local_binaries():
    """Return set of opportunistic local CLI/Python binaries detected on this machine."""
    found = set()
    for exe in ("ffmpeg", "ffprobe", "blender", "godot", "godot_console", "playwright", "openscad"):
        if shutil.which(exe):
            found.add(exe)
    try:
        if importlib.util.find_spec("playwright") is not None:
            found.add("playwright")
    except Exception:
        pass
    return found


def _python_has_playwright(py_exe):
    if not py_exe or not os.path.isfile(py_exe):
        return False
    try:
        if os.path.normcase(os.path.realpath(py_exe)) == os.path.normcase(os.path.realpath(sys.executable)):
            return importlib.util.find_spec("playwright") is not None
    except Exception:
        pass
    base_dirs = []
    for raw_dir in (
        os.path.dirname(os.path.abspath(py_exe)),
        os.path.dirname(os.path.realpath(py_exe)),
    ):
        if raw_dir and raw_dir not in base_dirs:
            base_dirs.append(raw_dir)
    for py_dir in base_dirs:
        parent_dir = os.path.dirname(py_dir)
        for cand in (
            os.path.join(py_dir, "Lib", "site-packages", "playwright"),
            os.path.join(parent_dir, "Lib", "site-packages", "playwright"),
            os.path.join(parent_dir, "lib", "site-packages", "playwright"),
        ):
            if os.path.isdir(cand):
                return True
        for lib_name in ("lib", "lib64"):
            lib_root = os.path.join(parent_dir, lib_name)
            if not os.path.isdir(lib_root):
                continue
            try:
                sub_entries = os.listdir(lib_root)
            except OSError:
                continue
            for entry in sub_entries:
                if not entry.startswith("python"):
                    continue
                for pkg_dir in ("site-packages", "dist-packages"):
                    if os.path.isdir(os.path.join(lib_root, entry, pkg_dir, "playwright")):
                        return True
    return False


def _resolve_stable_node_exe():
    node_exe = shutil.which("node")
    if node_exe and "fnm_multishells" not in node_exe.lower():
        return node_exe
    fnm_root = os.path.join(_HOME_DIR, "AppData", "Roaming", "fnm", "node-versions")
    if os.path.isdir(fnm_root):
        try:
            vers = sorted(os.listdir(fnm_root), reverse=True)
            for v in vers:
                cand = os.path.join(fnm_root, v, "installation", "node.exe")
                if os.path.isfile(cand):
                    return cand
        except OSError:
            pass
    return node_exe or ""


def detect_local_runtime_paths():
    """Detect exact portable local paths for python (+ playwright flag), node, bun, and ffmpeg without spawning."""
    py_candidates = []
    if sys.executable and os.path.isfile(sys.executable):
        py_candidates.append(sys.executable)
    for name in ("python3", "python"):
        w = shutil.which(name)
        if w and os.path.isfile(w):
            py_candidates.append(w)
    win_py_root = os.path.join(_HOME_DIR, "AppData", "Local", "Programs", "Python")
    if os.path.isdir(win_py_root):
        try:
            for d in sorted(os.listdir(win_py_root), reverse=True):
                cand = os.path.join(win_py_root, d, "python.exe")
                if os.path.isfile(cand):
                    py_candidates.append(cand)
        except OSError:
            pass

    chosen_py = py_candidates[0] if py_candidates else ""
    py_playwright = False
    for cand in py_candidates:
        if _python_has_playwright(cand):
            chosen_py = cand
            py_playwright = True
            break

    return {
        "python": chosen_py,
        "python_playwright": py_playwright,
        "node": _resolve_stable_node_exe(),
        "bun": shutil.which("bun") or "",
        "ffmpeg": shutil.which("ffmpeg") or "",
    }


def format_local_runtimes_line(runtimes, *, include_media=False):
    """Render a compact 1-line summary of pre-detected local runtime paths so agents never waste turns hunting them."""
    if not isinstance(runtimes, dict):
        return ""
    bits = []
    py_p = str(runtimes.get("python") or "").strip()
    if py_p:
        pw_tag = " (playwright=yes)" if runtimes.get("python_playwright") else ""
        bits.append(f"python={py_p}{pw_tag}")
    node_p = str(runtimes.get("node") or "").strip()
    if node_p:
        bits.append(f"node={node_p}")
    if include_media:
        ff_p = str(runtimes.get("ffmpeg") or "").strip()
        if ff_p:
            bits.append(f"ffmpeg={ff_p}")
    if not bits:
        return ""
    return "Local runtimes (use directly, skip hunting): " + ", ".join(bits)


_ECOSYSTEM_TOOL_GATES = (
    ("context7", "Context7", re.compile(r"\bcontext7\b", re.I), frozenset({"context7"}), frozenset({"context7"}), frozenset()),
    ("mobbin", "Mobbin", re.compile(r"\bmobbin\b", re.I), frozenset({"search"}), frozenset({"mobbin"}), frozenset()),
    (
        "60fps",
        "60fps",
        re.compile(r"\b(?:60fps[-_\s]?mcp|60fps_(?:search|get_motion)|library\s+mcp|60fps\s+motion\s+references)\b", re.I),
        frozenset({"motion-reference"}),
        frozenset({"library", "60fps", "60fps-60fps"}),
        frozenset(),
    ),
    ("21st-ui", "21st-ui", re.compile(r"\b(?:21st[-_]?ui|21st[-_]?magic)\b", re.I), frozenset({"21st-ui"}), frozenset({"21st-magic"}), frozenset()),
    ("graphify", "Graphify", re.compile(r"\bgraphify\b", re.I), frozenset({"graphify"}), frozenset({"graphify"}), frozenset()),
    ("codegraph", "CodeGraph", re.compile(r"\bcodegraph(?:_explore)?\b", re.I), frozenset({"codegraph"}), frozenset({"codegraph"}), frozenset()),
    ("elevenlabs", "ElevenLabs", re.compile(r"\belevenlabs\b", re.I), frozenset({"elevenlabs"}), frozenset({"elevenlabs"}), frozenset()),
    ("blender", "Blender", re.compile(r"\bblender(?:\s+mcp)?\b", re.I), frozenset({"blender-mcp"}), frozenset({"blender"}), frozenset({"blender"})),
    ("godot", "Godot", re.compile(r"\bgodot(?:[-_](?:mcp|editor|master))?\b", re.I), frozenset({"godot-master", "godot-gdscript"}), frozenset({"godot-mcp", "godot-editor-mcp"}), frozenset({"godot", "godot_console"})),
    ("canva", "Canva", re.compile(r"\bcanva(?:_canva)?\b", re.I), frozenset({"canva-cli", "canva-agent-guide"}), frozenset({"canva", "canva-canva"}), frozenset()),
    ("cad", "CAD", re.compile(r"\b(?:cad_cad|gemcad|build123d|cadquery|openscad|orcaslicer)\b", re.I), frozenset({"cad", "openscad"}), frozenset({"cad", "cad-cad", "openscad", "orcaslicer"}), frozenset({"openscad"})),
    ("playwright", "Playwright", re.compile(r"\bplaywright\b", re.I), frozenset({"webapp-testing"}), frozenset({"playwright"}), frozenset({"playwright"})),
    ("ffmpeg", "FFmpeg", re.compile(r"\b(?:ffmpeg|ffprobe)(?:[-_]skill)?\b", re.I), frozenset({"ffmpeg-skill"}), frozenset({"ffmpeg-skill"}), frozenset({"ffmpeg", "ffprobe"})),
    ("google-flow", "Google Flow", re.compile(r"\b(?:google[-_\s]flow|gflow_\w+)\b", re.I), frozenset({"google-flow-pomelli"}), frozenset({"google-flow"}), frozenset()),
    ("pomelli", "Pomelli", re.compile(r"\bpomelli(?:_\w+)?\b", re.I), frozenset({"google-flow-pomelli"}), frozenset({"pomelli"}), frozenset()),
    ("figma", "Figma", re.compile(r"\b(?:figma[-_]context[-_]mcp|get_figma_data)\b", re.I), frozenset({"figma"}), frozenset({"figma", "figma-context-mcp", "figma-figma"}), frozenset()),
    ("chrome-devtools", "Chrome DevTools", re.compile(r"\bchrome[-_\s]devtools\b", re.I), frozenset({"chrome-devtools", "a11y-debugging"}), frozenset({"chrome-devtools"}), frozenset()),
    ("awesome-design-md", "awesome-design-md", re.compile(r"\bawesome-design-md\b", re.I), frozenset({"awesome-design-md"}), frozenset(), frozenset()),
    ("sonarqube", "SonarQube", re.compile(r"\bsonarqube\b", re.I), frozenset({"sonar-analyze", "sonar-quality-gate"}), frozenset({"sonarqube", "sonarqube-sonarqube"}), frozenset()),
    ("supabase", "Supabase", re.compile(r"\bsupabase\b", re.I), frozenset({"supabase"}), frozenset({"supabase"}), frozenset()),
)


def _resolve_installed_gate_ids(installed_skills, installed_mcps, available_binaries=None):
    sk = {str(x).strip().lower().replace("_", "-") for x in (installed_skills or []) if str(x).strip()}
    mcps_raw = {str(x).strip().lower() for x in (installed_mcps or []) if str(x).strip()}
    mcps = mcps_raw | {m.replace("_", "-") for m in mcps_raw}
    bins = detect_available_local_binaries() if available_binaries is None else {
        str(b).strip().lower() for b in available_binaries if str(b).strip()
    }
    present = set()
    for tid, _label, _rx, req_sk, req_mcp, req_bin in _ECOSYSTEM_TOOL_GATES:
        if (sk & req_sk) or (mcps & req_mcp) or (bins & req_bin):
            present.add(tid)
    return present


def filter_grounding_checklist_for_ecosystem(
    checklist,
    installed_skills=None,
    installed_mcps=None,
    available_binaries=None,
):
    """Keep only grounding checklist entries whose referenced tools actually exist on this machine."""
    present = _resolve_installed_gate_ids(installed_skills, installed_mcps, available_binaries)
    kept = []
    for raw_item in checklist or []:
        text = strip_long_dashes(str(raw_item or "").strip())
        if not text:
            continue
        mentioned = [tid for tid, _lbl, rx, *_ in _ECOSYSTEM_TOOL_GATES if rx.search(text)]
        if not mentioned or all(tid in present for tid in mentioned):
            kept.append(text)
            continue
        # Clause-level preservation for multi-clause checklist entries separated by ';'
        if ";" in text:
            clauses = [c.strip() for c in text.split(";") if c.strip()]
            ok_clauses = []
            for cl in clauses:
                cl_tools = [tid for tid, _lbl, rx, *_ in _ECOSYSTEM_TOOL_GATES if rx.search(cl)]
                if not cl_tools or all(tid in present for tid in cl_tools):
                    ok_clauses.append(cl)
            if ok_clauses:
                kept.append("; ".join(ok_clauses))
    return _dedupe_str_list(kept)


def format_installed_grounding_tools_hint(
    installed_skills=None,
    installed_mcps=None,
    available_binaries=None,
):
    """Return a concise comma-separated list of ONLY the grounding tools actually installed locally."""
    present = _resolve_installed_gate_ids(installed_skills, installed_mcps, available_binaries)
    labels = [lbl for tid, lbl, *_ in _ECOSYSTEM_TOOL_GATES if tid in present]
    if not labels:
        return "workspace files and project configuration"
    return ", ".join(labels[:10]) + ", or workspace files"


def load_local_ecosystem_context(
    work_dir,
    skills_index_path=SKILLS_INDEX_PATH,
    registry_path=GATEWAY_REGISTRY_PATH,
    config_root=None,
    plugins_dir=None,
    extra_skill_roots=None,
    global_skills_dir=None,
):
    """
    Dynamically discover installed skills (Global + Plugin + Project-local), MCP servers
    (mcp_config.json + plugins + optional lazy-gateway registry), workspace signals, and raw facts.
    Preserves exact 5-tuple return: (skills_index_text, enabled_mcps, signals, facts, enabled_mcp_names).
    """
    cfg_root = os.path.join(_GEMINI_DIR, "config") if config_root is None else config_root
    eff_plugins = plugins_dir if plugins_dir is not None else (os.path.join(cfg_root, "plugins") if config_root is not None else PLUGINS_DIR_PATH)
    shared_overrides = _load_plugin_enablement_overrides(config_root=cfg_root, plugins_dir=eff_plugins)
    shared_manifests = {}
    discovered_skills = discover_installed_skills(
        work_dir=work_dir,
        extra_roots=extra_skill_roots,
        plugins_dir=plugins_dir,
        global_skills_dir=global_skills_dir,
        config_root=config_root,
        _plugin_overrides=shared_overrides,
        _plugin_manifests=shared_manifests,
    )
    skills_index_text = format_discovered_skills_index(discovered_skills)
    if not skills_index_text and skills_index_path and os.path.isfile(skills_index_path):
        try:
            with open(skills_index_path, "r", encoding="utf-8", errors="ignore") as f:
                skills_index_text = f.read()
        except OSError:
            skills_index_text = ""

    mcp_info = discover_installed_mcps(
        config_root=config_root,
        gateway_registry_path=registry_path,
        plugins_dir=plugins_dir,
        _plugin_overrides=shared_overrides,
        _plugin_manifests=shared_manifests,
    )
    enabled_mcps = mcp_info["display"]
    enabled_mcp_names = mcp_info["names"]

    facts = inspect_workspace_facts(work_dir)
    facts["installed_skills"] = discovered_skills
    facts["installed_skill_names"] = (
        {r["name"].lower() for r in discovered_skills.values()}
        | {r["folder"].lower() for r in discovered_skills.values()}
    )
    facts["installed_mcps"] = mcp_info["servers"]
    facts["mcp_gateway_active"] = bool(mcp_info.get("gateway_active"))
    facts["mcp_gateway_collisions"] = dict(mcp_info.get("gateway_collisions") or {})
    facts["mcp_gateway_tool_overrides"] = dict(mcp_info.get("gateway_tool_overrides") or {})
    facts["mcp_routing_hint"] = str(mcp_info.get("routing_hint") or "")

    entries = facts["entries"]
    deps = facts["package_json_deps"]
    signals = []
    if "project.godot" in entries:
        signals.append("Godot project detected (project.godot): apply Godot QA rules")
    if "graphify-out" in entries:
        signals.append("graphify-out/ detected: query Graphify knowledge graph first")
    if "package.json" in entries:
        signals.append("Node/JS/TS project detected (package.json)")
    if "app.json" in entries or "eas.json" in entries or "expo" in deps:
        signals.append("Expo / React Native project detected")
    if "remotion" in deps or "remotion.config.ts" in entries or "remotion.config.mjs" in entries:
        signals.append("Remotion video project detected")
    if "hyperframes" in deps or "hyperframes.config.json" in entries:
        signals.append("HyperFrames video project detected")
    if "three" in deps or "@react-three/fiber" in deps or ".blend" in facts["extensions"]:
        signals.append("3D / Three.js / Blender project detected")
    if "pyproject.toml" in entries or "requirements.txt" in entries:
        signals.append("Python project detected")
    if "manifest.json" in entries:
        signals.append("Browser extension or web manifest detected (manifest.json)")
    if ".git" in entries:
        signals.append("Git repository detected")

    return skills_index_text, enabled_mcps, signals, facts, enabled_mcp_names


def _score_single_studio(profile, norm_task, workspace_facts):
    """Score one studio deterministically from task keywords + bounded workspace signals."""
    dk = profile.get("detection_keywords", {})
    high_hits = [kw for kw in dk.get("high_weight", []) if keyword_matches_text(kw, norm_task)]
    std_hits = [kw for kw in dk.get("standard", []) if keyword_matches_text(kw, norm_task)]
    task_score = round(len(high_hits) * 3.0 + len(std_hits) * 1.5, 2)

    ws = profile.get("workspace_signals", {})
    ws_hits = []
    ws_raw_score = 0.0
    if workspace_facts and workspace_facts.get("exists"):
        rel_paths = workspace_facts.get("rel_paths", set())
        folders = workspace_facts.get("folders", set())
        exts = workspace_facts.get("extensions", set())
        pkg_deps = workspace_facts.get("package_json_deps", set())
        py_text = workspace_facts.get("pyproject_text", "")
        native_types = workspace_facts.get("native_project_types", set())

        for pat in ws.get("files_any", []):
            if any(fnmatch.fnmatch(rp.lower(), pat.lower()) for rp in rel_paths):
                ws_hits.append(f"file:{pat}")
                ws_raw_score += 3.0

        for fld in ws.get("folders_any", []):
            if any(f.lower() == fld.lower() for f in folders):
                ws_hits.append(f"folder:{fld}")
                ws_raw_score += 2.0

        for ext in ws.get("extensions_any", []):
            if ext.lower() in exts:
                ws_hits.append(f"ext:{ext}")
                ws_raw_score += 1.5

        for dep in ws.get("package_json_deps_any", []):
            if dep.lower() in pkg_deps:
                ws_hits.append(f"npm:{dep}")
                ws_raw_score += 2.0

        for kind in ws.get("native_project_types_any", []):
            if kind in native_types:
                ws_hits.append(f"platform:{kind}")
                ws_raw_score += 3.0

        for dep in ws.get("pyproject_deps_any", []):
            if keyword_matches_text(dep, py_text):
                ws_hits.append(f"py:{dep}")
                ws_raw_score += 2.0

    # Cap workspace signal contribution at 6.0 so a repo's stack reinforces without
    # drowning out an explicit cross-domain user prompt (e.g. promo video for a web app).
    ws_score = round(min(6.0, ws_raw_score), 2)
    priority_weight = float(profile.get("priority_weight", 1.0))
    total_score = round((task_score + ws_score) * priority_weight, 2)
    return {
        "total_score": total_score,
        "task_score": task_score,
        "workspace_score": ws_score,
        "high_hits": high_hits,
        "standard_hits": std_hits,
        "workspace_hits": ws_hits,
    }


def _parse_explicit_studios(explicit_studios, available_ids):
    if explicit_studios is None:
        return None
    if isinstance(explicit_studios, str):
        cleaned = explicit_studios.strip()
        if not cleaned or cleaned.lower() == "auto":
            return None
        requested = [x.strip() for x in cleaned.split(",") if x.strip()]
    elif isinstance(explicit_studios, (list, tuple)):
        requested = [str(x).strip() for x in explicit_studios if str(x).strip()]
        if not requested or (len(requested) == 1 and requested[0].lower() == "auto"):
            return None
    else:
        return None

    valid = [s for s in requested if s in available_ids]
    unknown = [s for s in requested if s not in available_ids]
    if unknown:
        raise ValueError(f"Unknown studio id(s): {unknown}. Available: {sorted(available_ids)}")
    return _dedupe_str_list(valid)


def _compute_blend_weights(active_ids):
    n = len(active_ids)
    if n == 0:
        return {}
    if n == 1:
        return {active_ids[0]: 1.0}
    if n == 2:
        return {active_ids[0]: 0.6, active_ids[1]: 0.4}
    if n == 3:
        return {active_ids[0]: 0.5, active_ids[1]: 0.25, active_ids[2]: 0.25}
    even = round(1.0 / n, 3)
    weights = {sid: even for sid in active_ids}
    weights[active_ids[0]] = round(1.0 - even * (n - 1), 3)
    return weights


def detect_and_blend_studios(
    task,
    work_dir,
    profiles_data,
    enabled_mcp_names=None,
    explicit_studios=None,
    workspace_facts=None,
    max_mandatory_skills=14,
    installed_skill_names=None,
    available_binaries=None,
):
    """
    Deterministically detect 1..3 matching studios (or honor explicit override) and merge
    their installed skills, installed MCP servers, grounding checklists, quality gates,
    rubrics, and anti-patterns.
    """
    studios_map = profiles_data["studios"]
    global_invariants = profiles_data.get("global_invariants", {})
    scoped_exclusions = global_invariants.get("scoped_exclusions", {})
    norm_task = normalize_text(task)
    facts = workspace_facts if workspace_facts is not None else inspect_workspace_facts(work_dir)
    has_godot_project = bool(facts.get("exists") and "project.godot" in facts.get("entries", set()))
    godot_active = has_godot_project or any(
        keyword_matches_text(k, norm_task) for k in ("godot", "gdscript", "tscn", "tres", "gdshader")
    )

    if installed_skill_names is not None:
        installed_set = {str(s).strip().lower() for s in installed_skill_names if str(s).strip()}
    elif isinstance(facts.get("installed_skill_names"), (set, list, tuple)):
        installed_set = {str(s).strip().lower() for s in facts["installed_skill_names"] if str(s).strip()}
    else:
        disc = discover_installed_skills(work_dir=work_dir)
        installed_set = (
            {r["name"].lower() for r in disc.values()}
            | {r["folder"].lower() for r in disc.values()}
        )

    mcp_lookup = None
    if enabled_mcp_names is not None:
        mcp_lookup = {str(m).strip().lower(): str(m).strip() for m in enabled_mcp_names if str(m).strip()}

    scores_by_studio = {}
    for sid, profile in studios_map.items():
        if sid == "general":
            continue
        scores_by_studio[sid] = _score_single_studio(profile, norm_task, facts)

    explicit = _parse_explicit_studios(explicit_studios, set(studios_map.keys()))
    if explicit:
        active_ids = explicit
        selection_mode = "explicit"
    else:
        ranked = sorted(
            scores_by_studio.items(),
            key=lambda kv: (kv[1]["total_score"], kv[1]["task_score"], kv[0]),
            reverse=True,
        )
        mobile_info = scores_by_studio.get("mobile_native")
        if mobile_info:
            explicit_web = any(keyword_matches_text(word, norm_task) for word in (
                "web page", "web app", "web application", "website", "web site", "web ui",
                "web frontend", "react web", "react frontend",
                "browser", "next.js", "nextjs", "shadcn", "html",
                "landing page", "webapp", "pwa", "site web", "application web",
                "vue", "svelte", "react-dom",
            ))
            backend_intent = any(keyword_matches_text(word, norm_task) for word in (
                "backend", "database", "api", "server", "dependencies",
            ))
            native_ui_in_workspace = (
                mobile_info["workspace_score"] >= 3.0
                and not backend_intent
                and any(keyword_matches_text(word, norm_task) for word in (
                    "screen", "login flow", "onboarding flow", "interface",
                    "ui", "layout", "button", "navigation",
                ))
                and not explicit_web
            )
            # Shared React/TSX/UI words are not sufficient to require browser-only
            # gates for a native-only request. Keep explicit cross-platform work mixed.
            native_task = bool(mobile_info["high_hits"]) or (
                mobile_info["task_score"] >= 3.0
                and any(hit in {"xcode", "android studio", "native build", "eas dev client", "reanimated"}
                        for hit in mobile_info["standard_hits"])
            )
            if (native_task or native_ui_in_workspace) and not explicit_web:
                ranked = [item for item in ranked if item[0] != "apps_web_ui"]
            # Workspace affinity alone must not add native visual gates to an
            # explicitly non-native task. A generic UI request in a proven native
            # workspace remains eligible; explicit studio overrides are handled above.
            if (
                mobile_info["task_score"] <= 0.0
                and not native_ui_in_workspace
                and any(sid != "mobile_native" and info["task_score"] >= 3.0 for sid, info in ranked)
            ):
                ranked = [item for item in ranked if item[0] != "mobile_native"]

        # Prevent workspace-only apps_web_ui signals (package.json/css/tsx) from hijacking
        # or polluting a task that explicitly targets another domain with zero apps_web_ui keywords.
        if (
            ranked
            and ranked[0][0] == "apps_web_ui"
            and ranked[0][1]["task_score"] <= 0.0
            and any(sid != "apps_web_ui" and info["task_score"] >= 3.0 for sid, info in ranked[1:])
        ):
            ranked = [item for item in ranked if item[0] != "apps_web_ui"]
        active_ids = []
        if ranked and ranked[0][1]["total_score"] >= 2.0:
            primary_id, primary_info = ranked[0]
            active_ids.append(primary_id)
            primary_score = primary_info["total_score"]
            for sid, info in ranked[1:]:
                if len(active_ids) >= 3:
                    break
                if sid == "apps_web_ui" and info["task_score"] <= 0.0:
                    continue
                if (info["total_score"] >= 3.0 and info["total_score"] >= 0.45 * primary_score) or info["task_score"] >= 6.0:
                    active_ids.append(sid)
        if not active_ids:
            active_ids = ["general"]
            selection_mode = "fallback_general"
        elif len(active_ids) == 1:
            selection_mode = "auto_single"
        else:
            selection_mode = "auto_hybrid"

    blend_weights = _compute_blend_weights(active_ids)

    def _is_excluded_scoped_item(item_name):
        low_item = str(item_name or "").strip().lower()
        required_phrase = scoped_exclusions.get(item_name) or scoped_exclusions.get(low_item)
        if required_phrase and normalize_text(required_phrase) not in norm_task:
            return True
        if low_item == "mandatory-visual-qa" and not has_godot_project:
            return True
        if (low_item.startswith("godot-") or low_item in ("godot-mcp", "godot-editor-mcp")) and not godot_active:
            return True
        return False

    def _resolve_installed_mcp(mcp_entry):
        srv = str(mcp_entry.get("server") or "").strip()
        if not srv or _is_excluded_scoped_item(srv):
            return None
        if mcp_lookup is None:
            return srv
        candidates = [srv] + [str(a).strip() for a in (mcp_entry.get("aliases") or []) if str(a).strip()]
        for cand in candidates:
            hit = mcp_lookup.get(cand.lower())
            if hit:
                return hit
        return None

    installed_mcps_map = facts.get("installed_mcps") if isinstance(facts.get("installed_mcps"), dict) else {}
    installed_mcps_lower = {str(k).lower(): v for k, v in installed_mcps_map.items() if isinstance(v, dict)}

    mandatory_by_studio = {}
    uninstalled_mandatory_skills = []
    merged_situational_skills = {}
    merged_mcps_by_server = {}
    merged_billing_rules = []
    grounding_by_studio = {}
    merged_grounding = []
    merged_gates = []
    seen_gate_ids = set()
    merged_anti_patterns = []
    merged_curated_vocab = []
    benchmark_standards = []
    rubric_by_studio = {}

    worst_ram = "light"
    min_render_concurrency = 4
    needs_grounding_filter = enabled_mcp_names is not None or installed_skill_names is not None
    cached_avail_bins = (
        (detect_available_local_binaries() if available_binaries is None else available_binaries)
        if needs_grounding_filter
        else None
    )

    for sid in active_ids:
        prof = studios_map[sid]
        ram_prof = prof.get("local_ram_profile", "light")
        if RAM_RANK.get(ram_prof, 0) > RAM_RANK.get(worst_ram, 0):
            worst_ram = ram_prof
        rc = int(prof.get("render_concurrency", 2))
        if rc < min_render_concurrency:
            min_render_concurrency = rc

        studio_mandatory = []
        for sk in prof.get("mandatory_local_skills", []):
            if _is_excluded_scoped_item(sk):
                continue
            if sk.lower() in installed_set:
                if sk not in studio_mandatory:
                    studio_mandatory.append(sk)
            elif sk not in uninstalled_mandatory_skills:
                uninstalled_mandatory_skills.append(sk)
        mandatory_by_studio[sid] = studio_mandatory

        for track_name, sk_list in prof.get("situational_local_skills", {}).items():
            filtered = [
                sk
                for sk in sk_list
                if not _is_excluded_scoped_item(sk) and sk.lower() in installed_set
            ]
            if filtered:
                merged_situational_skills[f"{sid}.{track_name}"] = filtered

        for mcp_entry in prof.get("mandatory_mcp_servers", []):
            resolved_srv = _resolve_installed_mcp(mcp_entry)
            if not resolved_srv:
                continue
            srv_meta = installed_mcps_map.get(resolved_srv) or installed_mcps_lower.get(resolved_srv.lower()) or {}
            col_overrides = srv_meta.get("colliding_tools") if isinstance(srv_meta.get("colliding_tools"), dict) else {}
            transport_parent = str(srv_meta.get("transport_parent") or "").strip()
            resolved_tools = [col_overrides.get(t, t) for t in (mcp_entry.get("tools") or [])]
            if resolved_srv not in merged_mcps_by_server:
                entry_obj = {
                    "server": resolved_srv,
                    "when": mcp_entry.get("when", "always"),
                    "tools": _dedupe_str_list(resolved_tools),
                }
                if transport_parent:
                    entry_obj["transport_parent"] = transport_parent
                merged_mcps_by_server[resolved_srv] = entry_obj
            else:
                existing = merged_mcps_by_server[resolved_srv]
                if mcp_entry.get("when") == "always":
                    existing["when"] = "always"
                elif existing["when"] != "always" and mcp_entry.get("when") not in existing["when"]:
                    existing["when"] = f"{existing['when']} | {mcp_entry.get('when')}"
                existing["tools"] = _dedupe_str_list(existing["tools"] + resolved_tools)
                if transport_parent and not existing.get("transport_parent"):
                    existing["transport_parent"] = transport_parent

        merged_billing_rules.extend(prof.get("billing_and_tool_rules", []))
        raw_grounding = list(prof.get("pre_creation_grounding", []))
        if needs_grounding_filter:
            studio_grounding = filter_grounding_checklist_for_ecosystem(
                raw_grounding,
                installed_skills=installed_set,
                installed_mcps=enabled_mcp_names or set(),
                available_binaries=cached_avail_bins,
            )
        else:
            studio_grounding = raw_grounding
        grounding_by_studio[sid] = studio_grounding
        merged_grounding.extend(studio_grounding)

        for gate in prof.get("hard_quality_gates", []):
            gid = gate.get("id", f"{sid}_gate_{len(merged_gates)}")
            if gid not in seen_gate_ids:
                seen_gate_ids.add(gid)
                merged_gates.append({"id": gid, "studio": sid, "check": gate["check"]})

        merged_anti_patterns.extend(prof.get("anti_patterns_instant_reject", []))
        merged_curated_vocab.extend(prof.get("curated_vocabulary", []))

        rub = prof.get("world_benchmark_rubric", {})
        benchmark_standards.extend(rub.get("reference_standards", []))
        rubric_by_studio[sid] = {
            "display_name": prof["display_name"],
            "weight": blend_weights[sid],
            "reference_standards": rub.get("reference_standards", []),
            "97_to_100_world_class": rub.get("97_to_100_world_class", ""),
            "90_to_96_strong": rub.get("90_to_96_strong", ""),
            "80_to_89_solid": rub.get("80_to_89_solid", ""),
            "below_80_reject_or_prototype": rub.get("below_80_reject_or_prototype", ""),
        }

    # Round-robin mandatory skill allocation across active studios so hybrid secondary studios are never starved
    merged_mandatory_skills = []
    seen_mandatory = set()
    per_studio_lists = [mandatory_by_studio.get(sid, []) for sid in active_ids]
    max_studio_sk = max((len(lst) for lst in per_studio_lists), default=0)
    for idx in range(max_studio_sk):
        for lst in per_studio_lists:
            if idx < len(lst):
                sk = lst[idx]
                sk_low = sk.lower()
                if sk_low not in seen_mandatory:
                    seen_mandatory.add(sk_low)
                    merged_mandatory_skills.append(sk)

    # Focused gateway routing hint highlighting disambiguated tools used by active studios
    active_prefixed_tools = []
    gw_backed_active = []
    for m_obj in merged_mcps_by_server.values():
        if m_obj.get("transport_parent") == "mcp-gateway":
            gw_backed_active.append(m_obj["server"])
            for t in m_obj.get("tools") or []:
                if "__" in t and t not in active_prefixed_tools:
                    active_prefixed_tools.append(t)
    if active_prefixed_tools:
        mcp_routing_hint = (
            "Gateway routing: active studio MCPs ("
            + ", ".join(gw_backed_active[:6])
            + ") run via mcp-gateway; call colliding tools as "
            + ", ".join(active_prefixed_tools[:8])
            + "."
        )
    else:
        mcp_routing_hint = str(facts.get("mcp_routing_hint") or "")

    is_hybrid = len(active_ids) >= 2
    if is_hybrid:
        merged_gates.append(
            {
                "id": "cross_studio_coherence",
                "studio": "hybrid",
                "check": (
                    "Cross-Studio Coherence Gate: because this mission blends multiple studios "
                    f"({', '.join(active_ids)}), enforce 100% unified palette, typography, naming, "
                    "specs, and quality bar across every artifact with zero contradiction."
                ),
            }
        )

    capped_mandatory = merged_mandatory_skills[:max_mandatory_skills]
    return {
        "active_studios": active_ids,
        "active_studio_names": [studios_map[sid]["display_name"] for sid in active_ids],
        "selection_mode": selection_mode,
        "is_hybrid": is_hybrid,
        "blend_weights": blend_weights,
        "detection_scores": scores_by_studio,
        "studio_ram_profile": worst_ram,
        "render_concurrency": min_render_concurrency,
        "mandatory_local_skills": capped_mandatory,
        "installed_mandatory_skills": list(capped_mandatory),
        "all_mandatory_local_skills": merged_mandatory_skills,
        "recommended_uninstalled_skills": uninstalled_mandatory_skills,
        "situational_local_skills": merged_situational_skills,
        "mandatory_mcp_servers": list(merged_mcps_by_server.values()),
        "mcp_routing_hint": mcp_routing_hint,
        "billing_and_tool_rules": _dedupe_str_list(merged_billing_rules),
        "pre_creation_grounding_by_studio": grounding_by_studio,
        "pre_creation_grounding": _dedupe_str_list(merged_grounding),
        "hard_quality_gates": merged_gates,
        "world_benchmark_rubric": {
            "blend_weights": blend_weights,
            "reference_standards": _dedupe_str_list(benchmark_standards),
            "by_studio": rubric_by_studio,
        },
        "anti_patterns_instant_reject": _dedupe_str_list(merged_anti_patterns),
        "curated_vocabulary": _dedupe_str_list(merged_curated_vocab),
        "global_invariants": global_invariants,
    }


# ---------------------------------------------------------------------------
# RAM TUNING
# ---------------------------------------------------------------------------
def _parse_macos_vm_stat_gb(vm_stat_output):
    """Parse macOS vm_stat output into available physical RAM in GB (free + inactive + speculative)."""
    if not vm_stat_output:
        return None
    text = str(vm_stat_output)
    m_ps = re.search(r"page size of\s+(\d+)\s+bytes", text, re.I)
    page_size = int(m_ps.group(1)) if m_ps else 4096
    pages = {}
    for ln in text.splitlines():
        if ":" not in ln:
            continue
        label, val = ln.split(":", 1)
        m_num = re.search(r"(\d+)", val)
        if m_num:
            pages[label.strip().lower()] = int(m_num.group(1))
    avail_pages = (
        pages.get("pages free", 0)
        + pages.get("pages inactive", 0)
        + pages.get("pages speculative", 0)
    )
    if avail_pages <= 0:
        return None
    return round((avail_pages * page_size) / (1024 ** 3), 2)


def get_free_ram_gb():
    """Read live available physical RAM in GB across Windows, Linux, and macOS."""
    if os.name == "nt":
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return round(stat.ullAvailPhys / (1024 ** 3), 2)
        except Exception:
            pass
    elif os.path.exists("/proc/meminfo"):
        try:
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for ln in f:
                    if ln.startswith("MemAvailable:"):
                        kb = int(ln.split()[1])
                        return round(kb / (1024 ** 2), 2)
        except Exception:
            pass
    else:
        try:
            vm_out = subprocess.check_output(
                ["vm_stat"],
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=2,
            )
            parsed_gb = _parse_macos_vm_stat_gb(vm_out)
            if parsed_gb is not None:
                return parsed_gb
        except Exception:
            pass
        try:
            out = subprocess.check_output(
                ["sysctl", "-n", "hw.memsize"],
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=2,
            ).strip()
            total_gb = int(out) / (1024 ** 3)
            return round(max(2.0, total_gb * 0.45), 2)
        except Exception:
            pass
    return 6.0


def compute_optimal_wave_size(
    total_competitors,
    heavy_local_work,
    free_ram_gb,
    override=None,
    studio_ram_profile="light",
):
    """
    Unconstrained parallel launch (ZERO RAM throttling, ZERO fixed cap at 12):
    - Launches ALL requested agents (2, 10, 20, 50+) simultaneously in parallel unless an
      explicit `override` wave size was passed by the caller.
    - Context safety for large swarms (> 10 agents) is handled cleanly afterward by
      `partition_synthesis_groups()` (parallel intermediate synthesis in groups of 8-10).
    """
    total = max(1, int(total_competitors))
    if override is not None and str(override).strip() != "":
        try:
            ov = int(override)
            if ov > 0:
                return max(1, min(total, ov))
        except (TypeError, ValueError):
            pass
    try:
        ram = float(free_ram_gb) if free_ram_gb is not None else 6.0
    except (TypeError, ValueError):
        ram = 6.0
    if ram >= 2.0 or total < 20:
        return total
    rank = RAM_RANK.get(str(studio_ram_profile or "light").strip().lower(), 0)
    heavy = bool(heavy_local_work) or rank >= 2
    batch = (8 if heavy else (10 if rank == 1 else 12)) if ram < 1.0 else (12 if heavy else (14 if rank == 1 else 16))
    return max(4, min(total, batch))


def partition_synthesis_groups(items, min_group=8, max_group=10):
    """
    Partition a large list of agent outputs into evenly balanced intermediate synthesis
    groups of 8 to 10 items (so the Lead Synthesizer never gets mid-context truncation).
    Returns [list(items)] directly when len(items) <= max_group (no extra layer needed).
    """
    seq = list(items or [])
    n = len(seq)
    if n == 0:
        return []
    if n <= max_group:
        return [seq]
    # Choose fewest balanced groups where each group has <= max_group items (and avoids tiny leftovers)
    num_groups = (n + max_group - 1) // max_group
    base, rem = divmod(n, num_groups)
    groups = []
    idx = 0
    for g in range(num_groups):
        size = base + (1 if g < rem else 0)
        groups.append(seq[idx : idx + size])
        idx += size
    return groups


def filter_skills_index_for_studios(
    skills_index_text,
    studio_blend,
    task_text="",
    max_entries=44,
):
    """
    Deterministic 2-pass filter shrinking the 250+ skill index by ~82% (zero token waste)
    while keeping 100% of mandatory studio skills and properly flattened situational studio
    skills (ranked by track relevance), plus high-signal task keyword matches.
    """
    if not skills_index_text:
        return ""
    mandatory = {
        s.lower()
        for s in (
            studio_blend.get("all_mandatory_local_skills")
            or studio_blend.get("mandatory_local_skills")
            or []
        )
    }
    task_words = {
        w
        for w in re.findall(r"[a-z0-9]{3,}", normalize_text(task_text))
        if w
        not in (
            "les", "des", "pour", "avec", "dans", "sur", "que", "qui", "une",
            "est", "pas", "plus", "tout", "tous", "the", "and", "for", "with",
        )
    }

    # Properly flatten situational_local_skills whether it is a dict {track: [skills]} or a list
    sit_raw = studio_blend.get("situational_local_skills") or {}
    situational_priority = {}
    if isinstance(sit_raw, dict):
        for track_key, sk_list in sit_raw.items():
            track_norm = normalize_text(str(track_key).replace("_", " ").replace(".", " "))
            track_hit = sum(1 for w in task_words if w in track_norm)
            for sk in sk_list or []:
                sl = str(sk).strip().lower()
                if sl and sl not in mandatory:
                    situational_priority[sl] = max(situational_priority.get(sl, 0), track_hit)
    elif isinstance(sit_raw, (list, tuple, set)):
        for sk in sit_raw:
            sl = str(sk).strip().lower()
            if sl and sl not in mandatory:
                situational_priority[sl] = max(situational_priority.get(sl, 0), 0)

    tier1, tier2, tier3 = [], [], []
    for line in skills_index_text.splitlines():
        stripped = line.strip()
        if not stripped or not (stripped.startswith("- ") or stripped.startswith("|")):
            continue
        matches = re.findall(r"\*\*([^*]+)\*\*|`([^`]+)`", stripped)[:2]
        cand_names = [(a or b or "").strip().lower() for a, b in matches if (a or b or "").strip()]
        if not cand_names or any(n in _SELF_EXCLUDED_SKILLS for n in cand_names):
            continue
        norm_line = normalize_text(stripped)
        kw_score = sum(1 for w in task_words if w in norm_line)
        if any(n in mandatory for n in cand_names):
            tier1.append(stripped)
        elif any(n in situational_priority for n in cand_names):
            best_sit = max((situational_priority[n] for n in cand_names if n in situational_priority), default=0)
            bonus = best_sit * 2 + kw_score + (2 if any(n in task_words for n in cand_names) else 0)
            tier2.append((bonus, stripped))
        else:
            if kw_score >= 2 or (kw_score == 1 and any(n in task_words for n in cand_names)):
                tier3.append((kw_score, stripped))

    tier2.sort(key=lambda x: x[0], reverse=True)
    tier3.sort(key=lambda x: x[0], reverse=True)
    selected = tier1 + [x[1] for x in tier2] + [x[1] for x in tier3]
    deduped = _dedupe_str_list(selected)[:max_entries]
    if not deduped:
        return skills_index_text[:6000]
    header = (
        f"Filtered skills index for studios {studio_blend.get('active_studios', [])} "
        f"({len(deduped)} most relevant skills: {len(tier1)} mandatory, "
        f"{min(len(tier2), max(0, len(deduped) - len(tier1)))} situational)\n"
    )
    return header + "\n".join(deduped)


_EXPLICIT_AGENT_MODIFIERS = (
    r"(?:parallel|paralleles?|concurrent|independent|independants?|"
    r"specialist|specialistes?|autonomous|autonomes?|dedicated|dedies?|"
    r"ai|ia|swarm|foxswarm)"
)
_EXPLICIT_AGENT_COUNT_RE = re.compile(
    r"\b(\d{1,3})(?:\s+(?:" + _EXPLICIT_AGENT_MODIFIERS + r"\s+){1,2}|\s*)"
    r"(?:sub[\s-]?agents?|sous[\s-]?agents?|agents?)\b"
)


def parse_explicit_agent_count(raw_task):
    """Detect explicit N-agent swarm requests (uncapped, ignoring domain nouns like tracks/workers/pistes)."""
    txt = normalize_text(raw_task)
    m = _EXPLICIT_AGENT_COUNT_RE.search(txt)
    if not m:
        return None
    val = int(m.group(1))
    return val if val >= 2 else None


def plan_adaptive_swarm(raw_task, studio_blend, explicit_agents=None, max_wall_minutes=None):
    """
    Zero-tier adaptive FoxSwarm planner (NO rigid eco/fast/studio ceiling):
    - Honors any explicit agent count requested by the user (e.g., 10, 20, 50+ agents)
      and executes them safely in parallel waves with hierarchical compaction.
    - Otherwise picks a strong initial baseline and lets the Director dynamically scale
      up or down to the exact number of specialized roles/tracks the task genuinely requires.
    - Always allows at least 1 automatic self-correction round when Round 1 does not pass,
      while exiting immediately on Round 1 whenever score >= target and blockers == 0.
    """
    user_req_count = None
    if explicit_agents is not None:
        try:
            n = int(explicit_agents)
            if n >= 1:
                user_req_count = n
        except (TypeError, ValueError):
            pass
    if user_req_count is None:
        user_req_count = parse_explicit_agent_count(raw_task)
    wall_budget = None
    if max_wall_minutes is not None:
        try:
            wall_budget = float(max_wall_minutes) if float(max_wall_minutes) > 0.0 else None
        except (TypeError, ValueError):
            wall_budget = None

    norm = normalize_text(raw_task)
    words = norm.split()
    is_hybrid = bool((studio_blend or {}).get("is_hybrid"))
    active_count = len((studio_blend or {}).get("active_studios") or [])
    is_small_tweak = (
        user_req_count is None
        and len(words) <= 32
        and not is_hybrid
        and any(k in norm for k in ("slogan", "logo", "icon", "icone", "button", "bouton", "fix", "corrige", "rename", "tweak", "retouche", "retire", "enleve", "remove"))
    )

    if user_req_count == 1:
        suggested = 1
        judges = 2
        enable_grounding = False
        target_score = 93
        max_rounds = 2
    elif user_req_count is not None:
        suggested = user_req_count
        judges = 2 if user_req_count >= 5 else 1
        enable_grounding = user_req_count >= 4
        target_score = 93 if user_req_count >= 5 else 91
        max_rounds = 2
    elif is_small_tweak:
        suggested = 3
        judges = 1
        enable_grounding = False
        target_score = 91
        max_rounds = 2  # Exits on Round 1 if >= 91 & 0 blockers; allows 1 real fix round if Round 1 fails!
    else:
        suggested = max(5, 4 + active_count)
        judges = 2
        enable_grounding = True
        target_score = 93
        max_rounds = 2

    return {
        "profile": "adaptive",
        "competitors": suggested,
        "explicit_agent_count": user_req_count,
        "allow_director_scaling": user_req_count is None,
        "max_rounds": max_rounds,
        "target_score": target_score,
        "judges_count": judges,
        "enable_grounding": enable_grounding,
        "grounding_model": "flash",
        "max_wall_minutes": wall_budget,
        "estimated_min": "adaptive",
    }


def resolve_speed_profile(raw_task, studio_blend, requested_profile="auto"):
    """
    Backward-compatible profile helper (maps legacy 'fast'/'studio'/'marathon' callers while
    ensuring Round 1 failures ALWAYS get an automatic correction pass).
    """
    prof = (requested_profile or "auto").strip().lower()
    if prof == "marathon":
        prof = "studio"
    if prof == "adaptive":
        return plan_adaptive_swarm(raw_task, studio_blend)
    if prof not in ("fast", "studio"):
        norm = normalize_text(raw_task)
        words = norm.split()
        is_fast_hint = (
            len(words) <= 28
            and not studio_blend.get("is_hybrid")
            and any(k in norm for k in ("slogan", "logo", "icone", "composant", "bouton", "script", "plan", "resume", "corrige", "fix", "prompt", "carte"))
        )
        prof = "fast" if is_fast_hint else "studio"

    presets = {
        "fast": {
            "profile": "fast",
            "competitors": 3,
            "max_rounds": 2,
            "target_score": 91,
            "judges_count": 1,
            "enable_grounding": False,
            "grounding_model": "flash",
            "estimated_min": "3 to 6 min",
        },
        "studio": {
            "profile": "studio",
            "competitors": 5,
            "max_rounds": 2,
            "target_score": 93,
            "judges_count": 2,
            "enable_grounding": True,
            "grounding_model": "flash",
            "estimated_min": "8 to 15 min",
        },
    }
    return dict(presets[prof])


# ---------------------------------------------------------------------------
# CONTEXT-ENGINEERING COMPACTORS & DETERMINISTIC 0-TOKEN PREFLIGHT PROBES
# ---------------------------------------------------------------------------
def compact_candidates_for_synthesis(
    candidates,
    max_chars_per_candidate=14000,
    max_total_chars=65000,
):
    """
    Bound candidate payload size before Synthesis to prevent 500 KB context flooding
    and lost-in-the-middle degradation while preserving key architectural breakthroughs.
    """
    if not candidates:
        return []
    budget_each = max(2500, min(max_chars_per_candidate, max_total_chars // max(1, len(candidates))))
    compacted = []
    for c in candidates:
        if not isinstance(c, dict):
            compacted.append(str(c)[:budget_each])
            continue
        item = dict(c)
        sol = str(item.get("solution") or "")
        if len(sol) > budget_each:
            head_len = int(budget_each * 0.75)
            tail_len = max(400, budget_each - head_len - 80)
            item["solution"] = (
                sol[:head_len]
                + f"\n\n[... {len(sol) - head_len - tail_len} chars compacted to keep synthesis focused ...]\n\n"
                + sol[-tail_len:]
            )
            item["_compacted_from_chars"] = len(sol)
        compacted.append(item)
    return compacted


def format_benchmark_rubric_compact(studio_blend):
    """Build a dense, high-signal world benchmark rubric payload for the Benchmark Judge."""
    rub = studio_blend.get("world_benchmark_rubric") or {}
    by_studio = rub.get("by_studio") or {}
    out = {
        "reference_standards": rub.get("reference_standards") or [],
        "blend_weights": rub.get("blend_weights") or {},
        "studios": {},
    }
    for sid, info in by_studio.items():
        out["studios"][sid] = {
            "display_name": info.get("display_name", sid),
            "weight": info.get("weight", 1.0),
            "97_to_100_world_class": info.get("97_to_100_world_class", ""),
            "90_to_96_strong": info.get("90_to_96_strong", ""),
            "below_80_reject_or_prototype": info.get("below_80_reject_or_prototype", ""),
        }
    return out


_RULE_HOME_RE = re.compile(r'(?:[A-Za-z]:\\Users\\[^\\\s"\'`]+|/(?:Users|home)/[^/\s"\'`]+)')
_GATE_ECHO_RE = re.compile(r"^[A-Za-z0-9 &/+.,()-]{3,58}\s+[Gg]ate(?:\s*\([^)]*\))?\s*:\s*")
_LONG_EG_PAREN_RE = re.compile(r"\((?:e\.g\.|for example|such as)\s+([^)]{38,})\)", re.I)
_RULE_COMPACT_SUBS = (
    (re.compile(r"\s*\((?:\\u2014|\\u2013|\u2014|\u2013)\)"), ""),
    (re.compile(r"\bzero\b", re.I), "0"),
    (re.compile(r"\bvisually inspect(?:ed)? via\b", re.I), "inspect via"),
    (re.compile(r"\bbecause this mission blends multiple studios \([^)]+\),\s*", re.I), ""),
    (re.compile(r"\bwithout prior\b", re.I), "w/o"),
    (re.compile(r"\bwithout\b", re.I), "w/o"),
    (re.compile(r"\binstead of\b", re.I), "not"),
    (re.compile(r"\band/or\b", re.I), "/"),
    (re.compile(r"\bexplicit user confirmation\b", re.I), "user confirmation"),
    (re.compile(r"\bwhen (?:producing|building)\b", re.I), "for"),
    (re.compile(r"\bobserved in the current run\b", re.I), "this run"),
    (re.compile(r"\bacross all touched files\b", re.I), "on touched files"),
    (re.compile(r"\bacross every viewport\b", re.I), "on all viewports"),
    (re.compile(r"\s*\((?:verification-before-completion|systematic-debugging Iron Law violation)\)"), ""),
    (re.compile(r"\bwhere clean decomposition improves clarity\b", re.I), ""),
)


def _trim_eg_paren(match):
    parts = [p.strip() for p in re.split(r",\s*|\s*/\s*", match.group(1)) if p.strip()]
    return f"(e.g. {', '.join(parts[:2])})" if len(parts) > 2 else match.group(0)


_SENTENCE_BOUNDARY_RE = re.compile(r"(?<!\be\.g)(?<!\bi\.e)(?<!\bvs)[.!?](?=\s)")
_KEYFRAMES_EXCLUDED_GATE_IDS = frozenset({"vm_probe_spec", "vm_audio_loudness_and_sync"})
_KEYFRAMES_FFMPEG_MP4_RE = re.compile(
    r"(?:\b(?:ffmpeg|ffprobe)\b[^\n]*(?:\bfinal\s+mp4\b|\bmp4\b|\bebur128\b|\bloudness\b|\bfull\s+(?:mp4|encode|export)\b)"
    r"|\b(?:final\s+mp4|full\s+mp4\s+export)\b[^\n]*(?:\bffmpeg\b|\bffprobe\b|\bloudness\b|\bebur128\b|\blufs\b))",
    re.IGNORECASE,
)
_KEYFRAMES_PROBE_TAIL_RE = re.compile(r"\s+and\s+probe/loudness\s+JSON\s+metrics\.?", re.IGNORECASE)


def truncate_clean_boundary(text, max_chars, suffix="..."):
    """Cut at last sentence boundary (. ! ? newline) >= 60% of max_chars, else whitespace word boundary."""
    s = "" if text is None else str(text)
    if max_chars is None:
        return s
    limit = int(max_chars)
    if limit <= 0:
        return ""
    if len(s) <= limit:
        return s
    suf = "" if suffix is None else str(suffix)
    if limit <= len(suf):
        return s[:limit]
    body_limit = limit - len(suf)
    use_suf_after_punct = bool(suf) and suf not in ("...", "\u2026")
    punct_cap = body_limit if use_suf_after_punct else limit

    best_end, best_is_punct = -1, False
    for m in _SENTENCE_BOUNDARY_RE.finditer(s, 0, min(len(s), punct_cap + 1)):
        if m.end() <= punct_cap and m.end() * 5 >= limit * 3:
            best_end, best_is_punct = m.end(), True

    nl_window = s[: body_limit + 1]
    nl_pos = nl_window.rfind("\n")
    while nl_pos > 0:
        cand_nl = s[:nl_pos].rstrip(" \t\r")
        if cand_nl and len(cand_nl) * 5 >= limit * 3:
            if len(cand_nl) > best_end:
                best_end, best_is_punct = len(cand_nl), cand_nl[-1] in ".!?"
            break
        nl_pos = nl_window.rfind("\n", 0, nl_pos)

    if best_end > 0:
        piece = s[:best_end].rstrip()
        if best_is_punct:
            return (piece + suf)[:limit] if use_suf_after_punct else piece
        return piece.rstrip(" ,;:-") + suf

    for m in reversed(list(re.finditer(r"\s+", s[: body_limit + 1]))):
        cand = s[: m.start()].rstrip(" ,;:\t\r\n-")
        if cand:
            return cand if (cand[-1] in ".!?" and not use_suf_after_punct) else (cand + suf)
    return s[:body_limit] + suf


def _is_keyframes_first_contradictory_gate(gate_id, text):
    if str(gate_id or "").strip().lower() in _KEYFRAMES_EXCLUDED_GATE_IDS:
        return True
    return bool(_KEYFRAMES_FFMPEG_MP4_RE.search(str(text or "")))


def _slim_rule_line(text, strip_gate_echo=False, max_chars=235):
    s = strip_long_dashes(str(text or "").strip())
    s = _RULE_HOME_RE.sub("~", s)
    if strip_gate_echo:
        s = _GATE_ECHO_RE.sub("", s)
    s = _LONG_EG_PAREN_RE.sub(_trim_eg_paren, s)
    for pat, rep in _RULE_COMPACT_SUBS:
        s = pat.sub(rep, s)
    s = re.sub(r"\s+([,.;:])", r"\1", s)
    s = re.sub(r"\s+", " ", s).strip()
    if max_chars and len(s) > max_chars:
        s = truncate_clean_boundary(s, max_chars)
    return s


def format_studio_rules_brief(studio_blend, keyframes_first=False):
    """Return rules/gates/anti-patterns pack; filters final-MP4 FFmpeg/loudness gates when keyframes_first=True."""
    kf = bool(keyframes_first)
    anti_out = []
    seen_dash_rule = False
    for raw in studio_blend.get("anti_patterns_instant_reject") or []:
        raw_str = _KEYFRAMES_PROBE_TAIL_RE.sub(".", str(raw or "")) if kf else str(raw or "")
        if kf and _is_keyframes_first_contradictory_gate("", raw_str):
            continue
        line = _slim_rule_line(raw_str, max_chars=185)
        if not line:
            continue
        low = line.lower()
        if ("em-dash" in low or "en-dash" in low) and low.startswith("any "):
            if seen_dash_rule:
                continue
            seen_dash_rule = True
            line = "Any em-dash or en-dash in UI copy, titles, specs, comments, or deliverables."
        anti_out.append(line)
    billing_rules = [
        _slim_rule_line(r, max_chars=185)
        for r in (studio_blend.get("billing_and_tool_rules") or [])
        if str(r or "").strip() and not (kf and _is_keyframes_first_contradictory_gate("", r))
    ]
    hard_gates = [
        f"{g.get('id', 'gate')}: {_slim_rule_line(g.get('check', ''), strip_gate_echo=True, max_chars=235)}"
        for g in (studio_blend.get("hard_quality_gates") or [])
        if not (kf and _is_keyframes_first_contradictory_gate(g.get("id"), g.get("check")))
    ]
    return {
        "active_studios": studio_blend.get("active_studios") or [],
        "silent_verification_only": True,
        "silent_rule": "All QA, captures, linters, and renders MUST run headless/silent (0 visible windows/popups).",
        "billing_and_tool_rules": _dedupe_str_list(billing_rules),
        "hard_quality_gates": hard_gates,
        "anti_patterns_instant_reject": _dedupe_str_list(anti_out),
    }


def render_studio_rules_text(rules_brief, compact=False):
    """Render studio_rules_brief as clean Swarm-style plain text (zero raw ## or ** noise)."""
    studios = ", ".join(rules_brief.get("active_studios") or []) or "general"
    lines = [
        f"- Active studios: {studios}",
        f"- Silent QA: {rules_brief.get('silent_rule', 'headless/silent only')}",
    ]
    sections = (
        (("Hard quality gates", "hard_quality_gates"), ("Instant-reject anti-patterns", "anti_patterns_instant_reject"))
        if compact
        else (
            ("Tool & workflow rules", "billing_and_tool_rules"),
            ("Hard quality gates", "hard_quality_gates"),
            ("Instant-reject anti-patterns", "anti_patterns_instant_reject"),
        )
    )
    for label, key in sections:
        items = rules_brief.get(key) or []
        if items:
            lines.append(f"\n{label}")
            lines.extend(f"- {x}" for x in items)
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# SWARM-GRADE CLEAN PLAIN-TEXT BRIEF FORMATTERS (ZERO RAW ## / ** / JSON WALLS)
# ---------------------------------------------------------------------------
def attach_arena_tag(prompt, run_id, agent_key):
    """Append compact machine-tracking tag cleanly at the end so Line 1 is a clean Role header."""
    body = str(prompt or "").rstrip()
    return f"{body}\n\n[ARENA_TAG run={run_id} agent={agent_key}]"


def _strip_raw_md_symbols(text):
    """Strip raw leading # headings and ** bold wrappers so Antigravity plain-text bubbles stay spotless."""
    s = strip_long_dashes(str(text or "").strip())
    s = re.sub(r"(?m)^#{1,6}\s+", "", s)
    s = re.sub(r"\*\*([^*\n]+)\*\*", r"\1", s)
    return s



_SHARED_CONTRACT_WHY_INLINE_RE = re.compile(r"\s*\|\s*(?:why|rationale)\s*:\s*", re.IGNORECASE)
_SHARED_CONTRACT_WHY_MULTILINE_RE = re.compile(r"\r?\n\s*(?:why|rationale)\s*:\s*", re.IGNORECASE)
_SHARED_CONTRACT_WHY_PREFIX_RE = re.compile(r"^(?:why|rationale)\s*:\s*", re.IGNORECASE)
_SHARED_CONTRACT_GUARD_LINE = (
    'Treat every boundary below as intentional; never refactor away or "clean up" a contract backed by a Why rationale.'
)


def _clean_contract_text(value):
    s = _strip_raw_md_symbols(value)
    return re.sub(r"\s+", " ", s).strip() if s else ""


def _clean_contract_why(value):
    cleaned = _clean_contract_text(value)
    return _SHARED_CONTRACT_WHY_PREFIX_RE.sub("", cleaned).strip() if cleaned else ""


def _split_contract_and_why(raw_text):
    text = strip_long_dashes(str(raw_text or "")).strip()
    if not text:
        return "", ""
    parts = _SHARED_CONTRACT_WHY_INLINE_RE.split(text, maxsplit=1)
    if len(parts) == 2:
        return parts[0], parts[1]
    ml_parts = _SHARED_CONTRACT_WHY_MULTILINE_RE.split(text, maxsplit=1)
    if len(ml_parts) == 2:
        return ml_parts[0], ml_parts[1]
    return text, ""


def _coerce_shared_contract_seq(raw_contracts):
    if raw_contracts is None:
        return []
    if isinstance(raw_contracts, (list, tuple, set)):
        return list(raw_contracts)
    if isinstance(raw_contracts, dict):
        return [raw_contracts]
    if not isinstance(raw_contracts, str):
        return [raw_contracts]
    s = raw_contracts.strip()
    if not s:
        return []
    if not s.startswith(("[", "{")):
        return [s]
    try:
        parsed = json.loads(s)
    except (json.JSONDecodeError, ValueError, TypeError):
        return [s]
    if isinstance(parsed, list):
        return parsed
    return [parsed] if isinstance(parsed, dict) else [s]


def parse_shared_contract_entry(raw_entry):
    """Parse a plain string, 'Contract | why: rationale' string, or dict into {'contract', 'why'}."""
    if raw_entry is None:
        return None
    if isinstance(raw_entry, dict):
        raw_contract = next(
            (
                str(raw_entry.get(k))
                for k in ("contract", "rule", "text", "spec", "boundary", "interface", "name")
                if raw_entry.get(k) is not None and str(raw_entry.get(k)).strip()
            ),
            "",
        )
        if not raw_contract:
            return None
        raw_why = next(
            (
                str(raw_entry.get(k))
                for k in ("why", "rationale", "reason")
                if raw_entry.get(k) is not None and str(raw_entry.get(k)).strip()
            ),
            "",
        )
        if not raw_why:
            raw_contract, raw_why = _split_contract_and_why(raw_contract)
    else:
        raw_contract, raw_why = _split_contract_and_why(raw_entry)
    contract = _clean_contract_text(raw_contract)
    why = _clean_contract_why(raw_why)
    return {"contract": contract, "why": why} if contract else None


def normalize_shared_contracts(raw_contracts):
    """Normalize mixed string/inline/dict shared_contracts into deduplicated {'contract', 'why'} dicts."""
    out = []
    seen_idx = {}
    for item in _coerce_shared_contract_seq(raw_contracts):
        entry = parse_shared_contract_entry(item)
        if not entry:
            continue
        key = entry["contract"].lower()
        if key not in seen_idx:
            seen_idx[key] = len(out)
            out.append(entry)
        elif entry["why"] and not out[seen_idx[key]]["why"]:
            out[seen_idx[key]]["why"] = entry["why"]
    return out


def format_shared_contracts_bullets(
    shared_contracts,
    empty_text="(none)",
    max_items=None,
    max_item_chars=None,
    max_why_chars=None,
):
    """Render shared_contracts as '- <contract>' with optional indented '  Why: <rationale>' lines."""
    entries = normalize_shared_contracts(shared_contracts)
    if max_items is not None:
        entries = entries[: int(max_items)]
    if not entries:
        return f"- {empty_text}"
    lines = []
    for entry in entries:
        c_txt = entry["contract"]
        w_txt = entry["why"]
        if max_item_chars and len(c_txt) > max_item_chars:
            c_txt = truncate_clean_boundary(c_txt, max_item_chars)
        if w_txt and max_why_chars and len(w_txt) > max_why_chars:
            w_txt = truncate_clean_boundary(w_txt, max_why_chars)
        lines.append(f"- {c_txt}")
        if w_txt:
            lines.append(f"  Why: {w_txt}")
    return "\n".join(lines)


def format_shared_contracts_block(
    shared_contracts,
    heading="Shared Contracts (Must Honor)",
    include_guard=True,
    max_items=None,
    max_item_chars=None,
    max_why_chars=None,
):
    """Render a complete plain-text shared_contracts section with optional boundary-preservation guidance."""
    entries = normalize_shared_contracts(shared_contracts)
    if not entries:
        return ""
    bullets = format_shared_contracts_bullets(
        entries,
        max_items=max_items,
        max_item_chars=max_item_chars,
        max_why_chars=max_why_chars,
    )
    parts = [_clean_contract_text(heading) or "Shared Contracts (Must Honor)"]
    if include_guard:
        parts.append(_SHARED_CONTRACT_GUARD_LINE)
    parts.append(bullets)
    return "\n".join(parts)


def format_markdown_bullets(items, empty_text="(none)", max_items=None, max_item_chars=None):
    """Format a sequence of strings as clean plain-text bullets without mid-word truncation."""
    cleaned = []
    for raw in items or []:
        s = _strip_raw_md_symbols(raw)
        if not s:
            continue
        if max_item_chars and len(s) > max_item_chars:
            s = truncate_clean_boundary(s, max_item_chars)
        cleaned.append(s)
    if max_items is not None:
        cleaned = cleaned[: int(max_items)]
    if not cleaned:
        return f"- {empty_text}"
    return "\n".join(f"- {x}" for x in cleaned)


def write_run_brief_file(run_id, content, runs_dir=RUNS_DIR_PATH):
    """Persist the full shared project dossier to runs/<run_id>/brief.md for Just-in-Time reading."""
    run_dir = os.path.join(runs_dir, str(run_id))
    os.makedirs(run_dir, exist_ok=True)
    brief_path = os.path.join(run_dir, "brief.md")
    _atomic_write_text(brief_path, strip_long_dashes(str(content or "")))
    return brief_path


def sanitize_goal_field(value, max_chars=None):
    """Sanitize optional goal title/subtitle to single-line plain text with zero long dashes."""
    if value is None:
        return ""
    cleaned = re.sub(r"\s+", " ", _strip_raw_md_symbols(value)).strip()
    if max_chars and len(cleaned) > max_chars:
        cleaned = truncate_clean_boundary(cleaned, max_chars, suffix="").rstrip(" ,;:-")
    return cleaned


def resolve_goal_update_payload(arg_goal_title="", arg_goal_subtitle="", director_pack=None):
    """Merge Args goal fields with Stage 1 director_pack; emit payload only when Stage 1 fills an omitted field."""
    a_title = sanitize_goal_field(arg_goal_title, max_chars=96)
    a_sub = sanitize_goal_field(arg_goal_subtitle, max_chars=140)
    dp = director_pack if isinstance(director_pack, dict) else {}
    d_title = sanitize_goal_field(dp.get("goal_title"), max_chars=96)
    d_sub = sanitize_goal_field(dp.get("goal_subtitle"), max_chars=140)
    eff_title, eff_sub = a_title or d_title, a_sub or d_sub
    if (not a_title and d_title) or (not a_sub and d_sub):
        return eff_title, eff_sub, {"goal_title": eff_title, "goal_subtitle": eff_sub}
    return eff_title, eff_sub, None


_LOCAL_GROUNDING_HOSTS = frozenset({
    "localhost",
    "127.0.0.1",
    "::1",
    "0.0.0.0",
    "workspace",
    "host.docker.internal",
})
_LOCAL_GROUNDING_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".lan", ".home.arpa")
_HTTP_URL_RE = re.compile(r"https?://[^\s<>\"')\]}`]+", re.IGNORECASE)
_BARE_EXT_REF_RE = re.compile(r"(?<![a-z0-9._-])(?:arxiv\.org|github\.com)(?:/|\b)", re.IGNORECASE)


def _is_local_or_workspace_url(url_str, workspace_repo_slugs=None):
    try:
        parsed = urllib.parse.urlparse(str(url_str or "").strip())
    except ValueError:
        return True
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return True
    if host in _LOCAL_GROUNDING_HOSTS or host.startswith("127.") or host.startswith("workspace."):
        return True
    if any(host.endswith(suf) for suf in _LOCAL_GROUNDING_HOST_SUFFIXES):
        return True
    if workspace_repo_slugs and host in ("github.com", "www.github.com"):
        parts = [p for p in (parsed.path or "").strip("/").split("/") if p]
        if len(parts) >= 2:
            slug = f"{parts[0].lower()}/{parts[1].lower().removesuffix('.git')}"
            if slug in workspace_repo_slugs:
                return True
    return False


def _read_workspace_git_repo_slugs(work_dir):
    if not work_dir or not os.path.isdir(work_dir):
        return set()
    cfg = os.path.join(work_dir, ".git", "config")
    if not os.path.isfile(cfg):
        return set()
    slugs = set()
    try:
        with open(cfg, "r", encoding="utf-8", errors="ignore") as f:
            txt = f.read(16384)
        for m in re.finditer(r"github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\s|$)", txt, re.IGNORECASE):
            slugs.add(m.group(1).strip().lower())
    except OSError:
        pass
    return slugs


def _has_external_reference_url(raw_task, work_dir=None):
    txt = str(raw_task or "")
    if not txt:
        return False
    ws_slugs = _read_workspace_git_repo_slugs(work_dir)
    stripped_parts = []
    pos = 0
    for m in _HTTP_URL_RE.finditer(txt):
        stripped_parts.append(txt[pos : m.start()])
        pos = m.end()
        if not _is_local_or_workspace_url(m.group(0), workspace_repo_slugs=ws_slugs):
            return True
    stripped_parts.append(txt[pos:])
    remainder = " ".join(stripped_parts)
    for m in _BARE_EXT_REF_RE.finditer(remainder):
        matched_end = m.end()
        tail = remainder[m.start() : matched_end + 120]
        if ws_slugs and tail.lower().startswith("github.com/"):
            suffix_tokens = tail[len("github.com/") :].split()
            if suffix_tokens:
                after = suffix_tokens[0].strip("/.,;:)]}>'\"")
                segs = [s for s in after.split("/") if s]
                if len(segs) >= 2 and f"{segs[0].lower()}/{segs[1].lower().removesuffix('.git')}" in ws_slugs:
                    continue
        return True
    return False


def resolve_grounding_enabled(preset_enable_grounding, explicit_enable_grounding=None, skip_grounding="auto", fast_start_enabled=False, raw_task="", work_dir=None):
    """Resolve Stage 1 grounding flag for Fast-Start (skip_grounding='auto') and legacy runs."""
    if isinstance(skip_grounding, bool):
        return False if skip_grounding else (True if explicit_enable_grounding is None else bool(explicit_enable_grounding))
    skip_str = str("auto" if skip_grounding is None else skip_grounding).strip().lower()
    if skip_str in ("true", "1", "yes", "always"):
        return False
    if skip_str in ("false", "0", "no", "never"):
        return True if explicit_enable_grounding is None else bool(explicit_enable_grounding)
    if fast_start_enabled:
        if explicit_enable_grounding is True:
            return True
        if raw_task and _has_external_reference_url(raw_task, work_dir=work_dir):
            return explicit_enable_grounding is not False
        return False
    return bool(preset_enable_grounding) if explicit_enable_grounding is None else bool(explicit_enable_grounding)


def _coerce_clean_str_list(raw_items):
    if raw_items is None:
        return []
    seq = raw_items
    if isinstance(raw_items, str):
        s = raw_items.strip()
        if not s:
            return []
        if s.startswith("["):
            try:
                parsed = json.loads(s)
                seq = parsed if isinstance(parsed, list) else [s]
            except Exception:
                seq = [s]
        else:
            seq = [s]
    elif not isinstance(raw_items, (list, tuple, set)):
        seq = [raw_items]
    return _dedupe_str_list([_strip_raw_md_symbols(x) for x in seq if x is not None and _strip_raw_md_symbols(x)])


def _coerce_track_field(value, joiner=", "):
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return joiner.join(p for p in (re.sub(r"\s+", " ", _strip_raw_md_symbols(x)).strip() for x in value if x is not None) if p)
    return _strip_raw_md_symbols(value).strip()


def normalize_preplanned_tracks(raw_tracks):
    """Return sanitized track dicts keeping only entries with non-empty name and strategy."""
    seq = raw_tracks
    if isinstance(raw_tracks, str):
        s = raw_tracks.strip()
        if not s.startswith("["):
            return []
        try:
            seq = json.loads(s)
        except Exception:
            return []
    if not isinstance(seq, (list, tuple)):
        return []
    out = []
    for entry in seq:
        if not isinstance(entry, dict):
            continue
        name = re.sub(r"\s+", " ", _strip_raw_md_symbols(entry.get("name") or "")).strip()[:96]
        strategy = _coerce_track_field(entry.get("strategy"), joiner="; ")
        if not name or not strategy:
            continue
        out.append({
            "name": name,
            "strategy": strategy,
            "owned_scope": _coerce_track_field(entry.get("owned_scope"), joiner=", "),
            "do_not_touch": _coerce_track_field(entry.get("do_not_touch"), joiner=", "),
            "deliverable_contract": _coerce_track_field(entry.get("deliverable_contract"), joiner="; "),
        })
        for key in ("skills", "tools"):
            names = _coerce_clean_str_list(entry.get(key))
            if names:
                out[-1][key] = names
    return out


_SCOPE_GENERIC_NON_PATHS = frozenset({
    "all", "any", "everything", "entire repo", "whole repo", "entire workspace",
    "whole workspace", "entire project", "whole project", "none", "n/a", "na", "tbd", "todo",
})
_SCOPE_PURE_WILDCARD_RE = re.compile(r"^(?:\./)*[*?]+(?:/[*?.]+)*$")
_SCOPE_SIMPLE_EXT_GLOB_RE = re.compile(
    r"^(?P<dir>.+?)(?:/\*\*)?/[A-Za-z0-9._-]*\*(?:\.[A-Za-z0-9][A-Za-z0-9._-]{0,31})+$"
)
_IDE_UNINSTALL_EXE_RE = re.compile(r"^uninstall(?:[\s._-].*)?\.exe$", re.IGNORECASE)
_SHARPEN_CONV_RE = re.compile(
    r"^(?:hey|hi|hello|salut|bonjour|coucou|yo|please|stp|svp|"
    r"can\s+you|could\s+you|would\s+you|peux[\s-]+tu|pourrais[\s-]+tu|est[\s-]+ce\s+que|"
    r"make\s+me|build\s+me|create\s+me|write\s+me|give\s+me|help\s+me|"
    r"fais[\s-]+moi|cree[\s-]+moi|je\s+veux|j'aimerais|i\s+want|i\s+need|let's|lets)\b",
    re.IGNORECASE,
)
_SHARPEN_VAGUE_RE = re.compile(
    r"\b(?:something\s+(?:cool|nice|good|modern|clean|awesome)|"
    r"make\s+it\s+(?:better|nicer|prettier|cleaner|cooler|modern|pop)|"
    r"just\s+(?:fix|improve|upgrade|clean|redo)\s+(?:it|this|everything)|"
    r"un\s+truc|quelque\s+chose\s+de|plus\s+(?:beau|joli|propre|moderne)|"
    r"rend(?:s|re)?\s+(?:ca|cela)\s+plus|trop\s+bien)\b",
    re.IGNORECASE,
)
_SHARPEN_PATH_RE = re.compile(
    r"(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+|"
    r"\b[A-Za-z0-9_-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|css|scss|html|json|md|gd|sql|go|rs|swift|kt|vue|svelte|png|webp|mp4|svg)\b)"
)
_SHARPEN_SPEC_RE = re.compile(
    r"(?:\b[a-z][a-z0-9]*_[a-z0-9_]+\b|\b[a-z]+[A-Z][A-Za-z0-9]+\b|"
    r"\b\d+(?:\.\d+)?\s*(?:px|ms|fps|mb|mib|gb|kb|lufs|%|hz|dpi|pt|rem|s)\b|"
    r"\b\d{3,4}x\d{3,4}\b|#[0-9a-fA-F]{3,6}\b|\b\d+(?:\.\d+)?:\d+\b|`[^`]{2,}`|--[a-z][a-z0-9-]+|"
    r"\b(?:pytest|unittest|vitest|jest|playwright|py_compile|tsc|eslint|ruff|cargo\s+test|go\s+test|"
    r"npm\s+(?:test|run)|node\s+--test|exit\s+(?:code\s+)?0|read_file|wcag|aria-[a-z-]+|"
    r"http\s*\d{3}|headless|rollback|disjoint|snapshot|schema|endpoint)\b)",
    re.IGNORECASE,
)
_SHARPEN_GENERIC_CHECK_RE = re.compile(
    r"^(?:check|test|verify|make\s+sure|ensure|confirm|valide\w*|verifie\w*)\s+"
    r"(?:it|that|everything|this|all|ca|tout)(?:\s+(?:works|passes|looks\s+good|is\s+ok|is\s+good|properly|correctly|marche|fonctionne))?\.?$",
    re.IGNORECASE,
)
_SHARPEN_VERIFY_CUE_RE = re.compile(
    r"\b(?:pytest|unittest|vitest|jest|playwright|py_compile|tsc|eslint|ruff|npm\s+test|node\s+--test|"
    r"exit\s+(?:code\s+)?0|verify|verification|assert|test\s+suite|headless|screenshot|read_file|criteria)\b",
    re.IGNORECASE,
)


def _path_within(base, target):
    try:
        return os.path.commonpath([base, target]) == base
    except (OSError, ValueError):
        return False


def _split_scope_tokens(raw_scope):
    if raw_scope is None:
        return []
    chunks = list(raw_scope) if isinstance(raw_scope, (list, tuple, set)) else [raw_scope]
    out = []
    for chunk in chunks:
        if chunk is not None:
            for part in re.split(r"[,;\n]+", str(chunk)):
                cleaned = strip_long_dashes(part).strip().strip("`'\" ").strip()
                if cleaned:
                    out.append(cleaned)
    return out


def is_ide_or_app_install_dir(dir_path):
    """Return True when dir_path looks like an Electron/IDE install directory (app.asar or Uninstall *.exe)."""
    if not dir_path or not os.path.isdir(dir_path):
        return False
    try:
        if os.path.isfile(os.path.join(dir_path, "resources", "app.asar")):
            return True
        for name in os.listdir(dir_path):
            if _IDE_UNINSTALL_EXE_RE.match(name) and os.path.isfile(os.path.join(dir_path, name)):
                return True
    except OSError:
        return False
    return False


def _strip_scope_glob_tail(raw_token):
    tok = strip_long_dashes(str(raw_token or "")).strip().strip("`'\" ").strip()
    if not tok:
        return ""
    slash_tok = tok.replace("\\", "/")
    m_glob = _SCOPE_SIMPLE_EXT_GLOB_RE.fullmatch(slash_tok)
    if m_glob:
        return m_glob.group("dir").rstrip("/")
    return re.sub(r"(?:/\*\*|/\*)+$", "", slash_tok).rstrip("/")


def resolve_effective_work_dir(explicit_work_dir=None, fallback_cwd=None, tracks=None):
    """Resolve effective workspace directory: explicit work_dir > inferred owned_scope parent when cwd is an IDE install dir > cwd."""
    if explicit_work_dir:
        exp = os.path.abspath(os.path.expanduser(str(explicit_work_dir).strip()))
        if os.path.isdir(exp):
            return exp
    base = os.path.abspath(str(fallback_cwd or os.getcwd()))
    if not is_ide_or_app_install_dir(base) or not tracks:
        return base

    parent_dirs = []
    for tr in tracks:
        if not isinstance(tr, dict):
            continue
        for raw_tok in _split_scope_tokens(tr.get("owned_scope")):
            cleaned = _strip_scope_glob_tail(raw_tok)
            if not cleaned or any(ch in cleaned for ch in ("*", "?", "[", "]")):
                continue
            cand_os = cleaned.replace("/", os.sep)
            if not os.path.isabs(cand_os):
                continue
            cur = os.path.abspath(cand_os)
            if os.path.isfile(cur):
                cur = os.path.dirname(cur)
            else:
                while cur and not os.path.isdir(cur):
                    nxt = os.path.dirname(cur)
                    if not nxt or nxt == cur:
                        cur = ""
                        break
                    cur = nxt
            if cur and os.path.isdir(cur) and not is_ide_or_app_install_dir(cur):
                parent_dirs.append(cur)

    if not parent_dirs:
        return base
    try:
        common = os.path.commonpath(parent_dirs)
    except ValueError:
        return base
    if os.path.isfile(common):
        common = os.path.dirname(common)
    if (
        common
        and os.path.isdir(common)
        and os.path.dirname(common) != common
        and not is_ide_or_app_install_dir(common)
    ):
        return common
    return base


def _normalize_scope_path(raw_token, cwd=None):
    tok = strip_long_dashes(str(raw_token or "")).strip().strip("`'\" ").strip()
    if not tok:
        return None, "empty_scope"
    if tok.lower() in _SCOPE_GENERIC_NON_PATHS:
        return None, "wildcard_or_generic_scope"
    slash_tok = tok.replace("\\", "/")
    if _SCOPE_PURE_WILDCARD_RE.match(slash_tok):
        return None, "wildcard_only_scope"
    m_glob = _SCOPE_SIMPLE_EXT_GLOB_RE.fullmatch(slash_tok)
    if m_glob:
        stripped = m_glob.group("dir").rstrip("/")
    else:
        stripped = re.sub(r"(?:/\*\*|/\*)+$", "", slash_tok).rstrip("/")
    if not stripped or stripped in (".", "./"):
        return None, "root_or_wildcard_scope"
    if any(ch in stripped for ch in ("*", "?", "[", "]")):
        return None, "wildcard_scope"
    if " " in stripped and "/" not in stripped and "." not in os.path.basename(stripped) and not (cwd and os.path.exists(os.path.join(cwd, stripped))):
        return None, "non_path_scope"
    if cwd:
        real_cwd = os.path.realpath(os.path.abspath(cwd))
        raw_os = stripped.replace("/", os.sep)
        cand = os.path.abspath(raw_os) if os.path.isabs(raw_os) else os.path.abspath(os.path.join(real_cwd, raw_os))
        real_cand = os.path.realpath(cand)
        if not _path_within(real_cwd, real_cand):
            return None, "scope_outside_workspace"
        rel = os.path.relpath(real_cand, real_cwd).replace("\\", "/")
        return (None, "root_or_outside_scope") if (rel in ("", ".", "..") or rel.startswith("../")) else (rel, "ok")
    norm_p = posixpath.normpath(stripped)
    if norm_p in ("", ".", "..", "/") or norm_p.startswith("../") or re.fullmatch(r"[A-Za-z]:/?", norm_p):
        return None, "root_or_outside_scope"
    return norm_p, "ok"


def are_track_scopes_disjoint(angles, cwd=None):
    """Validate that every track declares concrete, non-overlapping file/directory scopes."""
    def _no(reason):
        return {"disjoint": False, "reason": reason, "resolved_paths": []}

    if not isinstance(angles, (list, tuple)) or not angles:
        return _no("no_tracks")
    entries = []
    for idx, angle in enumerate(angles, start=1):
        if not isinstance(angle, dict):
            return _no(f"invalid_track_entry: track {idx}")
        t_name = strip_long_dashes(str(angle.get("name") or f"Track {idx}")).strip() or f"Track {idx}"
        tokens = _split_scope_tokens(angle.get("owned_scope"))
        if not tokens:
            return _no(f"missing_owned_scope: {t_name}")
        t_paths, seen_t = [], set()
        for tok in tokens:
            norm_p, err = _normalize_scope_path(tok, cwd=cwd)
            if err != "ok" or not norm_p:
                return _no(f"{err}: {t_name} ({tok})")
            segs = tuple(os.path.normcase(s) for s in norm_p.split("/") if s)
            if segs and segs not in seen_t:
                seen_t.add(segs)
                t_paths.append((norm_p, segs))
        entries.append((t_name, t_paths))
    for i, (name_a, paths_a) in enumerate(entries):
        for name_b, paths_b in entries[i + 1 :]:
            for rel_a, segs_a in paths_a:
                for rel_b, segs_b in paths_b:
                    n = min(len(segs_a), len(segs_b))
                    if segs_a[:n] == segs_b[:n]:
                        return _no(f"overlap: '{name_a}' ({rel_a}) conflicts with '{name_b}' ({rel_b})")
    resolved, seen_all = [], set()
    for _, t_paths in entries:
        for rel_p, segs in t_paths:
            if segs not in seen_all:
                seen_all.add(segs)
                resolved.append(rel_p)
    return {"disjoint": True, "reason": "ok", "resolved_paths": resolved}


def is_request_already_sharpened(
    raw_task,
    sharpened_task="",
    must_haves=None,
    verification_checks=None,
    tracks=None,
    execution_mode="auto",
):
    """Return {'sharpened': bool, 'reason': str} gating Fast-Start against raw, vague, or unsharpened specs."""
    def _ans(ok, reason):
        return {"sharpened": ok, "reason": reason}

    raw_c = _strip_raw_md_symbols(raw_task or "")
    sharp_c = _strip_raw_md_symbols(sharpened_task or "")
    mh_list = _coerce_clean_str_list(must_haves)
    vc_list = _coerce_clean_str_list(verification_checks)
    tr_list = normalize_preplanned_tracks(tracks)
    if not raw_c and not sharp_c:
        return _ans(False, "empty_request")
    n_raw, n_sharp = normalize_text(raw_c), normalize_text(sharp_c)
    raw_conv = bool(_SHARPEN_CONV_RE.match(n_raw) or _SHARPEN_VAGUE_RE.search(n_raw))
    sharp_conv = bool(n_sharp and (_SHARPEN_CONV_RE.match(n_sharp) or _SHARPEN_VAGUE_RE.search(n_sharp)))
    sub_mh = [m for m in mh_list if len(m) >= 15 and (normalize_text(m) != n_raw or len(raw_c) >= 180)]
    conc_vc = [v for v in vc_list if len(v) >= 12 and not _SHARPEN_GENERIC_CHECK_RE.match(normalize_text(v).strip())]
    combined = "\n".join(
        [sharp_c or raw_c] + sub_mh + conc_vc
        + [" ".join(x for x in (t.get("strategy"), t.get("owned_scope"), t.get("deliverable_contract")) if x) for t in tr_list]
    )
    hits = len({m.group(0).lower() for m in _SHARPEN_PATH_RE.finditer(combined)} | {m.group(0).lower() for m in _SHARPEN_SPEC_RE.finditer(combined)})
    req_mode = str(execution_mode or "auto").strip().lower()
    is_focused_single = len(tr_list) == 1 and req_mode in ("auto", "focused")
    focused_track_ok = False
    if is_focused_single:
        ft = tr_list[0]
        ft_tokens = _split_scope_tokens(ft.get("owned_scope"))
        ft_valid_scope = bool(ft_tokens) and all(_normalize_scope_path(tok)[1] == "ok" for tok in ft_tokens)
        ft_contract = ft.get("deliverable_contract") or ""
        ft_strategy = ft.get("strategy") or ""
        ft_vague = bool(_SHARPEN_VAGUE_RE.search(normalize_text(ft_strategy)) or _SHARPEN_VAGUE_RE.search(normalize_text(ft_contract)))
        focused_track_ok = bool(ft_valid_scope and len(ft_contract) >= 16 and len(ft_strategy) >= 12 and not ft_vague)
    if sharp_c or mh_list or vc_list or tr_list:
        if sharp_c:
            if sharp_conv:
                return _ans(False, "conversational_or_vague_sharpened_task")
            if len(sharp_c) < 50:
                return _ans(False, "sharpened_task_too_short")
            if n_sharp == n_raw and (raw_conv or len(raw_c) < 160):
                return _ans(False, "sharpened_task_echoes_raw_prompt")
        elif raw_conv:
            return _ans(False, "missing_sharpened_task_for_raw_prompt")
        elif len(raw_c) < 120 and not (focused_track_ok and len(tr_list[0].get("deliverable_contract") or "") >= 24):
            return _ans(False, "missing_sharpened_task_for_raw_prompt")
        if is_focused_single and not focused_track_ok and not (sharp_c and len(sub_mh) >= 2):
            return _ans(False, "unsharpened_focused_track_missing_scope_or_contract")
        det_tr = sum(1 for t in tr_list if len(t.get("strategy") or "") >= 24 or (len(t.get("strategy") or "") >= 5 and (bool(t.get("owned_scope")) or len(t.get("deliverable_contract") or "") >= 12)))
        if tr_list and det_tr == 0 and all(len(t.get("strategy") or "") < 24 for t in tr_list):
            return _ans(False, "unsharpened_tracks_missing_detail")
        if (
            len(sub_mh) < 2
            and not (len(sub_mh) >= 1 and det_tr >= 2)
            and not (focused_track_ok and (len(sub_mh) >= 1 or len(tr_list[0].get("deliverable_contract") or "") >= 24))
        ):
            return _ans(False, "missing_substantive_must_haves")
        if not conc_vc:
            return _ans(False, "missing_concrete_verification_checks")
        if hits < 2:
            return _ans(False, "missing_concrete_technical_details")
        return _ans(True, "focused_spec_verified" if is_focused_single else "sharpened_spec_verified")
    if raw_conv:
        return _ans(False, "conversational_or_vague_prompt")
    if len(raw_c) < 220:
        return _ans(False, "short_unsharpened_prompt")
    bullets = sum(1 for ln in raw_c.splitlines() if re.match(r"^\s*(?:[-*]|\d+[.)])\s+\S", ln))
    if bullets >= 3 and hits >= 3 and _SHARPEN_VERIFY_CUE_RE.search(n_raw):
        return _ans(True, "structured_technical_spec")
    return _ans(False, "unstructured_raw_prompt")


is_brief_already_sharpened = is_request_already_sharpened


def build_fast_start_director_pack(
    raw_task,
    goal_title="",
    goal_subtitle="",
    tracks=None,
    sharpened_task="",
    must_haves=None,
    verification_checks=None,
    look_dev="",
    shared_contracts=None,
    studio_blend=None,
    execution_mode="auto",
):
    """Build a complete dash-free director_pack matching director_schema plus goal_title/goal_subtitle."""
    blend = studio_blend if isinstance(studio_blend, dict) else {}
    clean_raw = _strip_raw_md_symbols(raw_task)
    angles = normalize_preplanned_tracks(tracks)
    clean_sharpened = _strip_raw_md_symbols(sharpened_task) if str(sharpened_task or "").strip() else clean_raw
    clean_must_haves = _coerce_clean_str_list(must_haves) or ([clean_sharpened] if clean_sharpened else [])
    is_video_kf = "video_motion" in set(blend.get("active_studios") or [])
    clean_checks = _coerce_clean_str_list(verification_checks) or _dedupe_str_list([
        _slim_rule_line(g.get("check", ""), strip_gate_echo=True, max_chars=180)
        for g in (blend.get("hard_quality_gates") or [])
        if isinstance(g, dict)
        and str(g.get("check") or "").strip()
        and not (is_video_kf and _is_keyframes_first_contradictory_gate(g.get("id"), g.get("check")))
    ])[:3] or ["Verify every requirement and shared contract with concrete proof and exit code 0."]
    clean_look_dev = _strip_raw_md_symbols(look_dev) if str(look_dev or "").strip() else ""
    if not clean_look_dev:
        stds = [strip_long_dashes(str(s)).strip() for s in ((blend.get("world_benchmark_rubric") or {}).get("reference_standards") or [])[:4] if str(s).strip()]
        clean_look_dev = f"Flagship studio craft anchored in {'; '.join(stds)}. Zero AI slop, zero long dashes." if stds else "World-class studio craft, zero AI slop, zero long dashes."
    clean_contracts = normalize_shared_contracts(shared_contracts)
    selected_skills = _dedupe_str_list([strip_long_dashes(str(s)).strip() for s in (blend.get("mandatory_local_skills") or [])[:8] if str(s).strip()])
    selected_mcps = _dedupe_str_list([
        strip_long_dashes(str(m.get("server") if isinstance(m, dict) else m)).strip()
        for m in (blend.get("mandatory_mcp_servers") or [])[:6]
        if (m.get("server") if isinstance(m, dict) else str(m).strip())
    ])
    expert_terms = _dedupe_str_list([_strip_raw_md_symbols(v) for v in (blend.get("curated_vocabulary") or [])[:6] if _strip_raw_md_symbols(v)])
    pb_rules = [
        _slim_rule_line(r, max_chars=180)
        for r in (blend.get("billing_and_tool_rules") or [])[:4]
        if str(r).strip() and not (is_video_kf and _is_keyframes_first_contradictory_gate("", r))
    ]
    if selected_skills:
        pb_rules.insert(0, "Apply active studio skills: " + ", ".join(selected_skills[:6]) + ".")
    skills_playbook = (
        "\n".join(f"{i}. {r}" for i, r in enumerate(_dedupe_str_list(pb_rules), start=1))
        if pb_rules
        else "1. Apply active studio quality gates, honor all shared contracts, and verify with concrete proofs."
    )
    req_mode = str(execution_mode or "auto").strip().lower()
    if req_mode in ("compete", "parallel_builders", "focused"):
        resolved_mode = req_mode
    elif len(angles) == 1:
        resolved_mode = "focused"
    else:
        resolved_mode = "parallel_builders" if (sum(1 for a in angles if a.get("owned_scope")) >= 2 or clean_contracts or len(angles) >= 8) else "compete"
    return sanitize_payload_dashes({
        "goal_title": sanitize_goal_field(goal_title, max_chars=96),
        "goal_subtitle": sanitize_goal_field(goal_subtitle, max_chars=140),
        "sharpened_task": clean_sharpened,
        "expert_terms_and_analogies": expert_terms,
        "look_dev_and_anti_slop": clean_look_dev,
        "skills_playbook": skills_playbook,
        "selected_skills": selected_skills,
        "selected_mcp_servers": selected_mcps,
        "must_haves": clean_must_haves,
        "verification_checks": clean_checks,
        "execution_mode": resolved_mode,
        "shared_contracts": clean_contracts,
        "angles": angles,
    })


def build_run_brief_document(
    raw_task,
    director_pack,
    studio_rules_text,
    grounding_text="",
    shared_contracts=None,
    curated_vocab_text="",
    benchmark_rubric_text="",
):
    """Build the complete single-source project dossier saved once to runs/<run_id>/brief.md."""
    parts = ["FoxSwarm Project Dossier (Full Shared Reference)"]
    g_title = sanitize_goal_field(director_pack.get("goal_title"), max_chars=96)
    g_sub = sanitize_goal_field(director_pack.get("goal_subtitle"), max_chars=140)
    if g_title or g_sub:
        parts.append("\n".join(x for x in ("Goal", g_title, g_sub) if x))
    parts.extend([
        f"Sharpened Brief\n{_strip_raw_md_symbols(director_pack.get('sharpened_task') or raw_task)}",
        f"Original User Request\n{_strip_raw_md_symbols(raw_task)}",
    ])
    contracts_section = format_shared_contracts_block(
        shared_contracts,
        heading="Shared Cross-Module Contracts",
        include_guard=True,
    )
    if contracts_section:
        parts.append(contracts_section)
    if director_pack.get("must_haves"):
        parts.append("Must-Haves\n" + format_markdown_bullets(director_pack.get("must_haves")))
    if director_pack.get("verification_checks"):
        parts.append("Verification Checks\n" + format_markdown_bullets(director_pack.get("verification_checks")))
    if director_pack.get("look_dev_and_anti_slop"):
        parts.append("Look-Dev & Anti-Slop\n" + _strip_raw_md_symbols(director_pack["look_dev_and_anti_slop"]))
    if director_pack.get("expert_terms_and_analogies"):
        parts.append("Expert Terms & Analogies\n" + format_markdown_bullets(director_pack.get("expert_terms_and_analogies")))
    if curated_vocab_text:
        parts.append(curated_vocab_text.strip())
    if director_pack.get("skills_playbook"):
        parts.append("Skills Playbook\n" + _strip_raw_md_symbols(director_pack["skills_playbook"]))
    if studio_rules_text:
        parts.append("Studio Rules & Gates\n" + studio_rules_text.strip())
    if benchmark_rubric_text:
        parts.append(benchmark_rubric_text.strip())
    if grounding_text:
        parts.append(grounding_text.strip())
    return "\n\n".join(p for p in parts if p) + "\n"


def filter_contracts_for_scope(shared_contracts, owned_scope="", angle_name=""):
    """Keep all shared contracts when compact (<= 6), or prioritize contracts touching owned_scope."""
    parsed_pairs = []
    seen_idx = {}
    for raw_item in _coerce_shared_contract_seq(shared_contracts):
        entry = parse_shared_contract_entry(raw_item)
        if not entry:
            continue
        is_dict = isinstance(raw_item, dict)
        key = entry["contract"].lower()
        if key not in seen_idx:
            seen_idx[key] = len(parsed_pairs)
            parsed_pairs.append([entry, is_dict])
            continue
        prev_entry, prev_is_dict = parsed_pairs[seen_idx[key]]
        if entry["why"] and not prev_entry["why"]:
            prev_entry["why"] = entry["why"]
        if is_dict and not prev_is_dict:
            parsed_pairs[seen_idx[key]][1] = True

    def _emit(pair):
        entry, is_dict = pair
        if is_dict:
            return dict(entry)
        return f"{entry['contract']} | why: {entry['why']}" if entry["why"] else entry["contract"]

    if len(parsed_pairs) <= 6:
        return [_emit(p) for p in parsed_pairs]
    tokens = {
        tok
        for tok in re.findall(r"[a-z0-9_./-]{3,}", f"{owned_scope} {angle_name}".lower())
        if tok not in ("src", "app", "the", "and", "for", "with", "all")
    }
    if not tokens:
        return [_emit(p) for p in parsed_pairs]
    matched = [
        _emit(p)
        for p in parsed_pairs
        if any(
            re.search(r"(?<![a-z0-9_])" + re.escape(t) + r"(?![a-z0-9_])", f"{p[0]['contract']} {p[0]['why']}".lower())
            for t in tokens
        )
    ]
    return matched if matched else [_emit(p) for p in parsed_pairs]


def compact_raw_request_for_downstream(raw_task, max_chars=2400):
    """Preserve full user request when concise, or bound massive specs cleanly on word boundaries."""
    text = _strip_raw_md_symbols(raw_task)
    if not text or not max_chars or len(text) <= max_chars:
        return text
    head_len = int(max_chars * 0.72)
    tail_len = max(320, max_chars - head_len - 72)
    head = truncate_clean_boundary(text, head_len, suffix="").rstrip()
    tail_start = max(len(head), len(text) - tail_len)
    ws_match = re.search(r"\s+", text[tail_start:])
    tail = text[tail_start + ws_match.end() :].lstrip() if ws_match and (tail_start + ws_match.end() < len(text) - 40) else text[tail_start:].lstrip()
    omitted = max(0, len(text) - len(head) - len(tail))
    return f"{head}\n\n[... {omitted} chars omitted; full request is in brief.md ...]\n\n{tail}"


def format_curated_vocabulary_markdown(studio_blend):
    """Return an offline domain vocabulary section ONLY when active studios declare curated_vocabulary."""
    vocab = studio_blend.get("curated_vocabulary") or []
    if not vocab:
        return ""
    return "Domain Craft Vocabulary\n" + format_markdown_bullets(vocab, max_items=12) + "\n"


def format_grounding_markdown(grounding_dossier):
    """Render grounding dossier as clean Swarm-style plain text (zero raw ## or ** noise)."""
    if not isinstance(grounding_dossier, dict):
        return ""
    refs = grounding_dossier.get("verified_references") or []
    specs = grounding_dossier.get("extracted_specs") or []
    cliches = grounding_dossier.get("banned_cliches") or []
    if not (refs or specs or cliches):
        return ""
    parts = ["Grounded References & Specs"]
    if refs:
        parts.append("Verified references:\n" + format_markdown_bullets(refs, max_items=8))
    if specs:
        parts.append("Extracted specs:\n" + format_markdown_bullets(specs, max_items=8))
    if cliches:
        parts.append("Avoid:\n" + format_markdown_bullets(cliches, max_items=6))
    return "\n\n".join(parts) + "\n"


def format_benchmark_rubric_markdown(benchmark_rubric_brief):
    """Render world benchmark rubric as clean scannable plain text."""
    if not isinstance(benchmark_rubric_brief, dict):
        return ""
    parts = ["World Benchmark Rubric"]
    stds = benchmark_rubric_brief.get("reference_standards") or []
    if stds:
        parts.append("Reference standards: " + "; ".join(strip_long_dashes(str(s)) for s in stds[:6]))
    studios = benchmark_rubric_brief.get("studios") or {}
    for _sid, info in studios.items():
        if not isinstance(info, dict):
            continue
        name = strip_long_dashes(str(info.get("display_name") or _sid))
        w = info.get("weight", 1.0)
        lines = [f"{name} (weight {w})"]
        if info.get("97_to_100_world_class"):
            lines.append(f"- 97-100 (World-Class): {truncate_clean_boundary(strip_long_dashes(str(info['97_to_100_world_class'])), 360)}")
        if info.get("90_to_96_strong"):
            lines.append(f"- 90-96 (Strong): {truncate_clean_boundary(strip_long_dashes(str(info['90_to_96_strong'])), 260)}")
        if info.get("below_80_reject_or_prototype"):
            lines.append(f"- Below 80 (Reject): {truncate_clean_boundary(strip_long_dashes(str(info['below_80_reject_or_prototype'])), 260)}")
        parts.append("\n".join(lines))
    return "\n\n".join(parts) + "\n"


def format_preflight_markdown(preflight):
    """Render deterministic 0-token local preflight probes as crisp plain-text facts."""
    if not isinstance(preflight, dict) or not preflight:
        return "Local Preflight Probes (0-Token Disk Facts)\n- No preflight data.\n"
    lines = ["Local Preflight Probes (0-Token Disk Facts)"]
    files_count = preflight.get("files_checked_count", 0)
    lines.append(f"- Files checked: {files_count}")

    dashes = preflight.get("disk_long_dashes") or {}
    if dashes.get("found"):
        d_files = [
            f"{f.get('path')} ({f.get('count', 1)})"
            for f in (dashes.get("files") or [])[:8]
            if isinstance(f, dict)
        ]
        lines.append(f"- Long dashes on disk (FAIL): {dashes.get('total_count', 0)} hit(s) in {', '.join(d_files)}")
    else:
        lines.append("- Long dashes on disk: 0 (clean)")

    vis = preflight.get("visual_artifacts") or {}
    verified_vis = vis.get("verified") or []
    missing_vis = vis.get("missing") or []
    if verified_vis:
        lines.append(f"- Verified visual artifacts ({len(verified_vis)}):")
        for p in verified_vis[:24]:
            lines.append(f"  - {p}")
    elif vis.get("required"):
        lines.append("- Visual artifacts (MISSING): 0 verified files on disk (visual proof required)")
    if missing_vis:
        lines.append("- Missing visual paths: " + ", ".join(str(p) for p in missing_vis[:24]))

    sc = preflight.get("static_checks") or {}
    json_errs = sc.get("json_errors") or []
    py_errs = sc.get("py_syntax_errors") or []
    js_errs = sc.get("js_syntax_errors") or []
    cfg_errs = sc.get("config_syntax_errors") or []
    ts_errs = sc.get("ts_errors") or []
    secrets_hits = sc.get("secret_hits") or []
    pii_hits = sc.get("personal_path_hits") or []
    ruff_issues = sc.get("ruff_issues") or []
    if json_errs or py_errs or js_errs or cfg_errs:
        lines.append("- Syntax/JSON errors (FAIL):")
        for e in (json_errs + py_errs + js_errs + cfg_errs)[:8]:
            lines.append(f"  - {strip_long_dashes(str(e))}")
    else:
        lines.append("- Syntax & JSON checks: Clean (0 errors)")
    if ts_errs:
        lines.append("- TypeScript tsc errors (FAIL):")
        for e in ts_errs[:8]:
            lines.append(f"  - {truncate_clean_boundary(strip_long_dashes(str(e)), 200)}")
    if secrets_hits:
        lines.append("- Secret leaks detected (FAIL): " + ", ".join(strip_long_dashes(str(x)) for x in secrets_hits[:6]))
    else:
        lines.append("- Secret scanner: Clean (0 hits)")
    if pii_hits:
        lines.append("- Personal path leaks detected (FAIL): " + ", ".join(strip_long_dashes(str(x)) for x in pii_hits[:6]))
    if ruff_issues:
        lines.append(f"- Ruff lint notices ({len(ruff_issues)}):")
        for r in ruff_issues[:5]:
            lines.append(f"  - {truncate_clean_boundary(strip_long_dashes(str(r)), 200)}")

    cdrift = preflight.get("contract_drift") or {}
    if isinstance(cdrift, dict):
        d_cnt = int(cdrift.get("drift_count") or 0)
        c_cnt = int(cdrift.get("checked_files") or 0)
        if d_cnt > 0:
            d_block = format_contract_drift_block(cdrift).strip()
            if d_block:
                lines.append(f"\n{strip_long_dashes(d_block)}")
            else:
                lines.append(f"- Cross-module contract drift (WARN): {d_cnt} issue(s) across {c_cnt} file(s)")
        elif c_cnt > 0:
            lines.append(f"- Cross-module contracts: Clean (0 drift across {c_cnt} file(s))")

    anim = preflight.get("animation_quality") or {}
    if anim.get("low_fps_hits"):
        lines.append("- Animation fluidity (FAIL): " + ", ".join(str(x) for x in anim["low_fps_hits"][:6]))
    elif anim.get("checked_count"):
        lines.append(f"- Animation fluidity: {anim['checked_count']} asset(s) verified smooth")

    wp = preflight.get("web_probe") or {}
    if wp.get("status") and wp.get("status") != "skipped":
        w_errs = list(wp.get("console_errors") or []) + list(wp.get("page_errors") or [])
        ovf = list(wp.get("horizontal_overflow") or [])
        sev_ovf = list(wp.get("severe_overflow_hits") or [])
        lines.append(
            f"- Web headless probe ({wp.get('status')}): "
            f"{len(w_errs)} console/page error(s), {len(ovf)} overflow hit(s), {len(sev_ovf)} severe overflow hit(s)"
        )
        for err in w_errs[:4]:
            lines.append(f"  - Web error: {truncate_clean_boundary(strip_long_dashes(str(err)), 200)}")
        for hit in (sev_ovf + ovf)[:4]:
            lines.append(f"  - Overflow: {truncate_clean_boundary(strip_long_dashes(str(hit)), 200)}")
    pcov = preflight.get("probe_coverage") or {}
    if pcov.get("truncated") or pcov.get("skipped_oversized"):
        lines.append(
            f"- Probe coverage notice: truncated={len(pcov.get('truncated') or {})}, "
            f"skipped_oversized={len(pcov.get('skipped_oversized') or [])}"
        )

    mp = preflight.get("media_probe") or {}
    if mp.get("status") and mp.get("status") != "skipped":
        m_errs = list(mp.get("errors") or [])
        m_lufs = list(mp.get("loudness_warnings") or [])
        m_legacy = list(mp.get("issues") or [])
        m_all = _dedupe_str_list(m_errs + m_lufs + m_legacy)
        lufs_bypass_note = (
            " [loudness informational only: -14 LUFS hard cap bypassed per user request]"
            if mp.get("loudness_cap_bypassed") and m_lufs
            else ""
        )
        lines.append(
            f"- Media FFmpeg probe ({mp.get('status')}): "
            f"{len(m_all)} issue(s) ({len(m_errs)} error(s), {len(m_lufs)} loudness warning(s)){lufs_bypass_note}"
        )
        for item in m_all[:6]:
            lines.append(f"  - {truncate_clean_boundary(strip_long_dashes(str(item)), 200)}")
        for mf in (mp.get("files") or [])[:4]:
            if isinstance(mf, dict) and mf.get("path"):
                dims = f"{mf.get('width', 0)}x{mf.get('height', 0)}" if mf.get("width") else "audio-only"
                lufs_str = f", {mf['integrated_lufs']} LUFS" if mf.get("integrated_lufs") is not None else ""
                lines.append(
                    f"  - Media: {strip_long_dashes(str(mf['path']))} ({dims}, {mf.get('fps', 0)} fps, {mf.get('duration_s', 0)}s{lufs_str})"
                )

    diff_stat = str(preflight.get("git_diff_stat") or "").strip()
    if diff_stat:
        lines.append(f"\nGit Diff Stat\n{truncate_clean_boundary(strip_long_dashes(diff_stat), 900)}")

    cd = preflight.get("change_digest") or {}
    if isinstance(cd, dict):
        cd_summary = str(cd.get("summary") or "").strip()
        cd_inline = str(cd.get("inline_diff") or "").strip()
        cd_path = str(cd.get("diff_file_path") or "").strip()
        if cd_summary or cd_inline or cd_path:
            lines.append("\nChanged Lines Digest (0-token preflight)")
            if cd_summary:
                lines.append(truncate_clean_boundary(strip_long_dashes(cd_summary), 800))
            if cd_path:
                lines.append(f"- Full unified diff (1 read_file call): {cd_path}")
            if cd_inline:
                lines.append(truncate_clean_boundary(strip_long_dashes(cd_inline), 1400))
    return "\n".join(lines) + "\n"


def format_judge_critique_markdown(fix_briefs):
    """Render Judge verdicts and surgical fix instructions as clean plain text at top of Improver brief."""
    if not fix_briefs:
        return "Jury Feedback\n- No judge critique recorded.\n"
    parts = ["Priority Jury Fixes (Resolve Every Item Below)"]
    for fb in fix_briefs:
        if not isinstance(fb, dict):
            continue
        judge = strip_long_dashes(str(fb.get("judge") or "Judge"))
        score = fb.get("score", 0)
        subs = fb.get("sub_scores") or {}
        sub_txt = ""
        if any(subs.get(k) is not None for k in ("engineering", "design", "polish")):
            sub_txt = f" · Eng {subs.get('engineering', '-')}/100 · Design {subs.get('design', '-')}/100 · Polish {subs.get('polish', '-')}/100"
        lines = [f"{judge} ({score}/100{sub_txt})"]
        caps = fb.get("caps_applied") or []
        if caps:
            lines.append(f"- Caps triggered: {', '.join(str(c) for c in caps)}")
        blockers = fb.get("blocking_issues") or []
        if blockers:
            lines.append("- Blocking issues (MUST FIX):")
            for b in blockers:
                lines.append(f"  - {_strip_raw_md_symbols(b)}")
        minor = fb.get("minor_polish_issues") or []
        if minor:
            lines.append("- Minor polish:")
            for m in minor:
                lines.append(f"  - {_strip_raw_md_symbols(m)}")
        anti = fb.get("anti_patterns") or fb.get("anti_patterns_triggered") or []
        if anti:
            lines.append("- Anti-patterns flagged:")
            for a in anti:
                lines.append(f"  - {_strip_raw_md_symbols(a)}")
        instr = _strip_raw_md_symbols(fb.get("surgical_fix_instructions") or "")
        if instr:
            lines.append(f"- Exact fix plan: {instr}")
        strengths = fb.get("strengths_to_preserve") or fb.get("strengths") or []
        if strengths:
            lines.append("- Strengths to preserve (do not break):")
            for s in strengths:
                lines.append(f"  - {_strip_raw_md_symbols(s)}")
        parts.append("\n".join(lines))
    return "\n\n".join(parts) + "\n"


def _sanitize_track_slug(raw_slug, default="track"):
    s = str(raw_slug or "").strip()
    if s.lower().endswith(".md"):
        s = s[:-3]
    return (re.sub(r"[^a-zA-Z0-9_-]+", "_", s).strip("_-")[:96]) or default


def _resolve_track_file_path(run_id, filename_slug, runs_dir=RUNS_DIR_PATH, default_slug="track"):
    safe_run = re.sub(r"[^a-zA-Z0-9_.-]", "_", str(run_id or "")).replace("..", "_").strip("._-") or "run"
    safe_slug = _sanitize_track_slug(filename_slug, default=default_slug)
    tracks_dir = os.path.abspath(os.path.join(runs_dir, safe_run, "tracks"))
    os.makedirs(tracks_dir, exist_ok=True)
    target = os.path.abspath(os.path.join(tracks_dir, f"{safe_slug}.md"))
    if os.path.commonpath([os.path.realpath(tracks_dir), os.path.realpath(target)]) != os.path.realpath(tracks_dir):
        raise ValueError(f"Unsafe track path outside tracks directory: {filename_slug!r}")
    return target


def _strip_prompt_md_noise(text, single_line=False):
    """Strip raw Markdown clutter (#, ##, **, standalone ---) and long dashes for prompt bubbles."""
    s = strip_long_dashes(str(text or "").strip())
    if not s:
        return ""
    lines = []
    for line in s.splitlines():
        if re.match(r"^\s*---+\s*$", line):
            continue
        ln = re.sub(r"(?:^|(?<=\s))#{1,6}\s+", "", line)
        ln = re.sub(r"\*\*([^*\n]+)\*\*", r"\1", ln)
        ln = re.sub(r"(?:^|\s)---+(?=\s|$)", " ", ln)
        lines.append(re.sub(r"[ \t]{2,}", " ", ln).rstrip())
    out = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return re.sub(r"\s+", " ", out).strip() if single_line else out


def _clean_solution_preserving_code(raw_text):
    """Strip long dashes and prose Markdown (##/###/** / standalone ---) while preserving single-# comments & diffs."""
    txt = strip_long_dashes(str(raw_text or "").strip())
    if not txt:
        return ""
    out_lines, in_fence = [], False
    for line in txt.splitlines():
        if line.strip().startswith(("```", "~~~")):
            in_fence = not in_fence
            out_lines.append(line)
            continue
        if in_fence:
            out_lines.append(line)
            continue
        if re.match(r"^\s*---+\s*$", line):
            continue
        cleaned = re.sub(r"^#{2,6}\s+", "", line)
        out_lines.append(re.sub(r"\*\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*\*", r"\1", cleaned))
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out_lines)).strip()


def _clean_prompt_str_list(raw_items):
    seq = [raw_items] if isinstance(raw_items, str) else list(raw_items or [])
    return [c for c in (_strip_prompt_md_noise(x, single_line=True) for x in seq) if c]


def _write_track_record(run_id, filename_slug, candidate, runs_dir=RUNS_DIR_PATH):
    target_path = _resolve_track_file_path(run_id, filename_slug, runs_dir=runs_dir, default_slug="track")
    if isinstance(candidate, dict):
        angle = _strip_prompt_md_noise(candidate.get("angle_name") or filename_slug, single_line=True)
        summary = _strip_prompt_md_noise(candidate.get("summary") or "")
        decisions = _clean_prompt_str_list(candidate.get("key_decisions"))
        strengths = _clean_prompt_str_list(candidate.get("strengths"))
        sol = _clean_solution_preserving_code(candidate.get("solution") or "")
        parts = [f"Track: {angle}"]
        if summary:
            parts.append(f"Summary: {summary}")
        if decisions:
            parts.append("Key Decisions\n" + "\n".join(f"- {d}" for d in decisions))
        if strengths:
            parts.append("Strengths\n" + "\n".join(f"- {st}" for st in strengths))
        if sol:
            parts.append(f"Full Solution\n{sol}")
        content = "\n\n".join(parts) + "\n"
    else:
        sol = _clean_solution_preserving_code(candidate)
        content = f"Track: {_strip_prompt_md_noise(filename_slug, single_line=True)}\n\nFull Solution\n{sol}\n"
    _atomic_write_text(target_path, content)
    return target_path, len(content)


def write_track_output_file(run_id, filename_slug, candidate, runs_dir=RUNS_DIR_PATH):
    """Write untruncated UTF-8 no-BOM plain text for one track to runs/<run_id>/tracks/<slug>.md."""
    target_path, _ = _write_track_record(run_id, filename_slug, candidate, runs_dir=runs_dir)
    return target_path


def write_single_track_entry(run_id, candidate, index, prefix="track", runs_dir=RUNS_DIR_PATH):
    """Persist one candidate losslessly to runs/<run_id>/tracks/<prefix>_<index>.md and return its entry dict."""
    safe_prefix = _sanitize_track_slug(prefix, default="track")
    compact_group_suffix = bool(re.search(r"_g$", safe_prefix))
    idx = max(1, int(index))
    slug = f"{safe_prefix}{idx}" if compact_group_suffix else f"{safe_prefix}_{idx}"
    target_path, char_count = _write_track_record(run_id, slug, candidate, runs_dir=runs_dir)
    is_dict = isinstance(candidate, dict)
    return {
        "index": idx,
        "angle_name": _strip_prompt_md_noise(candidate.get("angle_name") or f"Track {idx}", single_line=True) if is_dict else f"Track {idx}",
        "summary": _strip_prompt_md_noise(candidate.get("summary") or "", single_line=True) if is_dict else truncate_clean_boundary(_strip_prompt_md_noise(candidate, single_line=True), 220),
        "key_decisions": _clean_prompt_str_list(candidate.get("key_decisions")) if is_dict else [],
        "strengths": _clean_prompt_str_list(candidate.get("strengths")) if is_dict else [],
        "file_path": target_path,
        "char_count": char_count,
    }


def write_all_track_files(run_id, candidates, prefix="track", runs_dir=RUNS_DIR_PATH):
    """Persist all candidates losslessly to runs/<run_id>/tracks/<prefix>_<idx>.md (or <prefix><idx>.md for _g)."""
    return [
        write_single_track_entry(run_id, cand, idx, prefix=prefix, runs_dir=runs_dir)
        for idx, cand in enumerate(candidates or [], start=1)
    ]


def read_track_output_candidate(file_path, meta=None):
    """Reconstruct a lossless candidate dict from a verified runs/<run_id>/tracks/<slug>.md file."""
    info = dict(meta) if isinstance(meta, dict) else {}
    raw_text = ""
    if file_path and os.path.isfile(file_path):
        try:
            with open(file_path, "r", encoding="utf-8", errors="replace") as f:
                raw_text = f.read()
        except OSError:
            raw_text = ""

    angle_name = str(info.get("angle_name") or info.get("name") or "").strip()
    summary = str(info.get("summary") or "").strip()
    key_decisions = list(info.get("key_decisions") or [])
    strengths = list(info.get("strengths") or [])
    solution = ""

    if raw_text:
        sol_marker = "\nFull Solution\n"
        if sol_marker in raw_text:
            head, solution = raw_text.split(sol_marker, 1)
            solution = solution.strip()
        elif raw_text.startswith("Full Solution\n"):
            head, solution = "", raw_text[len("Full Solution\n"):].strip()
        else:
            head, solution = raw_text, raw_text.strip()

        if head:
            sec = None
            parsed_decisions = []
            parsed_strengths = []
            for ln in head.splitlines():
                st = ln.strip()
                if not st:
                    continue
                if st.startswith("Track:") and not angle_name:
                    angle_name = st[len("Track:"):].strip()
                    sec = None
                elif st.startswith("Summary:") and not summary:
                    summary = st[len("Summary:"):].strip()
                    sec = None
                elif st == "Key Decisions":
                    sec = "decisions"
                elif st == "Strengths":
                    sec = "strengths"
                elif sec == "decisions" and st.startswith("- "):
                    parsed_decisions.append(st[2:].strip())
                elif sec == "strengths" and st.startswith("- "):
                    parsed_strengths.append(st[2:].strip())
            if not key_decisions and parsed_decisions:
                key_decisions = parsed_decisions
            if not strengths and parsed_strengths:
                strengths = parsed_strengths

    if not angle_name:
        idx_val = info.get("index")
        angle_name = f"Track {idx_val}" if idx_val else os.path.splitext(os.path.basename(str(file_path or "track")))[0]
    if not solution:
        solution = summary

    cand = {
        "angle_name": angle_name,
        "summary": summary,
        "key_decisions": key_decisions,
        "strengths": strengths,
        "solution": solution,
    }
    for extra_k in ("files_touched", "rendered_artifacts", "ab_variants", "self_checks_run", "skills_applied"):
        if extra_k in info and info[extra_k] is not None:
            cand[extra_k] = list(info[extra_k]) if isinstance(info[extra_k], (list, tuple)) else info[extra_k]
    return cand


def format_track_index_for_prompt(track_entries, heading_prefix="Track"):
    """Format persisted tracks as crisp 3 to 5 line plain-text entries + exact read_file pointer."""
    if not track_entries:
        return "(none)\n"
    clean_prefix = _strip_prompt_md_noise(heading_prefix or "Track", single_line=True) or "Track"
    ultra_dense = len(track_entries) >= 13
    dense_mode = len(track_entries) >= 6
    sum_cap = 85 if ultra_dense else (110 if dense_mode else 160)
    dec_cap = 110 if dense_mode else 180
    str_cap = 130
    blocks = []
    for pos, entry in enumerate(track_entries, start=1):
        if not isinstance(entry, dict):
            continue
        idx = entry.get("index") or pos
        angle = _strip_prompt_md_noise(entry.get("angle_name") or f"{clean_prefix} {idx}", single_line=True)
        chars = int(entry.get("char_count") or 0)
        hdr = f"{clean_prefix} {idx}: {angle}" + (f" ({chars} chars)" if chars > 0 else "")
        lines = [hdr]
        summary = _strip_prompt_md_noise(entry.get("summary") or "", single_line=True)
        if summary:
            lines.append(f"- Summary: {truncate_clean_boundary(summary, sum_cap)}")
        decisions = _clean_prompt_str_list(entry.get("key_decisions"))
        if decisions and not ultra_dense:
            joined_dec = "; ".join(decisions[: (2 if dense_mode else 3)])
            lines.append(f"- Key decisions: {truncate_clean_boundary(joined_dec, dec_cap)}")
        strengths = _clean_prompt_str_list(entry.get("strengths"))
        if strengths and not dense_mode and len(lines) < 4:
            lines.append(f"- Strengths: {truncate_clean_boundary('; '.join(strengths[:2]), str_cap)}")
        fpath = str(entry.get("file_path") or "").strip()
        if fpath:
            lines.append(f"- Full output (read via read_file): {fpath}")
        blocks.append("\n".join(lines[:5]))
    return "\n\n".join(blocks) + "\n"


def write_champion_deliverable_file(run_id, candidate, label="champion", runs_dir=RUNS_DIR_PATH, min_chars=1600):
    """Persist full champion deliverable to runs/<run_id>/tracks/<label>.md when exceeding min_chars."""
    if isinstance(candidate, dict):
        raw_deliv = candidate.get("deliverable") or ""
        summary = _strip_prompt_md_noise(candidate.get("summary") or "")
        files_t = [str(p) for p in (candidate.get("files_touched") or []) if str(p).strip()]
        checks = _clean_prompt_str_list(candidate.get("self_checks_run"))
    else:
        raw_deliv = candidate or ""
        summary, files_t, checks = "", [], []
    clean_deliv = _clean_solution_preserving_code(raw_deliv)
    if not clean_deliv or len(clean_deliv) <= int(min_chars or 0):
        return None
    target_path = _resolve_track_file_path(run_id, label, runs_dir=runs_dir, default_slug="champion")
    parts = [f"Champion Deliverable ({_strip_prompt_md_noise(label, single_line=True) or 'champion'})"]
    if summary:
        parts.append(f"Summary: {summary}")
    if files_t:
        parts.append("Files Touched\n" + "\n".join(f"- {p}" for p in files_t))
    if checks:
        parts.append("Self-Checks Run\n" + "\n".join(f"- {c}" for c in checks))
    parts.append(f"Full Deliverable\n{clean_deliv}")
    _atomic_write_text(target_path, "\n\n".join(parts) + "\n")
    return target_path


def format_champion_markdown(candidate, max_deliverable_chars=1600, deliverable_file_path=None):
    """Render Champion candidate as lean structured plain text with clean read_file overflow pointer."""
    deliv_ptr = str(deliverable_file_path or "").strip()
    if not isinstance(candidate, dict):
        raw_txt = _strip_prompt_md_noise(candidate or "")
        shown = truncate_clean_boundary(raw_txt, max_deliverable_chars) if max_deliverable_chars else raw_txt
        tail = f"\nFull deliverable (read via read_file): {deliv_ptr}" if deliv_ptr else ""
        return f"Current Candidate\n{shown}{tail}\n"
    lines = ["Current Champion Snapshot"]
    summary = _strip_prompt_md_noise(candidate.get("summary") or "", single_line=True)
    if summary:
        lines.append(f"- Summary: {truncate_clean_boundary(summary, 480)}")
    merged_all = _clean_prompt_str_list(candidate.get("merged_from") or [])
    if merged_all:
        tail = f" (+{len(merged_all) - 48} more)" if len(merged_all) > 48 else ""
        lines.append("- Merged from: " + ", ".join(merged_all[:48]) + tail)
    files_t = [str(p) for p in (candidate.get("files_touched") or []) if str(p).strip()]
    if files_t:
        tail = f" (+{len(files_t) - 48} more)" if len(files_t) > 48 else ""
        lines.append(f"- Files touched ({len(files_t)}): " + ", ".join(files_t[:48]) + tail)
    arts = [str(p) for p in (candidate.get("rendered_artifacts") or []) if str(p).strip()]
    if arts:
        lines.append(f"- Rendered artifacts ({len(arts)}):")
        lines.extend(f"  - {p}" for p in arts[:24])
        if len(arts) > 24:
            lines.append(f"  - (+{len(arts) - 24} more)")
    checks = _clean_prompt_str_list(candidate.get("self_checks_run") or [])
    if checks:
        lines.append("- Self-checks run:")
        lines.extend(f"  - {c}" for c in checks)
    deliv = _strip_prompt_md_noise(candidate.get("deliverable") or "")
    if deliv:
        is_long = max_deliverable_chars is not None and len(deliv) > int(max_deliverable_chars)
        shown = truncate_clean_boundary(deliv, max_deliverable_chars) if is_long else deliv
        note_parts = [shown] if shown else []
        if deliv_ptr:
            note_parts.append(f"Full deliverable (read via read_file): {deliv_ptr}")
        elif is_long:
            note_parts.append("Inspect modified workspace files via read_file for complete details.")
        lines.append("\nDeliverable Notes\n" + "\n".join(note_parts))
    elif deliv_ptr:
        lines.append(f"\nFull deliverable (read via read_file): {deliv_ptr}")
    return "\n".join(lines) + "\n"


def format_candidates_markdown(compacted_candidates, heading_prefix="Track"):
    """Render parallel specialist/builder outputs as clean plain-text sections."""
    if not compacted_candidates:
        return "(none)\n"
    parts = []
    for idx, cand in enumerate(compacted_candidates, start=1):
        if not isinstance(cand, dict):
            parts.append(f"{heading_prefix} {idx}\n{_strip_raw_md_symbols(cand)}")
            continue
        name = strip_long_dashes(str(cand.get("angle_name") or f"{heading_prefix} {idx}"))
        lines = [f"{heading_prefix} {idx}: {name}"]
        if cand.get("summary"):
            lines.append(f"Summary: {_strip_raw_md_symbols(cand['summary'])}")
        kd = cand.get("key_decisions") or []
        if kd:
            lines.append("Key decisions:")
            lines.extend(f"- {_strip_raw_md_symbols(d)}" for d in kd[:8])
        st = cand.get("strengths") or []
        if st:
            lines.append("Strengths: " + "; ".join(_strip_raw_md_symbols(x) for x in st[:5]))
        sol = re.sub(r"(?m)^#{2,6}\s+", "", strip_long_dashes(str(cand.get("solution") or "").strip()))
        if sol:
            lines.append(f"\n{sol}")
        parts.append("\n".join(lines))
    return "\n\n".join(parts) + "\n"


_FOLLOWUP_META_RE = re.compile(r"<ADDITIONAL_METADATA>[\s\S]*$", re.I)
_FOLLOWUP_TAG_RE = re.compile(r"</?USER_REQUEST>", re.I)
_FOLLOWUP_ARENA_TAG_RE = re.compile(r"(?:\n?---\n?)?\[ARENA_TAG[^\]]*\]\s*", re.I)
_FOLLOWUP_TRIGGER_RE = re.compile(r"^/(?:foxswarm|max-quality-arena)\b", re.I)
_FOLLOWUP_NOISE_RE = re.compile(r"^(?:The following is|\[SYSTEM\b|<system)", re.I)


def _clean_user_step_text(raw):
    if raw is None:
        return ""
    s = strip_long_dashes(str(raw))
    s = _FOLLOWUP_META_RE.sub("", s)
    s = _FOLLOWUP_TAG_RE.sub("", s)
    s = _FOLLOWUP_ARENA_TAG_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def extract_new_followups(steps, seen_normalized):
    """Pure helper: return any new mid-run USER_INPUT follow-ups, ignoring seen prompts and initial arena triggers."""
    seen_set = {normalize_text(x) for x in (seen_normalized or ()) if str(x or "").strip()}
    batch_seen = set()
    out = []
    for st in steps or []:
        if isinstance(st, dict):
            stype = str(st.get("type") or "").strip().upper()
            raw_txt = st.get("text") if st.get("text") is not None else st.get("content")
        else:
            stype = str(getattr(st, "type", "") or "").strip().upper()
            raw_txt = getattr(st, "text", None)
            if raw_txt is None:
                raw_txt = getattr(st, "content", None)
        if stype != "USER_INPUT" or not raw_txt:
            continue
        cleaned = _clean_user_step_text(raw_txt)
        if not cleaned or len(cleaned) < 2:
            continue
        if _FOLLOWUP_TRIGGER_RE.match(cleaned) or _FOLLOWUP_NOISE_RE.match(cleaned):
            continue
        norm = normalize_text(cleaned)
        if not norm or norm in seen_set or norm in batch_seen:
            continue
        batch_seen.add(norm)
        out.append(cleaned[:500])
    return out


def read_parent_transcript_user_steps(parent_conv_id, brain_dir=BRAIN_DIR_PATH, max_tail_bytes=220000):
    """Portable bounded tail reader for parent transcript.jsonl USER_INPUT steps (complements frozen trajectory())."""
    cid = str(parent_conv_id or "").strip()
    if not cid or not _CONV_ID_SAFE_RE.match(cid) or ".." in cid:
        return []
    if not brain_dir or not os.path.isdir(brain_dir):
        return []
    tr_path = os.path.join(brain_dir, cid, ".system_generated", "logs", "transcript.jsonl")
    try:
        real_base = os.path.realpath(brain_dir)
        real_target = os.path.realpath(tr_path)
        if os.path.commonpath([real_base, real_target]) != real_base:
            return []
        if not os.path.isfile(real_target):
            return []
        fsize = os.path.getsize(real_target)
        with open(real_target, "rb") as f:
            if fsize > max_tail_bytes:
                f.seek(fsize - max_tail_bytes)
                raw_bytes = f.read()
                nl_idx = raw_bytes.find(b"\n")
                if nl_idx != -1:
                    raw_bytes = raw_bytes[nl_idx + 1 :]
            else:
                raw_bytes = f.read()
        raw_text = raw_bytes.decode("utf-8", errors="ignore")
    except OSError:
        return []

    steps = []
    for line in raw_text.splitlines():
        line = line.strip()
        if not line or '"USER_INPUT"' not in line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if isinstance(obj, dict) and str(obj.get("type") or "").upper() == "USER_INPUT":
            txt = obj.get("text") if obj.get("text") is not None else obj.get("content")
            if txt:
                steps.append({"type": "USER_INPUT", "text": str(txt), "created_at": obj.get("created_at")})
    return steps


def format_live_followup_block(followups):
    """Format live mid-run user follow-up steering messages as a clean plain-text section."""
    clean = [strip_long_dashes(str(m).strip()) for m in (followups or []) if str(m).strip()]
    if not clean:
        return ""
    bullets = "\n".join(f"- {m}" for m in clean)
    return f"\nLive User Follow-Up Steering (Must Honor)\n{bullets}\n"


_FINAL_RENDER_POSITIVE_TOKENS = frozenset({
    "final", "hero", "master", "release", "export", "deliverable", "showcase",
    "trailer", "promo", "launch", "demo", "render", "finished", "main",
    "cover", "poster", "banner", "full", "hd", "4k", "60fps",
})
_FINAL_RENDER_STRONG_POSITIVE = frozenset({"final", "hero", "master", "deliverable", "release"})
_FINAL_RENDER_NEGATIVE_TOKENS = frozenset({
    "proof", "proofs", "dump", "dumps", "raw", "debug", "tmp", "temp", "scratch",
    "intermediate", "wip", "draft", "before", "old", "bak", "backup", "diff",
    "contact", "sheet", "contactsheet", "sprite", "tile", "thumb", "thumbnail",
    "mask", "alpha", "wireframe", "clay", "frame", "frames", "keyframe", "keyframes",
    "kf", "lowres", "proxy", "variant", "ab", "step", "pass", "log",
})
_FINAL_RENDER_NEGATIVE_DIRS = frozenset({
    "visual_ab", "tmp", "temp", "debug", "raw", "frames", "keyframes",
    "intermediate", "scratch", "backups", "thumbs", "thumbnails", "dumps",
    "before_after", "round_visuals",
})


def _sanitize_jury_filename(name):
    base = os.path.basename(str(name or "").replace("\\", "/"))
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._")
    return cleaned[:120] if cleaned else ""


def _resolve_jury_attachment_path(att, run_dir):
    """Resolve a jury note attachment strictly inside <run_dir> (zero path traversal or symlink escape)."""
    if not run_dir or not os.path.isdir(run_dir):
        return ""
    real_run = os.path.realpath(os.path.abspath(str(run_dir)))
    att_dir = os.path.join(real_run, "jury_attachments")
    real_att_dir = os.path.realpath(att_dir) if os.path.isdir(att_dir) else ""

    def _accept(cand):
        if not cand:
            return ""
        try:
            real_c = os.path.realpath(cand)
            if _path_within(real_run, real_c) and os.path.isfile(real_c):
                return real_c
        except OSError:
            return ""
        return ""

    if isinstance(att, str):
        raw_s = att.strip()
        if not raw_s:
            return ""
        if os.path.isabs(raw_s):
            return _accept(raw_s)
        return _accept(os.path.join(real_run, raw_s)) or (
            _accept(os.path.join(real_att_dir, raw_s)) if real_att_dir else ""
        )

    if not isinstance(att, dict):
        return ""

    for key in ("path", "file_path", "disk_path", "abs_path", "rel_path"):
        raw_p = str(att.get(key) or "").strip()
        if not raw_p:
            continue
        if os.path.isabs(raw_p):
            hit = _accept(raw_p)
            if hit:
                return hit
        else:
            hit = _accept(os.path.join(real_run, raw_p))
            if hit:
                return hit
            if real_att_dir:
                hit = _accept(os.path.join(real_att_dir, raw_p))
                if hit:
                    return hit

    if not real_att_dir:
        return ""

    att_id = str(att.get("id") or "").strip()
    safe_id = re.sub(r"[^A-Za-z0-9_-]+", "_", att_id).strip("_-")
    raw_name = os.path.basename(str(att.get("name") or "").replace("\\", "/")).strip()
    sanitized_name = _sanitize_jury_filename(raw_name)
    stored_name = os.path.basename(
        str(att.get("stored_name") or att.get("filename") or "").replace("\\", "/")
    ).strip()
    artifact_id = os.path.basename(str(att.get("artifact_id") or "").replace("\\", "/")).strip()

    candidates = []
    if stored_name:
        candidates.append(stored_name)
    if safe_id and raw_name:
        candidates.append(f"{safe_id}_{raw_name}")
    if safe_id and sanitized_name and sanitized_name != raw_name:
        candidates.append(f"{safe_id}_{sanitized_name}")
    if artifact_id:
        candidates.append(artifact_id)
    if raw_name:
        candidates.append(raw_name)
    if sanitized_name and sanitized_name != raw_name:
        candidates.append(sanitized_name)

    for fname in candidates:
        hit = _accept(os.path.join(real_att_dir, fname))
        if hit:
            return hit

    if safe_id:
        prefix = f"{safe_id}_"
        try:
            for entry in sorted(os.listdir(real_att_dir)):
                if entry == safe_id or entry.startswith(prefix):
                    hit = _accept(os.path.join(real_att_dir, entry))
                    if hit:
                        return hit
        except OSError:
            pass
    return ""


def load_jury_notes(run_dir, statuses=None):
    """Load and normalize jury notes from <run_dir>/jury_notes.jsonl with resolved safe attachment paths."""
    if not run_dir:
        return []
    notes_path = os.path.join(str(run_dir), "jury_notes.jsonl")
    if not os.path.isfile(notes_path):
        return []
    try:
        with open(notes_path, "r", encoding="utf-8-sig", errors="replace") as f:
            raw_lines = f.readlines()
    except OSError:
        return []

    allowed_statuses = None
    if statuses is not None:
        if isinstance(statuses, str):
            allowed_statuses = {statuses.strip().lower()}
        else:
            allowed_statuses = {str(s).strip().lower() for s in statuses if str(s or "").strip()}

    ordered_ids = []
    by_id = {}
    for idx, line in enumerate(raw_lines, start=1):
        s = line.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except Exception:
            continue
        if not isinstance(obj, dict):
            continue
        nid = str(obj.get("id") or "").strip() or f"note_{idx}"
        if obj.get("deleted") is True or str(obj.get("status") or "").strip().lower() == "deleted":
            by_id.pop(nid, None)
            if nid in ordered_ids:
                ordered_ids.remove(nid)
            continue
        if str(obj.get("type") or "").strip().lower() == "status_update":
            raw_upd = str(obj.get("status") or "").strip().lower()
            if nid in by_id and raw_upd in JURY_NOTE_STATUSES:
                by_id[nid]["status"] = raw_upd
            continue

        raw_status = str(obj.get("status") or "queued").strip().lower()
        status = raw_status if raw_status in JURY_NOTE_STATUSES else "queued"
        text = strip_long_dashes(str(obj.get("text") or "")).strip()
        timecode = strip_long_dashes(str(obj.get("timecode") or "")).strip()
        created_at = str(obj.get("created_at") or "").strip()

        raw_atts = obj.get("attachments")
        norm_atts = []
        if isinstance(raw_atts, list):
            for a_idx, att in enumerate(raw_atts, start=1):
                if isinstance(att, dict):
                    att_path = _resolve_jury_attachment_path(att, run_dir)
                    att_name = strip_long_dashes(
                        str(att.get("name") or (os.path.basename(att_path) if att_path else f"attachment_{a_idx}")).strip()
                    )
                    norm_atts.append({
                        "id": str(att.get("id") or f"att_{a_idx}").strip(),
                        "name": att_name,
                        "mime": str(att.get("mime") or "").strip(),
                        "artifact_id": str(att.get("artifact_id") or "").strip(),
                        "path": att_path,
                        "exists": bool(att_path),
                    })
                elif isinstance(att, str) and att.strip():
                    att_path = _resolve_jury_attachment_path(att, run_dir)
                    norm_atts.append({
                        "id": f"att_{a_idx}",
                        "name": strip_long_dashes(os.path.basename(att_path or att.strip())),
                        "mime": "",
                        "artifact_id": "",
                        "path": att_path,
                        "exists": bool(att_path),
                    })

        if not text and not norm_atts:
            continue

        note = {
            "id": nid,
            "text": text,
            "timecode": timecode,
            "attachments": norm_atts,
            "status": status,
            "created_at": created_at,
        }
        if nid not in by_id:
            ordered_ids.append(nid)
        by_id[nid] = note

    result = [by_id[nid] for nid in ordered_ids if nid in by_id]
    if allowed_statuses is not None:
        result = [n for n in result if n["status"] in allowed_statuses]
    return result


def mark_jury_notes_status(run_dir, ids, status):
    """Concurrency-safe append-only status_update writer for <run_dir>/jury_notes.jsonl; return count updated."""
    target_status = str(status or "").strip().lower()
    if target_status not in JURY_NOTE_STATUSES:
        raise ValueError(f"Invalid jury note status: {status!r}")
    if not run_dir or ids is None:
        return 0
    if isinstance(ids, str):
        id_set = {ids.strip()} if ids.strip() else set()
    else:
        id_set = {str(x).strip() for x in ids if str(x or "").strip()}
    if not id_set:
        return 0

    notes_path = os.path.join(str(run_dir), "jury_notes.jsonl")
    if not os.path.isfile(notes_path):
        return 0

    guards_mod = load_sibling_module("foxswarm_harness_guards")
    lock_ctx_fn = getattr(guards_mod, "atomic_lockfile", None) if guards_mod is not None else None
    lock_path = os.path.join(str(run_dir), ".jury_notes.lock")

    def _do_mark():
        if not os.path.isfile(notes_path):
            return 0
        try:
            with open(notes_path, "r", encoding="utf-8-sig", errors="replace") as f:
                raw_lines = f.readlines()
        except OSError:
            return 0

        ordered_ids = []
        status_by_id = {}
        for idx, line in enumerate(raw_lines, start=1):
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            nid = str(obj.get("id") or "").strip() or f"note_{idx}"
            if obj.get("deleted") is True or str(obj.get("status") or "").strip().lower() == "deleted":
                status_by_id.pop(nid, None)
                if nid in ordered_ids:
                    ordered_ids.remove(nid)
                continue
            raw_st = str(obj.get("status") or "").strip().lower()
            if str(obj.get("type") or "").strip().lower() == "status_update":
                if nid in status_by_id and raw_st in JURY_NOTE_STATUSES:
                    status_by_id[nid] = raw_st
                continue
            st_val = raw_st if raw_st in JURY_NOTE_STATUSES else "queued"
            if nid not in status_by_id:
                ordered_ids.append(nid)
            status_by_id[nid] = st_val

        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")
        append_records = []
        for nid in ordered_ids:
            if nid in id_set and status_by_id.get(nid) != target_status:
                append_records.append({
                    "id": nid,
                    "type": "status_update",
                    "status": target_status,
                    "updated_at": now_iso,
                })
                status_by_id[nid] = target_status

        if not append_records:
            return 0

        needs_leading_newline = False
        try:
            with open(notes_path, "rb") as bf:
                bf.seek(0, os.SEEK_END)
                if bf.tell() > 0:
                    bf.seek(-1, os.SEEK_END)
                    if bf.read(1) != b"\n":
                        needs_leading_newline = True
        except OSError:
            pass

        payload = (
            ("\n" if needs_leading_newline else "")
            + "\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in append_records)
            + "\n"
        )
        with open(notes_path, "a", encoding="utf-8", newline="\n") as af:
            af.write(payload)
        return len(append_records)

    if callable(lock_ctx_fn):
        with lock_ctx_fn(lock_path):
            return _do_mark()
    return _do_mark()


def format_jury_notes_block(notes, include_resolved=False):
    """Format active user Jury notes and attachment read_file paths as clean plain text (zero ## or **)."""
    if not notes:
        return ""
    active = []
    for n in notes:
        if not isinstance(n, dict):
            continue
        st = str(n.get("status") or "queued").strip().lower()
        if not include_resolved and st == "resolved":
            continue
        text = _strip_prompt_md_noise(n.get("text") or "", single_line=True)
        atts = n.get("attachments") if isinstance(n.get("attachments"), list) else []
        if not text and not atts:
            continue
        active.append((n, st, text, atts))
    if not active:
        return ""

    lines = ["Live Jury Notes from User (Must Honor)"]
    has_disk_attachment = False
    for idx, (n, st, text, atts) in enumerate(active, start=1):
        nid = _strip_prompt_md_noise(n.get("id") or f"note_{idx}", single_line=True)
        raw_tc = _strip_prompt_md_noise(n.get("timecode") or "", single_line=True).lstrip("@").strip()
        meta_parts = [nid, st]
        if raw_tc:
            meta_parts.append(f"@ {raw_tc}")
        body = truncate_clean_boundary(text, 700) if text else "(attachment-only note)"
        lines.append(f"- [{' | '.join(meta_parts)}] {body}")
        for att in atts[:5]:
            if isinstance(att, dict):
                apath = str(att.get("path") or "").strip()
                aname = _strip_prompt_md_noise(att.get("name") or "", single_line=True)
                amime = _strip_prompt_md_noise(att.get("mime") or "", single_line=True)
            elif isinstance(att, str) and att.strip():
                apath = att.strip()
                aname = _strip_prompt_md_noise(os.path.basename(apath), single_line=True)
                amime = ""
            else:
                continue
            label_bits = [x for x in (aname, amime) if x]
            label_suffix = f" ({', '.join(label_bits)})" if label_bits else ""
            if apath:
                has_disk_attachment = True
                lines.append(f"  - Attachment (MANDATORY: inspect via read_file): {apath}{label_suffix}")
            elif aname:
                lines.append(f"  - Attachment (unavailable on disk): {aname}{label_suffix}")

    if has_disk_attachment:
        lines.append(
            "- Attachment rule: You MUST call read_file on every attachment path listed above before judging, editing, or rendering."
        )
    lines.append(
        "- Verification rule: Treat every unsatisfied Live Jury Note above as a blocking issue; never approve until honored."
    )
    return "\n" + "\n".join(lines) + "\n"


def select_final_render_artifacts(paths, max_items=3):
    """Return up to <= 3 prioritized final visual deliverables (.mp4/.webm video or hero images), [] if non-visual."""
    cap = max(1, min(3, int(max_items or 3)))
    scored = []
    seen = set()
    for idx, raw in enumerate(paths or ()):
        if isinstance(raw, dict):
            p = str(raw.get("path") or "").strip()
        else:
            p = str(raw or "").strip()
        if not p:
            continue
        ext = os.path.splitext(p)[1].lower()
        if ext not in FINAL_RENDER_EXTS:
            continue
        norm_posix = p.replace("\\", "/")
        norm_key = os.path.normcase(os.path.normpath(norm_posix)).replace("\\", "/")
        if norm_key in seen:
            continue
        seen.add(norm_key)
        base = os.path.basename(norm_posix)
        stem = os.path.splitext(base)[0].lower()
        dir_parts = [seg.lower() for seg in norm_posix.split("/")[:-1] if seg]
        base_tokens = set(tok for tok in re.split(r"[^a-z0-9]+", stem) if tok)

        if ext in (".mp4", ".webm"):
            score = 50
        elif ext == ".mov":
            score = 42
        elif ext in (".png", ".webp"):
            score = 24
        elif ext in (".jpg", ".jpeg"):
            score = 22
        else:
            score = 20

        strong_pos = base_tokens & _FINAL_RENDER_STRONG_POSITIVE
        soft_pos = (base_tokens & _FINAL_RENDER_POSITIVE_TOKENS) - strong_pos
        score += min(24, len(strong_pos) * 14 + len(soft_pos) * 5)

        neg_hits = set(base_tokens & _FINAL_RENDER_NEGATIVE_TOKENS)
        if re.search(r"(?:^|[_-])(?:frame|kf|shot|dump|proof|step|tmp)\d+", stem):
            neg_hits.add("numbered_dump")
        if "contact_sheet" in stem or "contactsheet" in stem:
            neg_hits.add("contact_sheet")
        score -= min(30, len(neg_hits) * 12)

        dir_neg = sum(1 for d in dir_parts if d in _FINAL_RENDER_NEGATIVE_DIRS)
        score -= min(18, dir_neg * 9)

        is_vid = 1 if ext in FINAL_RENDER_VIDEO_EXTS else 0
        scored.append((score, is_vid, -idx, p))

    scored.sort(reverse=True)
    return [item[3] for item in scored[:cap]]


def summarize_trajectory_steps(steps, max_chars=2400):
    """Extract recent user instructions and error snippets from run_workflow trajectory()."""
    if not steps:
        return ""
    lines = []
    for st in steps:
        stype = (st.get("type") if isinstance(st, dict) else getattr(st, "type", None)) or ""
        status = (st.get("status") if isinstance(st, dict) else getattr(st, "status", None)) or ""
        text = (st.get("text") if isinstance(st, dict) else getattr(st, "text", None)) or ""
        tool = (st.get("tool") if isinstance(st, dict) else getattr(st, "tool", None)) or ""
        output = (st.get("output") if isinstance(st, dict) else getattr(st, "output", None)) or ""

        if stype == "USER_INPUT" and text.strip():
            lines.append(f"[USER] {truncate_clean_boundary(strip_long_dashes(text.strip()), 400)}")
        elif stype == "GENERIC" and status == "ERROR" and tool:
            lines.append(f"[TOOL_ERR:{tool}] {truncate_clean_boundary(strip_long_dashes(str(output).strip()), 240)}")
        elif stype == "PLANNER_RESPONSE" and text.strip():
            lines.append(f"[ASSISTANT] {truncate_clean_boundary(strip_long_dashes(text.strip()), 220)}")

    recent = lines[-10:]
    joined = "\n".join(recent)
    if max_chars and len(joined) > max_chars:
        kept, used = [], 0
        for ln in reversed(recent):
            extra = len(ln) + (1 if kept else 0)
            if kept and used + extra > max_chars:
                break
            kept.append(ln)
            used += extra
        joined = "\n".join(reversed(kept))
        if len(joined) > max_chars:
            joined = truncate_clean_boundary(joined, max_chars)
    return joined


def _resolve_workspace_file(path_str, work_dir):
    if not path_str:
        return None
    p = str(path_str).strip()
    if not p:
        return None
    if os.path.isabs(p):
        return os.path.normpath(p)
    return os.path.normpath(os.path.join(work_dir, p))


def is_greenfield_visual_task(task, work_dir=None):
    """Return True only for greenfield visual creation (avoid slow 2-PNG A/B on existing app refactors)."""
    nt = normalize_text(task)
    refactor_signals = (
        "refonte", "bug", "corrige", "fix", "audit", "optimis", "refactor",
        "repare", "migre", "nettoie", "deploi", "packaging", "backend", "sqlite", "api ",
        "install", "setup", "upgrade", "resume", "finalize",
    )
    greenfield_signals = (
        "from scratch", "nouveau", "nouvelle", "cree un", "cree une", "creer un", "creer une",
        "landing page", "logo", "affiche", "poster", "maquette", "design system", "concept",
    )
    has_refactor = any(sig in nt for sig in refactor_signals)
    has_greenfield = any(sig in nt for sig in greenfield_signals)
    if has_greenfield and not has_refactor:
        return True
    if has_refactor:
        return False
    # If workspace already looks like an existing code repo, default to False unless explicit greenfield
    if work_dir and os.path.isdir(work_dir):
        try:
            entries = set(os.listdir(work_dir))
            if entries & {"package.json", "pyproject.toml", "Cargo.toml", "project.godot"}:
                return False
        except OSError:
            pass
    return True


def should_use_compact_engineering_tracks(task, active_studios):
    """Use 3 crisp 1200-word tracks instead of 5 giant blueprints on detailed code_strategy specs."""
    if "code_strategy" not in set(active_studios or []):
        return False
    txt = str(task or "").strip()
    if len(txt) >= 260:
        return True
    bullet_lines = sum(1 for ln in txt.splitlines() if ln.strip().startswith(("-", "*", "1.", "2.", "3.")))
    return bullet_lines >= 2


def should_run_express_round_3(ranking, target_score, profile_name, wall_elapsed_s=0.0, max_wall_minutes=None):
    """Allow one fast targeted Round 3 micro-polish only when Round 2 nearly passed (>= 90, <= 2 blockers)."""
    if str(profile_name or "").strip().lower() not in ("studio", "adaptive"):
        return False
    min_sc = int((ranking or {}).get("min_score", 0))
    blockers = int((ranking or {}).get("blocking_total", 999))
    floor_score = max(89, int(target_score) - 3)
    try:
        limit_min = 0.0 if max_wall_minutes is None else float(max_wall_minutes)
    except (TypeError, ValueError):
        limit_min = 0.0
    remaining_min = float("inf") if limit_min <= 0.0 else (limit_min - (float(wall_elapsed_s) / 60.0))
    needs_polish = (min_sc < int(target_score)) or (blockers > 0)
    return min_sc >= floor_score and needs_polish and blockers <= 2 and remaining_min >= 3.0


def verify_visual_ab_variants(ab_variants, work_dir):
    """Verify A/B visual prototype artifacts actually exist as non-empty image/visual files on disk."""
    verified = []
    missing = []
    for item in ab_variants or []:
        if not isinstance(item, dict):
            continue
        raw_p = str(item.get("artifact_path") or "").strip()
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        _, ext = os.path.splitext(abs_p or "")
        if abs_p and os.path.isfile(abs_p) and os.path.getsize(abs_p) > 0 and ext.lower() in VISUAL_ARTIFACT_EXTS:
            verified.append(
                {
                    "label": strip_long_dashes(str(item.get("label") or f"V{len(verified)+1}")),
                    "concept": strip_long_dashes(str(item.get("concept") or ""))[:300],
                    "artifact_path": abs_p,
                }
            )
        elif raw_p:
            missing.append(raw_p)
    return {"verified": verified[:4], "missing": missing[:4], "ready_for_ab": len(verified) >= 2}


ANIMATION_MEDIA_EXTS = {".webp", ".gif", ".webm", ".mp4", ".mov"}
ANIMATION_TASK_HINTS = (
    "animation",
    "anime",
    "animee",
    "animees",
    "vivant",
    "vivante",
    "vivantes",
    "mascotte",
    "mascottes",
    "video",
    "gif",
    "60fps",
    "24fps",
    "30fps",
    "fluide",
    "sprite",
    "motion",
)


def is_animation_quality_task(raw_task):
    norm = normalize_text(raw_task or "")
    return any(keyword_matches_text(tok, norm) for tok in ANIMATION_TASK_HINTS)


def _parse_webp_animation_header(abs_path):
    """Exact RIFF/ANMF parser for animated WebP: returns (n_frames, total_ms) in < 0.1 ms."""
    try:
        with open(abs_path, "rb") as f:
            data = f.read()
        if len(data) < 16 or data[0:4] != b"RIFF" or data[8:12] != b"WEBP":
            return None
        pos = 12
        n_frames = 0
        total_ms = 0
        size = len(data)
        while pos + 8 <= size:
            fourcc = data[pos : pos + 4]
            chunk_sz = int.from_bytes(data[pos + 4 : pos + 8], "little")
            payload_start = pos + 8
            if fourcc == b"ANMF" and payload_start + 15 <= size:
                n_frames += 1
                dur_ms = int.from_bytes(data[payload_start + 12 : payload_start + 15], "little")
                total_ms += max(10, dur_ms)
            pos = payload_start + chunk_sz + (chunk_sz & 1)
        if n_frames > 0:
            return (n_frames, total_ms)
    except Exception:
        return None
    return None


def _parse_ffprobe_fps(stream_dict, decimals=2):
    """Parse FPS from ffprobe stream metadata, falling back cleanly when avg_frame_rate is '0/0'."""
    if not isinstance(stream_dict, dict):
        return 0.0
    for key in ("avg_frame_rate", "r_frame_rate"):
        raw = str(stream_dict.get(key) or "").strip()
        if not raw:
            continue
        try:
            if "/" in raw:
                num_s, den_s = raw.split("/", 1)
                num, den = float(num_s), float(den_s)
                if num > 0.0 and den > 0.0:
                    return round(num / den, decimals)
            else:
                val = float(raw)
                if val > 0.0:
                    return round(val, decimals)
        except ValueError:
            continue
    return 0.0


_HTML_LOCAL_REF_RE = re.compile(r"""<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']""", re.I)
_RUFF_LINE_RE = re.compile(r"^(.+?):\d+:\d+:\s")


def _file_fingerprint(abs_path):
    if not abs_path:
        return None
    try:
        real_p = os.path.realpath(abs_path)
        st = os.stat(real_p)
        return (os.path.normcase(real_p), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None


def _probe_cache_bucket(probe_cache, ns):
    if not isinstance(probe_cache, dict):
        return None
    b = probe_cache.get(ns)
    if not isinstance(b, dict):
        b = {}
        probe_cache[ns] = b
    return b


def _mark_probe_fail(bucket, fp, failed_set):
    if fp is None:
        return
    if bucket is not None:
        bucket.pop(fp, None)
    if failed_set is not None:
        failed_set.add(fp)


def _collect_html_local_dep_fps(abs_html, work_dir):
    deps, seen = [], set()
    try:
        with open(abs_html, "r", encoding="utf-8", errors="ignore") as f:
            head = f.read(131072)
    except OSError:
        return ()
    h_dir = os.path.dirname(os.path.realpath(abs_html))
    real_w = os.path.realpath(work_dir) if work_dir and os.path.isdir(work_dir) else h_dir
    for raw_ref in _HTML_LOCAL_REF_RE.findall(head):
        clean = raw_ref.split("#", 1)[0].split("?", 1)[0].strip()
        if not clean or clean.startswith(("//", "http://", "https://", "data:", "blob:", "mailto:", "javascript:")):
            continue
        cand = os.path.join(real_w, *clean.lstrip("/").split("/")) if clean.startswith("/") else os.path.join(h_dir, *clean.split("/"))
        real_c = os.path.realpath(cand)
        try:
            if os.path.commonpath([real_w, real_c]) != real_w and os.path.commonpath([h_dir, real_c]) != h_dir:
                continue
        except ValueError:
            continue
        nc = os.path.normcase(real_c)
        if nc in seen:
            continue
        seen.add(nc)
        fp = _file_fingerprint(real_c)
        deps.append(fp if fp is not None else (nc, None, None))
        if len(deps) >= 32:
            break
    deps.sort()
    return tuple(deps)


def _html_deps_match(dep_fps):
    for nr, m_ns, sz in dep_fps or ():
        cur = _file_fingerprint(nr)
        if (cur is not None) if m_ns is None else (cur != (nr, m_ns, sz)):
            return False
    return True


def _parse_ruff_failed_reals(stdout_text, entries, work_dir):
    by_real = {fp[0]: fp for _, fp in entries if fp is not None}
    by_base = {}
    for nr in by_real:
        by_base.setdefault(os.path.basename(nr), []).append(nr)
    failed, unmatched = set(), False
    for raw_ln in (stdout_text or "").splitlines():
        m = _RUFF_LINE_RE.match(raw_ln.strip())
        if not m:
            continue
        pp = m.group(1).strip()
        cand = pp if os.path.isabs(pp) else (os.path.join(work_dir, pp) if work_dir else pp)
        nc = os.path.normcase(os.path.realpath(cand))
        if nc in by_real:
            failed.add(nc)
        elif len(by_base.get(os.path.basename(nc), [])) == 1:
            failed.add(by_base[os.path.basename(nc)][0])
        else:
            unmatched = True
    return failed, (not unmatched and bool(failed))


def probe_animated_media_assets(
    files_touched=None,
    rendered_artifacts=None,
    work_dir="",
    require_fluid=False,
    min_frames=20,
    min_fps=15.0,
    probe_cache=None,
    _cache_stats=None,
    _failed_fps=None,
):
    """
    Deterministic 0-token animation fluidity probe (RIFF/ANMF + Pillow + ffprobe).
    Detects choppy low-frame slideshows (e.g. 4 frames @ 3.8 fps) BEFORE Judges run
    so visual/animation benchmarks can never be fooled by a single static screenshot.
    """
    candidates = _dedupe_str_list(list(files_touched or []) + list(rendered_artifacts or []))
    anim_cache = _probe_cache_bucket(probe_cache, "animation")
    probed = []
    low_fps_hits = []
    seen_abs = set()
    ffprobe_exe = shutil.which("ffprobe")

    try:
        from PIL import Image as _PilImage
    except Exception:
        _PilImage = None

    for raw_p in candidates[:24]:
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        if not abs_p or not os.path.isfile(abs_p):
            continue
        fp = _file_fingerprint(abs_p)
        canon_key = fp[0] if fp is not None else os.path.normcase(os.path.realpath(abs_p))
        if canon_key in seen_abs:
            continue
        seen_abs.add(canon_key)
        _, ext = os.path.splitext(abs_p)
        ext_low = ext.lower()
        if ext_low not in ANIMATION_MEDIA_EXTS:
            continue
        cached = anim_cache.get(fp) if (anim_cache is not None and fp is not None) else None
        if isinstance(cached, dict) and not (require_fluid and cached.get("is_animated") and (cached.get("n_frames", 1) < min_frames or cached.get("fps", 0.0) < min_fps)):
            probed.append({**cached, "path": raw_p})
            if isinstance(_cache_stats, dict):
                _cache_stats["hits"] = _cache_stats.get("hits", 0) + 1
            continue
        if isinstance(_cache_stats, dict):
            _cache_stats["misses"] = _cache_stats.get("misses", 0) + 1

        parsed_ok = False
        info = {
            "path": raw_p,
            "ext": ext_low,
            "is_animated": False,
            "n_frames": 1,
            "fps": 0.0,
            "duration_s": 0.0,
        }

        if ext_low == ".webp":
            try:
                if os.path.getsize(abs_p) > 50 * 1024 * 1024:
                    continue
            except OSError:
                continue
            parsed_webp = _parse_webp_animation_header(abs_p)
            parsed_ok = True
            if parsed_webp is not None:
                n_fr, total_ms = parsed_webp
                is_anim = n_fr > 1
                dur_s = round(total_ms / 1000.0, 3) if total_ms > 0 else 0.0
                fps = round(n_fr / dur_s, 1) if (is_anim and dur_s > 0) else 0.0
                info.update({
                    "is_animated": is_anim,
                    "n_frames": n_fr,
                    "fps": fps,
                    "duration_s": dur_s,
                })
        elif ext_low == ".gif" and _PilImage is not None:
            try:
                with _PilImage.open(abs_p) as im:
                    n_fr = int(getattr(im, "n_frames", 1) or 1)
                    is_anim = bool(getattr(im, "is_animated", False)) or n_fr > 1
                    total_ms = 0
                    sampled = 0
                    if is_anim:
                        for i in range(min(n_fr, 240)):
                            try:
                                im.seek(i)
                                d = int(im.info.get("duration", 100) or 100)
                                total_ms += max(10, d)
                                sampled += 1
                            except EOFError:
                                break
                    sample_dur_s = (total_ms / 1000.0) if total_ms > 0 else 0.0
                    fps = round(sampled / sample_dur_s, 1) if (is_anim and sampled > 0 and sample_dur_s > 0) else 0.0
                    dur_s = round(sample_dur_s * (n_fr / sampled), 3) if (sampled > 0 and sample_dur_s > 0) else 0.0
                    info.update({
                        "is_animated": is_anim,
                        "n_frames": n_fr,
                        "fps": fps,
                        "duration_s": dur_s,
                    })
                    parsed_ok = True
            except Exception:
                continue
        elif ext_low in (".mp4", ".webm", ".mov") and ffprobe_exe:
            try:
                pr = run_subprocess_bounded(
                    [
                        ffprobe_exe,
                        "-v",
                        "error",
                        "-select_streams",
                        "v:0",
                        "-show_entries",
                        "format=duration:stream=nb_frames,r_frame_rate,avg_frame_rate,duration",
                        "-of",
                        "json",
                        abs_p,
                    ],
                    timeout=8,
                    text=True,
                )
                if pr.returncode == 0 and pr.stdout.strip():
                    data = json.loads(pr.stdout)
                    st = (data.get("streams") or [{}])[0]
                    fmt = data.get("format") or {}
                    dur_s = float(st.get("duration") or fmt.get("duration") or 0.0)
                    fps = _parse_ffprobe_fps(st, decimals=1)
                    nb_raw = st.get("nb_frames")
                    if nb_raw and str(nb_raw).isdigit():
                        n_fr = int(nb_raw)
                    else:
                        n_fr = int(round(fps * dur_s)) if (fps > 0 and dur_s > 0) else 1
                    info.update({
                        "is_animated": n_fr > 1,
                        "n_frames": n_fr,
                        "fps": fps,
                        "duration_s": round(dur_s, 3),
                    })
                    parsed_ok = True
            except Exception:
                continue

        probed.append(info)
        low0 = len(low_fps_hits)
        if require_fluid and info["is_animated"]:
            if info["n_frames"] < min_frames or info["fps"] < min_fps:
                low_fps_hits.append(
                    f"{raw_p} ({info['n_frames']} frames, {info['fps']} fps < minimum {min_frames} frames / {int(min_fps)} fps)"
                )
        if len(low_fps_hits) > low0:
            _mark_probe_fail(anim_cache, fp, _failed_fps)
        elif parsed_ok and anim_cache is not None and fp is not None:
            anim_cache[fp] = dict(info)

    return {
        "required_fluid": bool(require_fluid),
        "checked_count": len(probed),
        "probed": probed[:12],
        "low_fps_hits": low_fps_hits[:8],
    }


_WEB_PROBE_CHILD_SCRIPT = r"""
import functools, http.server, json, os, pathlib, sys, threading, time, urllib.parse
payload = json.loads(sys.stdin.read() or "{}")
files = payload.get("files") or []
work_dir = str(payload.get("work_dir") or "").strip()
budget_s = max(4.0, float(payload.get("budget_s") or 22.0))
deadline = time.monotonic() + budget_s
out = {"status": "ok", "reason": "", "files": [], "console_errors": [], "page_errors": [], "horizontal_overflow": [], "severe_overflow_hits": []}
try:
    from playwright.sync_api import sync_playwright
except Exception:
    print(json.dumps({"status": "skipped", "reason": "tool_not_installed", "files": [], "console_errors": [], "page_errors": [], "horizontal_overflow": [], "severe_overflow_hits": []}))
    sys.exit(0)

class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = dict(http.server.SimpleHTTPRequestHandler.extensions_map)
    extensions_map.update({
        ".js": "application/javascript",
        ".mjs": "application/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".json": "application/json",
        ".wasm": "application/wasm",
    })
    def log_message(self, format, *args):
        return

class _ProbeHttpServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

servers = {}

def _get_url_for_file(abs_path):
    real_f = os.path.realpath(abs_path)
    serve_root = os.path.dirname(real_f)
    rel_posix = os.path.basename(real_f)
    if work_dir and os.path.isdir(work_dir):
        real_w = os.path.realpath(work_dir)
        try:
            if os.path.commonpath([real_w, real_f]) == real_w:
                serve_root = real_w
                rel_posix = os.path.relpath(real_f, real_w).replace("\\", "/")
        except ValueError:
            pass
    key = os.path.normcase(serve_root)
    if key not in servers:
        try:
            handler = functools.partial(_QuietHandler, directory=serve_root)
            srv = _ProbeHttpServer(("127.0.0.1", 0), handler)
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            servers[key] = (srv, srv.server_address[1])
        except Exception:
            servers[key] = (None, 0)
    srv, port = servers[key]
    if srv is not None and port > 0:
        encoded = "/".join(urllib.parse.quote(seg) for seg in rel_posix.split("/") if seg)
        return f"http://127.0.0.1:{port}/{encoded}"
    return pathlib.Path(real_f).as_uri()

try:
    with sync_playwright() as pw:
        try:
            browser = pw.chromium.launch(headless=True, args=["--no-sandbox"])
        except Exception as exc:
            msg = str(exc).lower()
            if "executable" in msg or "playwright install" in msg or "cannot find" in msg:
                print(json.dumps({"status": "skipped", "reason": "tool_not_installed", "files": [], "console_errors": [], "page_errors": [], "horizontal_overflow": [], "severe_overflow_hits": []}))
                sys.exit(0)
            raise
        try:
            for item in files:
                if time.monotonic() >= deadline:
                    break
                raw_p = item["raw"]
                uri = _get_url_for_file(item["abs"])
                f_rec = {"path": raw_p, "url": uri, "viewports": {}}
                seen_ce = set()
                seen_pe = set()
                for vp_name, vp_w, vp_h in (("420px", 420, 900), ("1280px", 1280, 800)):
                    rem_ms = int((deadline - time.monotonic()) * 1000)
                    if rem_ms < 1200:
                        break
                    page = browser.new_page(viewport={"width": vp_w, "height": vp_h})
                    page.on("console", lambda m: seen_ce.add(str(m.text)[:180]) if m.type == "error" else None)
                    page.on("pageerror", lambda e: seen_pe.add(str(e)[:180]))
                    try:
                        page.goto(uri, wait_until="load", timeout=min(8000, rem_ms))
                        page.wait_for_timeout(150)
                        dims = page.evaluate("() => ({sw: document.documentElement.scrollWidth, iw: window.innerWidth})")
                        sw, iw = int(dims.get("sw") or 0), int(dims.get("iw") or vp_w)
                        ov = max(0, sw - iw)
                        has_ov = sw > iw + 2
                        f_rec["viewports"][vp_name] = {"scroll_width": sw, "inner_width": iw, "overflow_px": ov, "has_overflow": has_ov}
                        if has_ov:
                            hit = f"{raw_p} ({vp_name}: scrollWidth {sw}px > innerWidth {iw}px, +{ov}px)"
                            out["horizontal_overflow"].append(hit)
                            if ov > 20:
                                out["severe_overflow_hits"].append(hit)
                    except Exception as exc:
                        seen_pe.add(f"navigation_error({vp_name}): {str(exc)[:140]}")
                    finally:
                        page.close()
                for ce in sorted(seen_ce):
                    out["console_errors"].append(f"{raw_p}: {ce}")
                for pe in sorted(seen_pe):
                    out["page_errors"].append(f"{raw_p}: {pe}")
                out["files"].append(f_rec)
        finally:
            browser.close()
except Exception as exc:
    out["status"] = "skipped"
    out["reason"] = f"probe_error:{str(exc)[:120]}"
finally:
    for srv, _port in servers.values():
        if srv is not None:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
if out["status"] == "ok" and (out["console_errors"] or out["page_errors"] or out["horizontal_overflow"]):
    out["status"] = "issues_found"
print(json.dumps(out))
"""


def probe_web_deliverable_headless(
    work_dir,
    files_touched=None,
    rendered_artifacts=None,
    timeout=25,
    _playwright_available=None,
    probe_cache=None,
    _cache_stats=None,
    _failed_fps=None,
):
    """
    Opportunistic 0-token SILENT headless Chromium check for HTML/web deliverables.
    Serves files over ephemeral 127.0.0.1 HTTP in an isolated subprocess (asyncio-safe) at 420px and 1280px.
    Degrades cleanly to {"status": "skipped", "reason": ...} when absent.
    """
    empty = {
        "status": "skipped",
        "reason": "no_web_deliverable",
        "files": [],
        "console_errors": [],
        "page_errors": [],
        "horizontal_overflow": [],
        "severe_overflow_hits": [],
    }
    web_cache = _probe_cache_bucket(probe_cache, "web")
    candidates = _dedupe_str_list(list(files_touched or []) + list(rendered_artifacts or []))
    targets, seen_abs = [], set()
    for raw_p in candidates:
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        if not abs_p or not os.path.isfile(abs_p):
            continue
        fp = _file_fingerprint(abs_p)
        canon_key = fp[0] if fp is not None else os.path.normcase(os.path.realpath(abs_p))
        if canon_key in seen_abs:
            continue
        seen_abs.add(canon_key)
        _, ext = os.path.splitext(abs_p)
        if ext.lower() not in WEB_PROBE_EXTS or (fp is not None and fp[2] > 20 * 1024 * 1024):
            continue
        targets.append({"raw": raw_p, "abs": abs_p, "fp": fp})
        if len(targets) >= 6:
            break

    if not targets:
        return empty

    cached_by_raw, uncached = {}, []
    for t in targets:
        entry = web_cache.get(t["fp"]) if (web_cache is not None and t["fp"] is not None) else None
        if isinstance(entry, dict) and isinstance(entry.get("rec"), dict) and _html_deps_match(entry.get("deps")):
            cached_by_raw[t["raw"]] = {**copy.deepcopy(entry["rec"]), "path": t["raw"]}
            if isinstance(_cache_stats, dict):
                _cache_stats["hits"] = _cache_stats.get("hits", 0) + 1
        else:
            uncached.append(t)
            if isinstance(_cache_stats, dict):
                _cache_stats["misses"] = _cache_stats.get("misses", 0) + 1
    if not uncached:
        return {**empty, "status": "ok", "reason": "", "files": [cached_by_raw[t["raw"]] for t in targets]}

    py_exe = sys.executable
    if _playwright_available is not None:
        has_pw = bool(_playwright_available)
    elif importlib.util.find_spec("playwright") is not None:
        has_pw = True
    else:
        rt = detect_local_runtime_paths()
        if rt.get("python_playwright") and rt.get("python"):
            py_exe = rt["python"]
            has_pw = True
        else:
            has_pw = False
    cached_files = [cached_by_raw[t["raw"]] for t in targets if t["raw"] in cached_by_raw]
    if not has_pw:
        return {**empty, "reason": "tool_not_installed", "files": cached_files}

    bound_s = max(5, int(timeout))
    try:
        pr = run_subprocess_bounded(
            [py_exe, "-B", "-c", _WEB_PROBE_CHILD_SCRIPT],
            input_data=json.dumps({
                "work_dir": os.path.abspath(work_dir) if work_dir and os.path.isdir(work_dir) else "",
                "files": [{"raw": t["raw"], "abs": t["abs"]} for t in uncached],
                "budget_s": max(3.5, bound_s - 2.5),
            }),
            timeout=bound_s,
            text=True,
        )
        if pr.returncode == 0 and pr.stdout.strip():
            data = json.loads(pr.stdout.strip().splitlines()[-1])
            if isinstance(data, dict) and data.get("status"):
                cd = sanitize_payload_dashes(data)
                if cd.get("status") not in ("ok", "issues_found"):
                    return {**cd, "files": cached_files}
                ce, pe = list(cd.get("console_errors") or []), list(cd.get("page_errors") or [])
                ho, so = list(cd.get("horizontal_overflow") or []), list(cd.get("severe_overflow_hits") or [])
                fresh = {f.get("path"): f for f in (cd.get("files") or []) if isinstance(f, dict) and f.get("path")}
                for t in uncached:
                    rp, fp = t["raw"], t["fp"]
                    rec = fresh.get(rp)
                    bad = (
                        rec is None or len(rec.get("viewports") or {}) < 2
                        or any(e.startswith(f"{rp}: ") for e in ce + pe)
                        or any(h.startswith(f"{rp} (") for h in ho + so)
                    )
                    if bad:
                        _mark_probe_fail(web_cache, fp, _failed_fps)
                    elif web_cache is not None and fp is not None:
                        web_cache[fp] = {"rec": copy.deepcopy(rec), "deps": _collect_html_local_dep_fps(t["abs"], work_dir)}
                merged = [cached_by_raw[t["raw"]] if t["raw"] in cached_by_raw else fresh[t["raw"]] for t in targets if (t["raw"] in cached_by_raw or t["raw"] in fresh)]
                return {"status": "issues_found" if (ce or pe or ho) else "ok", "reason": "", "files": merged, "console_errors": ce, "page_errors": pe, "horizontal_overflow": ho, "severe_overflow_hits": so}
        return {**empty, "reason": "probe_failed", "files": cached_files}
    except subprocess.TimeoutExpired:
        return {**empty, "reason": "probe_timeout", "files": cached_files}
    except Exception:
        return {**empty, "reason": "probe_failed", "files": cached_files}


def _parse_ebur128_integrated_lufs(stderr_text):
    """Extract Integrated Loudness (LUFS) from FFmpeg ebur128 stderr output."""
    if not stderr_text:
        return None
    m_sum = re.search(
        r"Integrated\s+loudness:\s*\r?\n\s*I:\s*(-?\d+(?:\.\d+)?|-inf)\s*LUFS",
        stderr_text,
        re.I,
    )
    raw_val = m_sum.group(1) if m_sum else None
    if raw_val is None:
        all_hits = re.findall(r"\bI:\s*(-?\d+(?:\.\d+)?|-inf)\s*LUFS", stderr_text, re.I)
        raw_val = all_hits[-1] if all_hits else None
    if raw_val is None:
        return None
    if raw_val.lower() == "-inf":
        return float("-inf")
    try:
        return round(float(raw_val), 2)
    except ValueError:
        return None


MEDIA_INTERMEDIATE_DIRS = frozenset({"work", "raw", "stems", "tmp", "temp", "scratch", "cache"})

_NON_AUDIO_VISUAL_PHRASES_RE = re.compile(
    r"\b(?:"
    r"ambient\s+(?:occlusion|light(?:ing)?|colou?r|glow|env(?:ironment)?|shadow(?:s)?|bounce)"
    r"|soft\s+(?:shadow(?:s)?|light(?:ing)?|glow|edge(?:s)?|gradient(?:s)?|focus|blur|box|key|fill)"
    r"|low[- ]?(?:poly|latency|res(?:olution)?|fps|memory|power|contrast)"
    r"|silent(?:ly|\s+(?:qa|mode|verification|capture|probe|check|test|run|headless|execution|background))"
    r")\b",
    re.IGNORECASE,
)
_VOLUME_REDUCTION_RE = re.compile(
    r"(?:"
    r"\b(?:lower|reduce|decrease|turn\s+down|drop|cut|attenuate|dial\s+down|bring\s+down|dim|dip)\s+"
    r"(?:the\s+)?(?:[a-z0-9_.-]+\s+){0,6}(?:volume|audio|sound|loudness|gain|level|mix|music|sfx|track|bgm)\b"
    r"|\b(?:volume|audio|sound|loudness|gain|mix|music|sfx)\s+"
    r"(?:[a-z0-9_.-]+\s+){0,4}(?:lower(?:ed)?|reduc(?:ed|tion)|decreas(?:ed)?|attenuat(?:ed|ion)|quieter|softer|turned\s+down|down\s+by|cut\s+by)\b"
    r"|\b(?:baisse[rz]?|redui(?:re|s|sez|t)|diminue[rz]?|attenue[rz]?|adouci(?:r|s|sez))\s+"
    r"(?:le\s+|la\s+|l'|les\s+)?(?:[a-z0-9_.-]+\s+){0,6}(?:volume|son|audio|musique|niveau|mix|bruitage)\b"
    r")",
    re.IGNORECASE,
)
_NEGATIVE_DB_RE = re.compile(r"(?<![a-z0-9])-\s*(\d+(?:\.\d+)?)\s*db(?:fs)?\b", re.IGNORECASE)
_PEAK_CEILING_CTX_RE = re.compile(
    r"\b(?:true\s*peak|peak|ceiling|limit(?:er)?|headroom|max(?:imum)?)\b",
    re.IGNORECASE,
)
_EXPLICIT_LUFS_RE = re.compile(r"(?<![a-z0-9])(-?\d+(?:\.\d+)?)\s*lufs\b", re.IGNORECASE)
_QUIET_AMBIENT_AUDIO_RE = re.compile(
    r"(?:"
    r"\b(?:quiet|gentle|soft|subtle|low[- ]?volume|hushed|mellow|calm|whisper(?:ed|ing)?|discreet|discret|doux|douce|calme|feutre)\s+"
    r"(?:[a-z0-9_.-]+\s+){0,3}(?:audio|sound(?:scape|track|s)?|music|ambien(?:t|ce)|ambiance|bgm|mix|track|campfire|rain|forest|nature|background|son|musique)\b"
    r"|\b(?:audio|sound(?:scape|track)?|music|ambien(?:t|ce)|ambiance|bgm|mix|son|musique)\s+"
    r"(?:[a-z0-9_.-]+\s+){0,3}(?:quiet(?:er)?|gentle|soft(?:er)?|subtle|low[- ]?volume|calm|hushed|discreet|discret|doux|douce|calme|faible)\b"
    r"|\b(?:ambien(?:t|ce)\s+(?:audio|sound(?:scape)?|track|mix|music|bed|loop|noise|campfire|rain|wind|forest|nature|room|tone|hum)"
    r"|(?:campfire|rain|forest|nature|waiting|background|room|night)\s+ambien(?:t|ce)"
    r"|ambiance\s+sonore|fond\s+sonore|bruit\s+de\s+fond|asmr|lullaby|berceuse|white\s+noise|pink\s+noise|brown\s+noise|bruit\s+blanc)\b"
    r")",
    re.IGNORECASE,
)
_SILENT_OUTPUT_RE = re.compile(
    r"\b(?:"
    r"silent\s+(?:video|output|export|clip|mp4|mov|webm|audio|track)"
    r"|(?:video|output|export|clip|audio|sound|track)\s+(?:is\s+|must\s+be\s+)?(?:silent|muted?)"
    r"|mute(?:d)?\s+(?:audio|sound|track|video|output)"
    r"|(?:no|without|zero|strip(?:ped)?|remove)\s+(?:audio|sound|music|voice|narration|sfx)"
    r"|sans\s+(?:son|audio|musique)|video\s+muette|sortie\s+(?:silencieuse|muette)|audio\s+muet"
    r")\b",
    re.IGNORECASE,
)


def is_intermediate_media_path(raw_path, work_dir=None):
    """Return True when raw_path resides inside a working/intermediate media directory."""
    text = str(raw_path or "").strip()
    if not text:
        return False
    rel = ""
    if work_dir:
        abs_p = _resolve_workspace_file(text, work_dir)
        if abs_p:
            try:
                cand_rel = os.path.relpath(os.path.realpath(abs_p), os.path.realpath(work_dir))
                if cand_rel != ".." and not cand_rel.startswith(".." + os.sep):
                    rel = cand_rel
            except ValueError:
                rel = ""
    if not rel and not os.path.isabs(text):
        rel = text
    if not rel:
        norm_full = text.replace("\\", "/")
        m_ag_scratch = re.search(r"(?i)(?:^|/)\.gemini/antigravity/scratch/[^/]+/(.+)$", norm_full)
        if m_ag_scratch:
            rel = m_ag_scratch.group(1)
        else:
            tmp_root = os.path.realpath(tempfile.gettempdir()).replace("\\", "/").rstrip("/")
            if os.path.normcase(norm_full).startswith(os.path.normcase(tmp_root + "/")):
                tail = norm_full[len(tmp_root) + 1 :]
                parts_after = [p for p in tail.split("/") if p]
                rel = "/".join(parts_after[1:]) if len(parts_after) > 1 else ""
            else:
                rel = norm_full
    parts = [p.lower() for p in rel.replace("\\", "/").split("/") if p and p != "."]
    dir_parts = parts[:-1]
    return any(seg in MEDIA_INTERMEDIATE_DIRS for seg in dir_parts)


def _is_intermediate_loudness_hit(warning_text, work_dir=None):
    """Return True when a loudness warning string points to an intermediate media file."""
    text = str(warning_text or "").strip()
    if not text:
        return False
    idx = text.find(": ")
    if idx <= 0:
        return False
    return is_intermediate_media_path(text[:idx].strip(), work_dir=work_dir)


def _fold_loudness_task(raw_task):
    raw = unicodedata.normalize("NFKD", str(raw_task or ""))
    return "".join(ch for ch in raw if not unicodedata.combining(ch)).lower()


def evaluate_media_loudness_bypass(raw_task):
    """Return (bypass_bool, reason) when user explicitly requested lower/quiet/ambient/silent audio."""
    folded = _fold_loudness_task(raw_task).strip()
    if not folded:
        return False, ""
    if _VOLUME_REDUCTION_RE.search(folded):
        return True, "explicit_volume_reduction"
    for m in _NEGATIVE_DB_RE.finditer(folded):
        try:
            db_mag = float(m.group(1))
        except ValueError:
            continue
        if db_mag <= 0.0:
            continue
        ctx_start = max(0, m.start() - 28)
        ctx_end = min(len(folded), m.end() + 18)
        if _PEAK_CEILING_CTX_RE.search(folded[ctx_start:ctx_end]):
            continue
        return True, "explicit_negative_db_attenuation"
    for m in _EXPLICIT_LUFS_RE.finditer(folded):
        try:
            lufs_val = float(m.group(1))
        except ValueError:
            continue
        if abs(lufs_val - (-14.0)) > 3.0:
            return True, "explicit_custom_lufs_target"
    scrubbed = _NON_AUDIO_VISUAL_PHRASES_RE.sub(" ", folded)
    if _QUIET_AMBIENT_AUDIO_RE.search(scrubbed):
        return True, "explicit_quiet_or_ambient_audio"
    if _SILENT_OUTPUT_RE.search(scrubbed):
        return True, "explicit_silent_output"
    return False, ""


def should_bypass_media_loudness_cap(raw_task):
    """Return True when media_loudness_cap_80 should downgrade to informational per user request."""
    return evaluate_media_loudness_bypass(raw_task)[0]


_PURE_MEDIA_3D_STUDIOS = frozenset({"video_motion", "3d_webgl", "ai_visuals_brand"})
_RUNNABLE_APP_STUDIOS = frozenset({"apps_web_ui", "mobile_native", "games"})
_WEB_APP_FRAMEWORKS = frozenset({"next", "vite", "vue", "svelte", "astro", "nuxt", "@angular/core"})
_REMOTION_CONFIG_FILES = (
    "remotion.config.ts",
    "remotion.config.mts",
    "remotion.config.js",
    "remotion.config.mjs",
    "remotion.config.cjs",
)


def is_pure_media_or_3d_run(active_studios):
    """Return True when active studios are pure media/3D/brand without apps_web_ui, mobile_native, or games."""
    studios = {str(s).strip().lower() for s in (active_studios or []) if str(s).strip()}
    return bool(studios & _PURE_MEDIA_3D_STUDIOS) and not bool(studios & _RUNNABLE_APP_STUDIOS)


def is_remotion_video_target(target):
    """Return True when a runnable target is a Remotion video project rather than a web app."""
    if not target:
        return False
    if isinstance(target, dict):
        kind = str(target.get("kind") or "").strip().lower()
        if kind and kind != "web":
            return False
        root = str(target.get("root") or "").strip()
        cmd = str(target.get("command") or "").lower()
    else:
        root = str(target).strip()
        cmd = ""
    if not root and not cmd:
        return False
    pkg = {}
    if root and os.path.isdir(root):
        pkg_path = os.path.join(root, "package.json")
        if os.path.isfile(pkg_path):
            try:
                with open(pkg_path, "r", encoding="utf-8", errors="ignore") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    pkg = data
            except (OSError, ValueError):
                pkg = {}
    deps = {str(k).lower() for sec in ("dependencies", "devDependencies") for k in (pkg.get(sec) or {})}
    scripts = pkg.get("scripts") if isinstance(pkg.get("scripts"), dict) else {}
    has_remotion_dep = "remotion" in deps or any(d.startswith("@remotion/") for d in deps)
    has_remotion_config = bool(
        root and os.path.isdir(root) and any(os.path.isfile(os.path.join(root, fn)) for fn in _REMOTION_CONFIG_FILES)
    )
    has_remotion_script = any("remotion" in str(v or "").lower() for v in scripts.values())
    has_remotion_dir = bool(root and "remotion" in os.path.basename(os.path.normpath(root)).lower())
    has_remotion_cmd = "remotion" in cmd
    if not (has_remotion_dep or has_remotion_config or has_remotion_script or has_remotion_dir or has_remotion_cmd):
        return False
    if deps & _WEB_APP_FRAMEWORKS:
        dev_start = " ".join(str(scripts.get(k) or "") for k in ("dev", "start")).lower()
        if "remotion" in dev_start and not any(
            fw in dev_start for fw in ("next ", "vite", "nuxt", "astro", "ng ", "svelte")
        ):
            return True
        return False
    return True


def filter_runnable_targets_for_launch_proof(targets, active_studios=None, explicit_require_launch_proof=None):
    """Filter out pure media/3D runs and Remotion video projects from web-app launch proof checks."""
    if explicit_require_launch_proof is False:
        return []
    if explicit_require_launch_proof is None and is_pure_media_or_3d_run(active_studios):
        return []
    return [t for t in (targets or []) if not is_remotion_video_target(t)]


HEAVY_MEDIA_STUDIOS = frozenset({"video_motion", "3d_webgl", "games"})


def is_heavy_media_studios(active_studios):
    """Return True when active_studios includes a heavy-media, 3D, or game render studio."""
    studios = {str(s).strip().lower() for s in (active_studios or []) if str(s).strip()}
    return bool(studios & HEAVY_MEDIA_STUDIOS)


def format_heavy_media_render_hint(active_studios):
    """Return a concise unbuffered-output hint for heavy-media/3D/game render prompts, or ''."""
    if not is_heavy_media_studios(active_studios):
        return ""
    return (
        "Heavy-media progress logging: For long Blender/Godot/FFmpeg/Remotion/Python render or build scripts, "
        "run Python unbuffered (`python -u` or `PYTHONUNBUFFERED=1`) and print per-frame or per-pass "
        "milestones with `flush=True` so live progress continuously reaches `tasks/*.log`."
    )


def probe_video_audio_ffmpeg(
    work_dir,
    files_touched=None,
    rendered_artifacts=None,
    timeout=25,
    _ffprobe_path=None,
    _ffmpeg_path=None,
    probe_cache=None,
    _cache_stats=None,
    _failed_fps=None,
    raw_task="",
):
    """
    Opportunistic 0-token SILENT FFprobe/FFmpeg probe for video/audio deliverables.
    Checks resolution, fps, duration, audio stream, and EBU R128 loudness vs -14.0 LUFS (>3.0 LU flag).
    Excludes intermediate working directories (work/, raw/, stems/, tmp/, temp/, scratch/, cache/)
    and downgrades loudness warnings to informational when raw_task requests quiet/reduced/ambient/silent audio.
    Degrades cleanly to {"status": "skipped", "reason": ...} when absent.
    """
    loudness_bypass, bypass_reason = evaluate_media_loudness_bypass(raw_task)
    empty = {
        "status": "skipped",
        "reason": "no_media_deliverable",
        "files": [],
        "loudness_warnings": [],
        "errors": [],
        "skipped_intermediate": [],
        "loudness_cap_bypassed": bool(loudness_bypass),
        "loudness_cap_bypass_reason": bypass_reason,
    }
    media_cache = _probe_cache_bucket(probe_cache, "media")
    candidates = _dedupe_str_list(list(files_touched or []) + list(rendered_artifacts or []))
    targets, seen_abs, skipped_intermediate = [], set(), []
    for raw_p in candidates:
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        if not abs_p or not os.path.isfile(abs_p):
            continue
        fp = _file_fingerprint(abs_p)
        canon_key = fp[0] if fp is not None else os.path.normcase(os.path.realpath(abs_p))
        if canon_key in seen_abs:
            continue
        seen_abs.add(canon_key)
        _, ext = os.path.splitext(abs_p)
        if ext.lower() not in MEDIA_PROBE_EXTS:
            continue
        if is_intermediate_media_path(raw_p, work_dir=work_dir):
            skipped_intermediate.append(raw_p)
            continue
        targets.append((raw_p, abs_p, ext.lower(), fp))
        if len(targets) >= 6:
            break

    empty["skipped_intermediate"] = skipped_intermediate[:16]
    if not targets:
        return empty

    cached_by_raw, uncached = {}, []
    for item in targets:
        hit = media_cache.get(item[3]) if (media_cache is not None and item[3] is not None) else None
        if isinstance(hit, dict):
            cached_by_raw[item[0]] = {**hit, "path": item[0]}
            if isinstance(_cache_stats, dict):
                _cache_stats["hits"] = _cache_stats.get("hits", 0) + 1
        else:
            uncached.append(item)
            if isinstance(_cache_stats, dict):
                _cache_stats["misses"] = _cache_stats.get("misses", 0) + 1
    if not uncached:
        return {**empty, "status": "ok", "reason": "", "files": [cached_by_raw[t[0]] for t in targets]}

    ffprobe_exe = shutil.which("ffprobe") if _ffprobe_path is None else (_ffprobe_path or None)
    ffmpeg_exe = shutil.which("ffmpeg") if _ffmpeg_path is None else (_ffmpeg_path or None)
    if not ffprobe_exe and not ffmpeg_exe:
        return {**empty, "reason": "tool_not_installed", "files": [cached_by_raw[t[0]] for t in targets if t[0] in cached_by_raw]}

    fresh_by_raw = {}
    loudness_warnings = []
    errors = []
    total_budget = max(5.0, float(timeout))
    per_cmd_timeout = max(5.0, min(15.0, total_budget))
    deadline = time.monotonic() + total_budget

    for raw_p, abs_p, ext_low, fp in uncached:
        rem = deadline - time.monotonic()
        if rem < 1.5:
            break
        err0, warn0 = len(errors), len(loudness_warnings)
        rec = {
            "path": raw_p,
            "ext": ext_low,
            "width": 0,
            "height": 0,
            "fps": 0.0,
            "duration_s": 0.0,
            "has_audio": False,
            "video_codec": "",
            "audio_codec": "",
            "integrated_lufs": None,
            "lufs_delta": None,
        }
        if ffprobe_exe:
            try:
                pr = run_subprocess_bounded(
                    [
                        ffprobe_exe,
                        "-v",
                        "error",
                        "-show_entries",
                        "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,duration",
                        "-of",
                        "json",
                        abs_p,
                    ],
                    timeout=min(per_cmd_timeout, max(2.0, rem)),
                    text=True,
                )
                if pr.returncode != 0 or not pr.stdout.strip():
                    errors.append(f"{raw_p}: ffprobe failed to read media stream")
                    fresh_by_raw[raw_p] = rec
                    _mark_probe_fail(media_cache, fp, _failed_fps)
                    continue
                data = json.loads(pr.stdout)
                fmt = data.get("format") or {}
                rec["duration_s"] = round(float(fmt.get("duration") or 0.0), 3)
                for st in data.get("streams") or []:
                    ctype = str(st.get("codec_type") or "").lower()
                    if ctype == "video" and not rec["video_codec"]:
                        rec["video_codec"] = str(st.get("codec_name") or "")
                        rec["width"] = int(st.get("width") or 0)
                        rec["height"] = int(st.get("height") or 0)
                        rec["fps"] = _parse_ffprobe_fps(st, decimals=2)
                        if not rec["duration_s"] and st.get("duration"):
                            rec["duration_s"] = round(float(st["duration"]), 3)
                    elif ctype == "audio" and not rec["has_audio"]:
                        rec["has_audio"] = True
                        rec["audio_codec"] = str(st.get("codec_name") or "")
            except Exception as exc:
                errors.append(f"{raw_p}: ffprobe error ({str(exc)[:100]})")
                fresh_by_raw[raw_p] = rec
                _mark_probe_fail(media_cache, fp, _failed_fps)
                continue
        else:
            rec["has_audio"] = ext_low in (".wav", ".mp3", ".m4a", ".mp4", ".mov", ".webm", ".mkv")

        rem_lufs = deadline - time.monotonic()
        if rec["has_audio"] and ffmpeg_exe and rem_lufs >= 1.5:
            try:
                p_lufs = run_subprocess_bounded(
                    [
                        ffmpeg_exe,
                        "-nostats",
                        "-i",
                        abs_p,
                        "-af",
                        "ebur128=framelog=quiet",
                        "-f",
                        "null",
                        "-",
                    ],
                    timeout=min(per_cmd_timeout, max(2.0, rem_lufs)),
                    text=True,
                )
                lufs = _parse_ebur128_integrated_lufs(p_lufs.stderr or "")
                if lufs == float("-inf"):
                    rec["integrated_lufs"] = "-inf"
                    loudness_warnings.append(f"{raw_p}: silent or unmeasurable audio (-inf LUFS vs -14.0 LUFS target)")
                elif lufs is not None:
                    delta = round(abs(lufs - (-14.0)), 2)
                    rec["integrated_lufs"] = lufs
                    rec["lufs_delta"] = delta
                    if delta > 3.0:
                        loudness_warnings.append(
                            f"{raw_p}: integrated loudness {lufs:.1f} LUFS deviates by {delta:.1f} LU from -14.0 LUFS target (> 3.0 LU)"
                        )
            except Exception as exc:
                errors.append(f"{raw_p}: ffmpeg loudness error ({str(exc)[:100]})")

        fresh_by_raw[raw_p] = rec
        if len(errors) > err0 or len(loudness_warnings) > warn0:
            _mark_probe_fail(media_cache, fp, _failed_fps)
        elif not (rec["has_audio"] and ffmpeg_exe and rem_lufs < 1.5) and media_cache is not None and fp is not None:
            media_cache[fp] = dict(rec)

    probed_files = [cached_by_raw[t[0]] if t[0] in cached_by_raw else fresh_by_raw[t[0]] for t in targets if (t[0] in cached_by_raw or t[0] in fresh_by_raw)]
    status = "issues_found" if (errors or (loudness_warnings and not loudness_bypass)) else "ok"
    return {
        "status": status,
        "reason": "",
        "files": probed_files,
        "loudness_warnings": loudness_warnings[:8],
        "errors": errors[:8],
        "skipped_intermediate": skipped_intermediate[:16],
        "loudness_cap_bypassed": bool(loudness_bypass),
        "loudness_cap_bypass_reason": bypass_reason,
    }


_DIFF_SKIP_BASENAMES = frozenset({
    "foxswarm.html",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
})
_DIFF_HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")


def _should_skip_diff_file(rel_path, size_bytes=0):
    low = str(rel_path or "").replace("\\", "/").lower()
    base = os.path.basename(low)
    if base in _DIFF_SKIP_BASENAMES or low.endswith((".min.js", ".min.css", ".map")):
        return True
    _, ext = os.path.splitext(low)
    if ext not in TEXT_SCAN_EXTS:
        return True
    return size_bytes > 200 * 1024


def _extract_hunk_ranges(diff_lines, max_ranges=5):
    ranges = []
    for ln in diff_lines:
        m = _DIFF_HUNK_RE.match(ln)
        if not m:
            continue
        start = int(m.group(1))
        count = int(m.group(2)) if m.group(2) is not None else 1
        end = start + max(0, count - 1)
        ranges.append(f"L{start}" if end <= start else f"L{start}-{end}")
        if len(ranges) >= max_ranges:
            break
    return ranges


def build_preflight_change_digest(
    work_dir,
    *,
    files_touched=None,
    backup_entries=None,
    git_root=None,
    temp_git_index=None,
    base_tree_sha=None,
    run_id=None,
    round_idx=1,
    runs_dir=RUNS_DIR_PATH,
    max_file_diff_bytes=64 * 1024,
    inline_cap_chars=1300,
):
    """Build a 0-token unified diff summary + optional disk .diff file for Judges (Git and non-Git)."""
    summary_lines = []
    diff_chunks = []
    diff_stat = ""
    source = "none"
    git_checked = False

    if git_root and temp_git_index and base_tree_sha:
        try:
            cur_tree, _ = snapshot_git_tree(git_root, temp_git_index, timeout=15, include_files=False)
            if cur_tree:
                git_checked = True
                if cur_tree == base_tree_sha:
                    source = "git"
                else:
                    p_st = run_subprocess_bounded(
                        ["git", "-c", "core.quotepath=false", "diff", "--stat", base_tree_sha, cur_tree],
                        cwd=git_root,
                        timeout=12,
                        text=True,
                    )
                    if p_st.returncode == 0:
                        diff_stat = p_st.stdout.strip()[:2500]
                    p_nm = run_subprocess_bounded(
                        ["git", "-c", "core.quotepath=false", "diff", "--numstat", "--no-renames", base_tree_sha, cur_tree],
                        cwd=git_root,
                        timeout=12,
                        text=True,
                    )
                    changed_paths = []
                    if p_nm.returncode == 0:
                        for row in p_nm.stdout.splitlines():
                            parts = row.split("\t")
                            if len(parts) < 3:
                                continue
                            add_s, del_s, rel_p = parts[0], parts[1], parts[2].strip()
                            abs_p = os.path.join(git_root, *rel_p.split("/"))
                            sz = os.path.getsize(abs_p) if os.path.isfile(abs_p) else 0
                            if _should_skip_diff_file(rel_p, sz):
                                summary_lines.append(f"- {rel_p} (compiled/binary/large skipped, {sz // 1024} KB)")
                                continue
                            changed_paths.append((rel_p, add_s, del_s))
                    if changed_paths:
                        source = "git"
                        p_df = run_subprocess_bounded(
                            [
                                "git",
                                "-c",
                                "core.quotepath=false",
                                "diff",
                                "--unified=1",
                                "--no-color",
                                base_tree_sha,
                                cur_tree,
                                "--",
                                *[x[0] for x in changed_paths[:20]],
                            ],
                            cwd=git_root,
                            timeout=15,
                            text=True,
                        )
                        full_git_diff = p_df.stdout if p_df.returncode == 0 else ""
                        hunks_by_rel = {}
                        if full_git_diff.strip():
                            git_file_chunks = [
                                c.strip()
                                for c in re.split(r"(?m)^(?=diff --git )", full_git_diff.strip())
                                if c.strip()
                            ]
                            for gch in git_file_chunks:
                                diff_chunks.append(gch)
                                glines = gch.splitlines()
                                m_hdr = re.match(r"^diff --git a/(.+?) b/(.+)$", glines[0]) if glines else None
                                if m_hdr:
                                    hunks = _extract_hunk_ranges(glines)
                                    if hunks:
                                        hunks_by_rel[m_hdr.group(2).strip()] = hunks
                        for rel_p, add_s, del_s in changed_paths[:20]:
                            h_list = hunks_by_rel.get(rel_p)
                            h_txt = f" ({', '.join(h_list)})" if h_list else ""
                            summary_lines.append(f"- {rel_p} (+{add_s}/-{del_s} lines){h_txt}")
        except Exception:
            pass

    if source == "none" and backup_entries:
        real_cwd = os.path.realpath(os.path.abspath(work_dir)) if work_dir and os.path.isdir(work_dir) else ""
        seen_srcs = set()
        for entry in backup_entries:
            if not isinstance(entry, dict):
                continue
            src = entry.get("src")
            bak = entry.get("backup")
            if not src or not bak or not os.path.isfile(bak):
                continue
            key = os.path.normcase(os.path.realpath(src))
            if key in seen_srcs:
                continue
            seen_srcs.add(key)
            rel = os.path.relpath(src, real_cwd).replace("\\", "/") if real_cwd and _path_within(real_cwd, src) else os.path.basename(src)
            sz = os.path.getsize(src) if os.path.isfile(src) else 0
            if _should_skip_diff_file(rel, sz):
                if os.path.isfile(src) and os.path.getsize(bak) != sz:
                    summary_lines.append(f"- {rel} (compiled/large updated, {sz // 1024} KB)")
                continue
            try:
                old_lines = pathlib.Path(bak).read_text(encoding="utf-8", errors="ignore").splitlines()
                new_lines = pathlib.Path(src).read_text(encoding="utf-8", errors="ignore").splitlines() if os.path.isfile(src) else []
            except OSError:
                continue
            if old_lines == new_lines:
                continue
            udiff = list(difflib.unified_diff(old_lines, new_lines, fromfile=f"a/{rel}", tofile=f"b/{rel}", lineterm="", n=1))
            if not udiff:
                continue
            source = "backup"
            added = sum(1 for ln in udiff if ln.startswith("+") and not ln.startswith("+++"))
            removed = sum(1 for ln in udiff if ln.startswith("-") and not ln.startswith("---"))
            hunks = _extract_hunk_ranges(udiff)
            h_txt = f" ({', '.join(hunks)})" if hunks else ""
            summary_lines.append(f"- {rel} (+{added}/-{removed} lines){h_txt}")
            diff_chunks.append("\n".join(udiff))

        for raw_p in _dedupe_str_list(files_touched or []):
            abs_p = _resolve_workspace_file(raw_p, work_dir)
            if not abs_p or not os.path.isfile(abs_p):
                continue
            key = os.path.normcase(os.path.realpath(abs_p))
            if key in seen_srcs:
                continue
            seen_srcs.add(key)
            rel = os.path.relpath(abs_p, real_cwd).replace("\\", "/") if real_cwd and _path_within(real_cwd, abs_p) else raw_p
            sz = os.path.getsize(abs_p)
            if _should_skip_diff_file(rel, sz):
                summary_lines.append(f"- {rel} (new compiled/large file, {sz // 1024} KB)")
                continue
            try:
                new_lines = pathlib.Path(abs_p).read_text(encoding="utf-8", errors="ignore").splitlines()
            except OSError:
                continue
            source = "backup"
            summary_lines.append(f"- {rel} (new file, +{len(new_lines)} lines)")
            preview = new_lines[:60]
            diff_chunks.append(f"--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{len(preview)} @@\n" + "\n".join(f"+{ln}" for ln in preview))

    # Hunk-priority sorting: source code before tests/lockfiles; 8 KB/file cap inside 96 KB total budget
    def _chunk_priority(chunk_txt):
        first = (chunk_txt.splitlines() or [""])[0].lower()
        is_lock = any(k in first for k in ("lock", ".min.", ".map"))
        is_test = any(k in first for k in ("test_", ".test.", ".spec.", "__tests__"))
        return (2 if is_lock else (1 if is_test else 0), len(chunk_txt))

    per_file_cap = min(8 * 1024, max_file_diff_bytes) if max_file_diff_bytes and max_file_diff_bytes > 0 else 8 * 1024
    total_cap = max(max_file_diff_bytes or 0, 96 * 1024)
    prioritized = []
    truncated_files = []
    for ch in diff_chunks:
        if not ch:
            continue
        prioritized.append(ch)
    prioritized.sort(key=_chunk_priority)
    bounded_chunks = []
    for ch in prioritized:
        if len(ch) > per_file_cap:
            head = (ch.splitlines() or ["unknown"])[0][:100]
            truncated_files.append(head)
            bounded_chunks.append(ch[:per_file_cap] + "\n... (file diff truncated at 8 KB)")
        else:
            bounded_chunks.append(ch)

    combined_diff = "\n\n".join(bounded_chunks).strip()
    diff_truncated = bool(truncated_files)
    if len(combined_diff) > total_cap:
        combined_diff = combined_diff[:total_cap] + "\n... (diff capped at 96 KB)"
        diff_truncated = True

    diff_file_path = ""
    if combined_diff and run_id and runs_dir:
        try:
            t_dir = os.path.dirname(_resolve_track_file_path(run_id, "preflight", runs_dir=runs_dir))
            diff_file_path = os.path.join(t_dir, f"preflight_diff_r{int(round_idx)}.diff")
            _atomic_write_text(diff_file_path, combined_diff + "\n")
        except OSError:
            diff_file_path = ""

    inline_diff = combined_diff if (combined_diff and len(combined_diff) <= inline_cap_chars) else ""
    return {
        "source": source,
        "files_changed": len(summary_lines),
        "summary": "\n".join(summary_lines[:24]),
        "inline_diff": inline_diff,
        "diff_file_path": diff_file_path,
        "git_diff_stat": diff_stat,
        "git_checked": git_checked,
        "diff_truncated": diff_truncated,
        "diff_truncated_files": truncated_files[:12],
    }


# Machine-local settings stores that legitimately hold absolute user paths and are never published.
# Matched against a lowercased, forward-slash path; only settings-like extensions qualify so code,
# docs and READMEs living under these trees are still scanned.
_HOST_LOCAL_CONFIG_EXTS = frozenset({
    ".json", ".jsonc", ".json5", ".toml", ".yaml", ".yml", ".ini", ".cfg", ".conf", ".xml", ".plist",
})
_HOST_LOCAL_CONFIG_RES = (
    # ~/.gemini/<file> and ~/.gemini/config/<file> (plugins/ and skills/ subtrees stay publishable)
    re.compile(r"(?:^|/)\.gemini/(?:config/)?[^/]+$"),
    # ~/.gemini/mcp-servers/**/data/<file> (gateway registries and caches)
    re.compile(r"(?:^|/)\.gemini/mcp-servers/(?:[^/]+/)*data/[^/]+$"),
    # Windows per-user application settings stores (Temp and Programs hold workspaces, not settings)
    re.compile(r"(?:^|/)users/[^/]+/appdata/(?:roaming|locallow|local(?!/(?:temp|programs)/))/"),
    # macOS per-user application settings stores
    re.compile(r"(?:^|/)users/[^/]+/library/(?:application support|preferences)/"),
    # XDG per-user settings store
    re.compile(r"(?:^|/)home/[^/]+/\.config/"),
)


def is_host_local_config_path(path):
    """
    Pure check: True when `path` names a machine-local host settings file (never published).

    Single source of truth shared by the personal-path probe and by blocker conversion in
    enforce_dual_caps. No filesystem access, so results are deterministic for any string.
    """
    raw = str(path or "").strip()
    if not raw:
        return False
    norm = raw.replace("\\", "/")
    if norm.lower().startswith("file://"):
        norm = norm[7:]
    low = posixpath.normpath(norm).lower()
    if posixpath.splitext(low)[1] not in _HOST_LOCAL_CONFIG_EXTS:
        return False
    return any(rx.search(low) for rx in _HOST_LOCAL_CONFIG_RES)


def _files_identical(path_a, path_b):
    """Byte-level equality (size first, then streamed SHA-256); False on any read error."""
    try:
        if os.path.getsize(path_a) != os.path.getsize(path_b):
            return False
        digests = []
        for p in (path_a, path_b):
            h = hashlib.sha256()
            with open(p, "rb") as f:
                for chunk in iter(lambda f=f: f.read(1024 * 1024), b""):
                    h.update(chunk)
            digests.append(h.hexdigest())
        return digests[0] == digests[1]
    except OSError:
        return False


def _git_unchanged_keys(git_real, base_tree_sha, rel_to_key, timeout=10):
    """Return canonical keys whose current blob hash equals the blob recorded in base_tree_sha."""
    rels = sorted(rel_to_key)[:200]
    try:
        p_ls = run_subprocess_bounded(
            ["git", "-c", "core.quotepath=false", "ls-tree", "-r", "-z", str(base_tree_sha), "--", *rels],
            cwd=git_real,
            timeout=timeout,
            text=False,
        )
        if p_ls.returncode != 0:
            return set()
        base_blobs = {}
        for rec in (p_ls.stdout or b"").split(b"\x00"):
            meta, _, path_b = rec.partition(b"\t")
            parts = meta.split()
            if len(parts) == 3 and parts[1] == b"blob":
                base_blobs[path_b.decode("utf-8", errors="surrogateescape")] = parts[2].decode("ascii", errors="ignore")
        tracked = [r for r in rels if r in base_blobs]
        if not tracked:
            return set()
        p_h = run_subprocess_bounded(["git", "hash-object", "--", *tracked], cwd=git_real, timeout=timeout, text=True)
        hashes = (p_h.stdout or "").split() if p_h.returncode == 0 else []
        if len(hashes) != len(tracked):
            return set()
        return {rel_to_key[r] for r, h in zip(tracked, hashes) if h == base_blobs[r]}
    except (OSError, ValueError, subprocess.SubprocessError):
        return set()


def verify_unchanged_run_files(work_dir, file_paths, *, backup_entries=None, git_root=None, base_tree_sha=None, timeout=10):
    """
    Return canonical keys (normcase realpath) of files PROVEN byte-identical to their pre-run baseline.

    Baselines: the pre-run non-Git backup copy when one exists, otherwise the blob recorded in the
    pre-run Git snapshot tree. Files without any baseline (new files, files outside the backup or repo
    scope) are never reported, so leak detection fails closed on anything not positively verified.
    """
    candidates = {}
    for raw_p in _dedupe_str_list(file_paths or []):
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        if abs_p and os.path.isfile(abs_p):
            candidates.setdefault(os.path.normcase(os.path.realpath(abs_p)), abs_p)
    if not candidates:
        return set()
    backups = {}
    for entry in backup_entries or ():
        if isinstance(entry, dict) and entry.get("src") and entry.get("backup"):
            backups.setdefault(os.path.normcase(os.path.realpath(str(entry["src"]))), str(entry["backup"]))
    unchanged = {k for k, a in candidates.items() if k in backups and os.path.isfile(backups[k]) and _files_identical(backups[k], a)}
    git_real = os.path.realpath(git_root) if git_root and base_tree_sha and os.path.isdir(str(git_root)) else ""
    rel_to_key = {}
    if git_real:
        for key, abs_p in candidates.items():
            real_p = os.path.realpath(abs_p)
            if key in backups or not _path_within(git_real, real_p):
                continue
            rel = os.path.relpath(real_p, git_real).replace("\\", "/")
            if rel and not rel.startswith(".."):
                rel_to_key[rel] = key
    if rel_to_key:
        unchanged |= _git_unchanged_keys(git_real, base_tree_sha, rel_to_key, timeout=timeout)
    return unchanged


def merge_champion_files_touched(previous, current, work_dir=None, *, backup_entries=None, git_root=None, base_tree_sha=None):
    """
    Merge champion files_touched across rounds without re-unioning stale entries.

    Every path the new candidate lists is kept. An earlier path the new candidate omits is carried
    over only when it is not proven unchanged against the pre-run baseline, so later-round removals
    (reverted or never-modified files) are honored while real earlier edits stay tracked for probes
    and rollback.
    """
    cur = _dedupe_str_list(current or [])
    prev = _dedupe_str_list(previous or [])

    def _key(p):
        abs_p = _resolve_workspace_file(p, work_dir) if work_dir else None
        return os.path.normcase(os.path.realpath(abs_p)) if abs_p else p.lower()

    cur_keys = {_key(p) for p in cur}
    omitted = [p for p in prev if _key(p) not in cur_keys]
    dropped = set()
    if omitted and (backup_entries or (git_root and base_tree_sha)):
        dropped = verify_unchanged_run_files(
            work_dir, omitted, backup_entries=backup_entries, git_root=git_root, base_tree_sha=base_tree_sha
        )
    kept_prev = [p for p in prev if _key(p) in cur_keys or _key(p) not in dropped]
    return _dedupe_str_list(kept_prev + cur)


_PII_HIT_RE = re.compile(r"^(?P<path>.+?)(?::(?P<line>\d+))?: personal path leak \((?P<detail>.*)\)\s*$")
_PII_ANTI_PATTERN_PREFIX = "Personal user path leak detected on disk: "


def _parse_personal_path_hit(text):
    """Parse a probe hit (optionally prefixed by the anti-pattern label) into (path, line, detail) or None."""
    s = str(text or "").strip()
    if s.startswith(_PII_ANTI_PATTERN_PREFIX):
        s = s[len(_PII_ANTI_PATTERN_PREFIX):].strip()
    m = _PII_HIT_RE.match(s)
    if not m:
        return None
    return m.group("path").strip(), (int(m.group("line")) if m.group("line") else None), m.group("detail").strip()


def summarize_personal_path_hits(hits, exempt_files=None):
    """
    Collapse per-line personal-path hits into one human entry per file.

    Hits on host-local config files (is_host_local_config_path) or on files listed in exempt_files
    (verified unchanged during the run) are dropped. Unparseable strings are kept verbatim, deduplicated.
    """
    exempt = {str(p).strip().replace("\\", "/").lower() for p in (exempt_files or ()) if str(p).strip()}
    groups = {}
    for hit in hits or ():
        raw = str(hit or "").strip()
        if not raw:
            continue
        parsed = _parse_personal_path_hit(raw)
        if parsed is None:
            groups.setdefault("raw:" + raw.lower(), {"raw": raw})
            continue
        path, line, detail = parsed
        norm = path.replace("\\", "/").lower()
        if norm in exempt or is_host_local_config_path(path):
            continue
        g = groups.setdefault(norm, {"path": path, "lines": [], "detail": detail})
        if line is not None and line not in g["lines"]:
            g["lines"].append(line)
    out = []
    for g in groups.values():
        if "raw" in g:
            out.append(g["raw"])
            continue
        lines = sorted(g["lines"])
        if lines:
            shown = ", ".join(str(n) for n in lines[:6]) + (", ..." if len(lines) > 6 else "")
            where = f"{len(lines)} line{'' if len(lines) == 1 else 's'} ({shown})"
        else:
            where = "1 occurrence"
        sample = f", e.g. {g['detail']}" if g["detail"] else ""
        out.append(f"{g['path']}: {where}{sample}")
    return out


_FALLBACK_PII_PLACEHOLDERS = frozenset({
    "user", "username", "yourname", "your_name", "name", "example", "demo",
    "runner", "runneradmin", "ubuntu", "ci", "test", "app", "node", "admin",
})
_FALLBACK_PII_PATH_RE = re.compile(
    r"(?P<win>[A-Za-z]:[/\\]Users[/\\])(?P<win_user>[A-Za-z0-9._-]{2,40})"
    r"|(?<![A-Za-z0-9_.:-])(?P<unix>/(?:Users|home)/)(?P<unix_user>[A-Za-z0-9._-]{2,40})"
)


def scan_personal_path_leaks(content, raw_path):
    """Scan file content for personal user home path leaks via foxswarm_probes_ext (with safe fallback)."""
    if is_host_local_config_path(raw_path):
        return []
    mod = load_sibling_module("foxswarm_probes_ext")
    fn = getattr(mod, "scan_personal_path_leaks", None) if mod is not None else None
    if callable(fn):
        return list(fn(content, raw_path) or [])
    if not content:
        return []
    hits = []
    seen = set()
    for m in _FALLBACK_PII_PATH_RE.finditer(str(content)):
        prefix = m.group("win") or m.group("unix") or ""
        uname = (m.group("win_user") or m.group("unix_user") or "").strip()
        if not uname or uname.lower() in _FALLBACK_PII_PLACEHOLDERS or uname.startswith("<"):
            continue
        redacted = f"{prefix}<redacted>"
        key = (prefix.lower(), uname.lower())
        if key not in seen:
            seen.add(key)
            hits.append(f"{raw_path}: personal path leak ({redacted})")
            if len(hits) >= 6:
                break
    return hits


def probe_config_syntax_files(config_files, work_dir, probe_cache=None, failed_fps=None, cache_stats=None):
    """Delegate TOML/YAML config syntax probing to foxswarm_probes_ext (with safe fallback)."""
    mod = load_sibling_module("foxswarm_probes_ext")
    fn = getattr(mod, "probe_config_syntax_files", None) if mod is not None else None
    if callable(fn):
        try:
            res = fn(
                config_files,
                work_dir,
                probe_cache=probe_cache,
                failed_fps=failed_fps,
                cache_stats=cache_stats,
            )
            if isinstance(res, list):
                return res
        except Exception:
            return []
    return []


def probe_js_syntax_files(js_files, work_dir, node_exe, probe_cache=None, failed_fps=None, cache_stats=None):
    """Delegate JS/MJS/CJS syntax probing to foxswarm_probes_ext (with stdlib fallback)."""
    mod = load_sibling_module("foxswarm_probes_ext")
    fn = getattr(mod, "probe_js_syntax_files", None) if mod is not None else None
    if callable(fn):
        try:
            res = fn(
                js_files,
                work_dir,
                node_exe,
                probe_cache=probe_cache,
                failed_fps=failed_fps,
                cache_stats=cache_stats,
                subprocess_runner=run_subprocess_bounded,
            )
        except TypeError:
            res = fn(
                js_files,
                work_dir,
                node_exe,
                probe_cache=probe_cache,
                failed_fps=failed_fps,
                cache_stats=cache_stats,
            )
        return list(res or [])
    if not js_files or not node_exe:
        return []
    node_cache = _probe_cache_bucket(probe_cache, "node_js")
    errs = []
    for item in list(js_files)[:12]:
        if isinstance(item, (tuple, list)) and len(item) >= 2:
            raw_p, abs_p = item[0], item[1]
            fp = item[2] if len(item) >= 3 else _file_fingerprint(abs_p)
        else:
            raw_p = str(item)
            abs_p = _resolve_workspace_file(raw_p, work_dir)
            fp = _file_fingerprint(abs_p) if abs_p else None
        if not abs_p or not os.path.isfile(abs_p):
            continue
        if node_cache is not None and fp is not None and node_cache.get(fp) is True:
            if isinstance(cache_stats, dict):
                cache_stats["hits"] = cache_stats.get("hits", 0) + 1
            continue
        if isinstance(cache_stats, dict):
            cache_stats["misses"] = cache_stats.get("misses", 0) + 1
        try:
            pr = run_subprocess_bounded(
                [node_exe, "--check", abs_p],
                cwd=work_dir if work_dir and os.path.isdir(work_dir) else None,
                timeout=6,
                text=True,
            )
            if pr.returncode != 0:
                detail = ((pr.stderr or pr.stdout or "").strip().splitlines() or ["SyntaxError"])[-1]
                errs.append(f"{raw_p}: {strip_long_dashes(detail)[:140]}")
                _mark_probe_fail(node_cache, fp, failed_fps)
            elif node_cache is not None and fp is not None:
                node_cache[fp] = True
        except (OSError, subprocess.SubprocessError):
            _mark_probe_fail(node_cache, fp, failed_fps)
    return errs


def probe_typescript_tsc(ts_files, work_dir, probe_cache=None, failed_fps=None, cache_stats=None, timeout=20):
    """Delegate bounded cached tsc --noEmit probing to foxswarm_probes_ext (graceful skip when absent)."""
    mod = load_sibling_module("foxswarm_probes_ext")
    fn = getattr(mod, "probe_typescript_tsc", None) if mod is not None else None
    if callable(fn):
        try:
            res = fn(
                ts_files,
                work_dir,
                probe_cache=probe_cache,
                failed_fps=failed_fps,
                cache_stats=cache_stats,
                timeout=timeout,
                subprocess_runner=run_subprocess_bounded,
            )
        except TypeError:
            res = fn(
                ts_files,
                work_dir,
                probe_cache=probe_cache,
                failed_fps=failed_fps,
                cache_stats=cache_stats,
                timeout=timeout,
            )
        return res if isinstance(res, dict) else {"status": "skipped", "reason": "invalid_result", "errors": []}
    return {
        "status": "skipped",
        "reason": "no_ts_files" if not ts_files else "probe_unavailable",
        "errors": [],
    }


def classify_mechanical_preflight_blockers(preflight_result):
    """Classify deterministic mechanical preflight blockers eligible for 1-shot Pre-Jury auto-fix."""
    mod = load_sibling_module("foxswarm_probes_ext")
    fn = getattr(mod, "classify_mechanical_preflight_blockers", None) if mod is not None else None
    if callable(fn):
        res = fn(preflight_result)
        if isinstance(res, dict):
            return res
    pf = preflight_result if isinstance(preflight_result, dict) else {}
    blockers = []
    dashes = pf.get("disk_long_dashes") or {}
    if dashes.get("found"):
        for f in (dashes.get("files") or [])[:6]:
            if isinstance(f, dict) and f.get("path"):
                blockers.append(f"Long dash on disk: {f['path']} ({f.get('count', 1)})")
    sc = pf.get("static_checks") or {}
    for label, key in (
        ("JSON syntax error", "json_errors"),
        ("Python syntax error", "py_syntax_errors"),
        ("JS syntax error", "js_syntax_errors"),
        ("Config syntax error", "config_syntax_errors"),
        ("TypeScript error", "ts_errors"),
        ("Personal path leak", "personal_path_hits"),
        ("Secret leak", "secret_hits"),
    ):
        for item in (sc.get(key) or [])[:6]:
            blockers.append(f"{label}: {strip_long_dashes(str(item))}")
    wp = pf.get("web_probe") or {}
    if isinstance(wp, dict) and str(wp.get("status") or "").lower() != "skipped":
        for err in list(wp.get("page_errors") or [])[:4] + list(wp.get("console_errors") or [])[:4]:
            blockers.append(f"Web runtime error: {strip_long_dashes(str(err))}")
        for ov in (wp.get("severe_overflow_hits") or [])[:4]:
            blockers.append(f"Web severe horizontal overflow: {strip_long_dashes(str(ov))}")
    mp = pf.get("media_probe") or {}
    if isinstance(mp, dict) and str(mp.get("status") or "").lower() != "skipped":
        for err in (mp.get("errors") or [])[:4]:
            blockers.append(f"Media probe error: {strip_long_dashes(str(err))}")
    cdrift = pf.get("contract_drift") or {}
    if isinstance(cdrift, dict) and int(cdrift.get("drift_count") or 0) > 0:
        for iss in (cdrift.get("issues") or [])[:6]:
            blockers.append(f"Contract drift: {strip_long_dashes(str(iss))}")
    fix_brief = (
        "Resolve ONLY these deterministic mechanical preflight blockers on disk:\n"
        + "\n".join(f"- {b}" for b in blockers)
        if blockers
        else ""
    )
    return {
        "has_mechanical_blockers": bool(blockers),
        "blockers": blockers,
        "fix_brief": fix_brief,
    }


def check_cross_module_contracts(work_dir, files_touched):
    """Run 0-token cross-module import/export contract drift check via foxswarm_contracts."""
    mod = load_sibling_module("foxswarm_contracts")
    fn = getattr(mod, "check_cross_module_contracts", None) if mod is not None else None
    if callable(fn):
        try:
            res = fn(work_dir, files_touched)
            if isinstance(res, dict):
                return res
        except (OSError, ValueError, TypeError, RuntimeError):
            return {"checked_files": 0, "drift_count": 0, "issues": [], "summary_md": ""}
    return {"checked_files": 0, "drift_count": 0, "issues": [], "summary_md": ""}


def format_contract_drift_block(report):
    """Format cross-module contract drift report via foxswarm_contracts."""
    mod = load_sibling_module("foxswarm_contracts")
    fn = getattr(mod, "format_contract_drift_block", None) if mod is not None else None
    if callable(fn):
        try:
            return str(fn(report) or "")
        except (OSError, ValueError, TypeError, RuntimeError):
            return ""
    if not isinstance(report, dict) or not report.get("drift_count"):
        return ""
    summary = strip_long_dashes(str(report.get("summary_md") or "").strip())
    return f"\nCross-Module Contract Drift Gate (0-Token Check)\n{summary}\n" if summary else ""


def snapshot_round_visuals(run_dir, round_idx, verified_artifacts):
    """Save backstage-only Round N visual snapshots under <run_dir>/tracks/round_visuals/."""
    mod = load_sibling_module("foxswarm_visual_diff")
    fn = getattr(mod, "snapshot_round_visuals", None) if mod is not None else None
    if callable(fn):
        try:
            res = fn(run_dir, round_idx, verified_artifacts)
            return dict(res) if isinstance(res, dict) else {}
        except (OSError, ValueError, TypeError, RuntimeError):
            return {}
    return {}


def build_backstage_before_after_sheets(
    run_dir,
    prev_round_idx,
    curr_round_idx,
    prev_snapshots,
    curr_artifacts,
    diff_threshold_pct=0.05,
):
    """Build backstage-only Before | After visual comparison sheets strictly for Stage 3 Round 2+ Jury judges."""
    mod = load_sibling_module("foxswarm_visual_diff")
    fn = getattr(mod, "build_backstage_before_after_sheets", None) if mod is not None else None
    if callable(fn):
        try:
            res = fn(
                run_dir,
                prev_round_idx,
                curr_round_idx,
                prev_snapshots,
                curr_artifacts,
                diff_threshold_pct=diff_threshold_pct,
            )
            return list(res) if isinstance(res, list) else []
        except (OSError, ValueError, TypeError, RuntimeError):
            return []
    return []


def format_backstage_diff_block(diff_sheets):
    """Format backstage-only Before/After sheet instructions strictly for Jury judge prompts."""
    mod = load_sibling_module("foxswarm_visual_diff")
    fn = getattr(mod, "format_backstage_diff_block", None) if mod is not None else None
    if callable(fn):
        try:
            return str(fn(diff_sheets) or "")
        except (OSError, ValueError, TypeError, RuntimeError):
            return ""
    return ""


def _evict_failed_fps_from_cache(probe_cache, failed_fps):
    """Evict failed file fingerprints from all probe cache buckets including 5-tuple tsc keys."""
    if not isinstance(probe_cache, dict) or not failed_fps:
        return
    for bucket_name, b in probe_cache.items():
        if not isinstance(b, dict):
            continue
        for ffp in failed_fps:
            b.pop(ffp, None)
        if bucket_name == "tsc":
            stale_keys = [
                k
                for k in b
                if isinstance(k, tuple)
                and len(k) >= 5
                and (
                    k[2] in failed_fps
                    or k[3] in failed_fps
                    or (isinstance(k[4], tuple) and any(ffp in k[4] for ffp in failed_fps))
                    or (len(k) >= 6 and isinstance(k[5], tuple) and any(ffp in k[5] for ffp in failed_fps))
                )
            ]
            for sk in stale_keys:
                b.pop(sk, None)


def run_local_preflight_probes(
    work_dir,
    files_touched=None,
    rendered_artifacts=None,
    active_studios=None,
    apply_to_workspace=False,
    git_root=None,
    temp_git_index=None,
    base_tree_sha=None,
    raw_task="",
    backup_entries=None,
    run_id=None,
    round_idx=1,
    runs_dir=RUNS_DIR_PATH,
    require_visual_proof=None,
    probe_cache=None,
):
    """
    Deterministic 0-token local probes executed in Python BEFORE Stage 3 Judges:
    1. Real disk em-dash / en-dash scan across touched files
    2. Real visual artifact existence check on disk for visual studios
    3. Compact git diff --stat (when Git safety is enabled)
    4. Fast JSON / Python AST / ruff / JS / cached tsc syntax checks + secret & personal path scan
    5. Cross-module import/export contract drift check
    """
    studios_set = set(active_studios or [])
    is_visual_studio = bool(studios_set & VISUAL_STUDIO_IDS)
    cache_enabled = isinstance(probe_cache, dict)
    cache_ns = ("text_scan", "ruff", "node_js", "config_syntax", "tsc", "animation", "web", "media")
    buckets = {ns: (_probe_cache_bucket(probe_cache, ns) if cache_enabled else None) for ns in cache_ns}
    by_probe = {ns: {"hits": 0, "misses": 0} for ns in cache_ns}
    text_cache, ruff_cache = buckets["text_scan"], buckets["ruff"]
    text_failed_fps = set()

    disk_dash_files = []
    disk_dash_total = 0
    json_errors = []
    py_syntax_errors = []
    js_syntax_errors = []
    config_syntax_errors = []
    py_files_for_ruff = []
    js_files_for_node = []
    config_files_for_probe = []
    ts_files_for_tsc = []
    secret_hits = []
    personal_path_hits = []
    personal_path_exempt_files = []
    checked_files = []
    skipped_oversized_text = []
    seen_checked_abs = set()
    # Only files whose content changed during the run may yield disqualifying personal-path hits.
    text_scan_candidates = [
        p for p in _dedupe_str_list(files_touched or []) if os.path.splitext(p)[1].lower() in TEXT_SCAN_EXTS
    ]
    unchanged_keys = (
        verify_unchanged_run_files(
            work_dir,
            text_scan_candidates,
            backup_entries=backup_entries,
            git_root=git_root,
            base_tree_sha=base_tree_sha,
        )
        if text_scan_candidates and (backup_entries or (git_root and base_tree_sha))
        else set()
    )

    for raw_p in _dedupe_str_list(files_touched or []):
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        if not abs_p or not os.path.isfile(abs_p):
            continue
        fp = _file_fingerprint(abs_p)
        canon_key = fp[0] if fp is not None else os.path.normcase(os.path.realpath(abs_p))
        if canon_key in seen_checked_abs:
            continue
        seen_checked_abs.add(canon_key)
        _, ext = os.path.splitext(abs_p)
        ext_low = ext.lower()
        checked_files.append(raw_p)
        if ext_low not in TEXT_SCAN_EXTS:
            continue
        raw_norm_low = str(raw_p or "").replace("\\", "/").lower()
        base_low = os.path.basename(raw_norm_low)
        is_generated_bundle = (
            base_low in _DIFF_SKIP_BASENAMES
            or raw_norm_low.endswith((".min.js", ".min.css", ".bundle.js", ".bundle.mjs", ".map"))
            or ext_low in (".html", ".htm")
        )
        is_real_code_source = (
            not is_generated_bundle
            and ext_low in (".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts")
            and (fp is None or fp[2] <= 10 * 1024 * 1024)
        )
        if is_real_code_source:
            if ext_low == ".py":
                py_files_for_ruff.append((abs_p, fp))
            elif ext_low in (".js", ".mjs", ".cjs"):
                js_files_for_node.append((raw_p, abs_p, fp))
            elif ext_low in (".ts", ".tsx", ".mts", ".cts"):
                ts_files_for_tsc.append((raw_p, abs_p, fp))
        if fp is not None and fp[2] > 512 * 1024:
            skipped_oversized_text.append(raw_p)
            if ext_low == ".py" and is_real_code_source:
                try:
                    with open(abs_p, "r", encoding="utf-8", errors="ignore") as f:
                        ast.parse(f.read(), filename=abs_p)
                except (SyntaxError, ValueError) as exc:
                    lineno = getattr(exc, "lineno", None) or 1
                    msg = getattr(exc, "msg", None) or str(exc)
                    py_syntax_errors.append(f"{raw_p}:{lineno}: {str(msg)[:140]}")
                except OSError:
                    pass
            continue
        if ext_low in (".toml", ".yml", ".yaml"):
            config_files_for_probe.append((raw_p, abs_p, fp))
        pii_exempt = is_host_local_config_path(abs_p) or canon_key in unchanged_keys
        if pii_exempt:
            personal_path_exempt_files.append(raw_p)
        if text_cache is not None and fp is not None and text_cache.get(fp) is True:
            by_probe["text_scan"]["hits"] += 1
            continue
        by_probe["text_scan"]["misses"] += 1
        try:
            with open(abs_p, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
        except OSError:
            continue
        d0, s0, pii0, j0, p0 = (
            disk_dash_total,
            len(secret_hits),
            len(personal_path_hits),
            len(json_errors),
            len(py_syntax_errors),
        )

        dscan = detect_long_dashes(content)
        if dscan["found"]:
            disk_dash_total += dscan["count"]
            disk_dash_files.append({
                "path": raw_p,
                "count": dscan["count"],
                "samples": dscan["samples"][:2],
            })

        for pat_name, pat_re in SECRET_LEAK_PATTERNS:
            if pat_re.search(content):
                secret_hits.append(f"{raw_p} ({pat_name})")

        if not pii_exempt:
            personal_path_hits.extend(scan_personal_path_leaks(content, raw_p))

        if ext_low == ".json":
            try:
                json.loads(content)
            except Exception as exc:
                json_errors.append(f"{raw_p}: {str(exc)[:120]}")
        elif ext_low == ".py":
            try:
                ast.parse(content, filename=abs_p)
            except (SyntaxError, ValueError) as exc:
                lineno = getattr(exc, "lineno", None) or 1
                msg = getattr(exc, "msg", None) or str(exc)
                py_syntax_errors.append(f"{raw_p}:{lineno}: {str(msg)[:140]}")
        if (
            disk_dash_total > d0
            or len(secret_hits) > s0
            or len(personal_path_hits) > pii0
            or len(json_errors) > j0
            or len(py_syntax_errors) > p0
        ):
            _mark_probe_fail(text_cache, fp, text_failed_fps)
        elif text_cache is not None and fp is not None:
            text_cache[fp] = True

    if cache_enabled and text_failed_fps:
        _evict_failed_fps_from_cache(probe_cache, text_failed_fps)

    uncached_py = []
    for abs_p, fp in py_files_for_ruff[:12]:
        if ruff_cache is not None and fp is not None and ruff_cache.get(fp) is True and fp not in text_failed_fps:
            by_probe["ruff"]["hits"] += 1
        else:
            uncached_py.append((abs_p, fp))
            by_probe["ruff"]["misses"] += 1

    ruff_failed_fps, node_failed_fps, config_failed_fps, tsc_failed_fps = set(), set(), set(), set()
    anim_failed_fps, web_failed_fps, media_failed_fps = set(), set(), set()

    def _run_ruff_check():
        if not uncached_py:
            return []
        ruff_exe = shutil.which("ruff")
        if not ruff_exe:
            return []
        try:
            pr = run_subprocess_bounded(
                [ruff_exe, "check", "--no-cache", "--output-format", "concise", *[p for p, _ in uncached_py]],
                cwd=work_dir if os.path.isdir(work_dir) else None,
                timeout=12,
                text=True,
            )
            if pr.returncode == 0:
                if ruff_cache is not None:
                    for _, fp in uncached_py:
                        if fp is not None and fp not in text_failed_fps:
                            ruff_cache[fp] = True
                return []
            if pr.returncode == 1 and pr.stdout.strip():
                failed_reals, clean_parse = _parse_ruff_failed_reals(pr.stdout, uncached_py, work_dir)
                for _, fp in uncached_py:
                    if not clean_parse or (fp is not None and (fp[0] in failed_reals or fp in text_failed_fps)):
                        _mark_probe_fail(ruff_cache, fp, ruff_failed_fps)
                    elif ruff_cache is not None and fp is not None:
                        ruff_cache[fp] = True
                return [ln.strip() for ln in pr.stdout.strip().splitlines()[:8]]
            for _, fp in uncached_py:
                _mark_probe_fail(ruff_cache, fp, ruff_failed_fps)
            if pr.returncode != 0 and pr.stdout.strip():
                return [ln.strip() for ln in pr.stdout.strip().splitlines()[:8]]
        except Exception:
            for _, fp in uncached_py:
                _mark_probe_fail(ruff_cache, fp, ruff_failed_fps)
        return []

    def _run_node_js_syntax():
        if not js_files_for_node:
            return []
        node_exe = _resolve_stable_node_exe()
        if not node_exe:
            return []
        js_raw_list = [raw_p for raw_p, _, _ in js_files_for_node[:12]]
        return probe_js_syntax_files(
            js_raw_list,
            work_dir,
            node_exe,
            probe_cache=probe_cache,
            failed_fps=node_failed_fps,
            cache_stats=by_probe["node_js"],
        )

    def _run_tsc_check():
        if not ts_files_for_tsc:
            return {"status": "skipped", "reason": "no_ts_files", "errors": []}
        ts_raw_list = [raw_p for raw_p, _, _ in ts_files_for_tsc[:16]]
        return probe_typescript_tsc(
            ts_raw_list,
            work_dir,
            probe_cache=probe_cache,
            failed_fps=tsc_failed_fps,
            cache_stats=by_probe["tsc"],
            timeout=20,
        )

    verified_artifacts = []
    missing_artifacts = []
    seen_art_abs = set()
    for raw_a in _dedupe_str_list(rendered_artifacts or []):
        abs_a = _resolve_workspace_file(raw_a, work_dir)
        _, ext = os.path.splitext(abs_a or "")
        if abs_a and os.path.isfile(abs_a) and os.path.getsize(abs_a) > 0 and ext.lower() in VISUAL_ARTIFACT_EXTS:
            canon_a = os.path.normcase(os.path.realpath(abs_a))
            if canon_a not in seen_art_abs:
                seen_art_abs.add(canon_a)
                verified_artifacts.append(abs_a)
        else:
            missing_artifacts.append(raw_a)

    def _run_digest():
        return build_preflight_change_digest(
            work_dir,
            files_touched=files_touched,
            backup_entries=backup_entries,
            git_root=git_root,
            temp_git_index=temp_git_index,
            base_tree_sha=base_tree_sha,
            run_id=run_id,
            round_idx=round_idx,
            runs_dir=runs_dir,
        )

    def _run_anim():
        return probe_animated_media_assets(
            files_touched=files_touched, rendered_artifacts=rendered_artifacts, work_dir=work_dir,
            require_fluid=is_animation_quality_task(raw_task), probe_cache=probe_cache,
            _cache_stats=by_probe["animation"], _failed_fps=anim_failed_fps,
        )

    def _run_web():
        return probe_web_deliverable_headless(
            work_dir=work_dir, files_touched=files_touched, rendered_artifacts=rendered_artifacts,
            probe_cache=probe_cache, _cache_stats=by_probe["web"], _failed_fps=web_failed_fps,
        )

    def _run_media():
        return probe_video_audio_ffmpeg(
            work_dir=work_dir, files_touched=files_touched, rendered_artifacts=rendered_artifacts,
            probe_cache=probe_cache, _cache_stats=by_probe["media"], _failed_fps=media_failed_fps,
            raw_task=raw_task,
        )

    def _run_contracts():
        if not checked_files:
            return {"checked_files": 0, "drift_count": 0, "issues": [], "summary_md": ""}
        return check_cross_module_contracts(work_dir, checked_files)

    def _run_config_syntax():
        if not config_files_for_probe:
            return []
        return probe_config_syntax_files(
            [raw_p for raw_p, _, _ in config_files_for_probe[:20]],
            work_dir,
            probe_cache=probe_cache,
            failed_fps=config_failed_fps,
            cache_stats=by_probe["config_syntax"],
        )

    all_probe_candidates = _dedupe_str_list(list(files_touched or []) + list(rendered_artifacts or []))
    has_digest_work = bool((git_root and temp_git_index and base_tree_sha) or backup_entries)
    has_anim_targets = any(os.path.splitext(p)[1].lower() in ANIMATION_MEDIA_EXTS for p in all_probe_candidates)
    has_web_targets = any(os.path.splitext(p)[1].lower() in WEB_PROBE_EXTS for p in all_probe_candidates)
    has_media_targets = any(os.path.splitext(p)[1].lower() in MEDIA_PROBE_EXTS for p in all_probe_candidates)
    active_subproc_tasks = (
        int(has_digest_work)
        + int(has_anim_targets)
        + int(bool(uncached_py))
        + int(bool(js_files_for_node))
        + int(bool(ts_files_for_tsc))
        + int(has_web_targets)
        + int(has_media_targets)
        + int(bool(checked_files))
        + int(bool(config_files_for_probe))
    )

    if active_subproc_tasks >= 2:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, active_subproc_tasks)) as pool:
            f_digest = pool.submit(_run_digest) if has_digest_work else None
            f_anim = pool.submit(_run_anim) if has_anim_targets else None
            f_ruff = pool.submit(_run_ruff_check) if uncached_py else None
            f_js = pool.submit(_run_node_js_syntax) if js_files_for_node else None
            f_tsc = pool.submit(_run_tsc_check) if ts_files_for_tsc else None
            f_web = pool.submit(_run_web) if has_web_targets else None
            f_media = pool.submit(_run_media) if has_media_targets else None
            f_contracts = pool.submit(_run_contracts) if checked_files else None
            f_config = pool.submit(_run_config_syntax) if config_files_for_probe else None
            change_digest = f_digest.result() if f_digest is not None else _run_digest()
            anim_probe = f_anim.result() if f_anim is not None else _run_anim()
            ruff_issues = f_ruff.result() if f_ruff is not None else []
            js_syntax_errors = f_js.result() if f_js is not None else []
            tsc_probe = f_tsc.result() if f_tsc is not None else _run_tsc_check()
            web_probe = f_web.result() if f_web is not None else _run_web()
            media_probe = f_media.result() if f_media is not None else _run_media()
            contract_drift = f_contracts.result() if f_contracts is not None else _run_contracts()
            config_syntax_errors = f_config.result() if f_config is not None else []
    else:
        change_digest = _run_digest()
        anim_probe = _run_anim()
        ruff_issues = _run_ruff_check()
        js_syntax_errors = _run_node_js_syntax()
        tsc_probe = _run_tsc_check()
        web_probe = _run_web()
        media_probe = _run_media()
        contract_drift = _run_contracts()
        config_syntax_errors = _run_config_syntax()

    if cache_enabled:
        all_failed_fps = (
            text_failed_fps
            | ruff_failed_fps
            | node_failed_fps
            | config_failed_fps
            | tsc_failed_fps
            | anim_failed_fps
            | web_failed_fps
            | media_failed_fps
        )
        _evict_failed_fps_from_cache(probe_cache, all_failed_fps)

    ts_errors = (
        list(
            tsc_probe.get("errors")
            or tsc_probe.get("ts_errors")
            or tsc_probe.get("diagnostics")
            or []
        )
        if isinstance(tsc_probe, dict) and tsc_probe.get("status") != "skipped"
        else []
    )

    diff_stat = change_digest.get("git_diff_stat") or ""
    if not diff_stat and not change_digest.get("git_checked") and git_root and temp_git_index and base_tree_sha:
        try:
            diff_stat = get_git_diff_stat(git_root, temp_git_index, base_tree_sha, timeout=15)
        except Exception:
            diff_stat = ""

    truncated_coverage = {}
    if len(py_files_for_ruff) > 12:
        truncated_coverage["py_files"] = len(py_files_for_ruff) - 12
    if len(js_files_for_node) > 12:
        truncated_coverage["js_files"] = len(js_files_for_node) - 12
    if len(ts_files_for_tsc) > 16:
        truncated_coverage["ts_files"] = len(ts_files_for_tsc) - 16
    if len(config_files_for_probe) > 20:
        truncated_coverage["config_files"] = len(config_files_for_probe) - 20

    return {
        "files_checked_count": len(checked_files),
        "disk_long_dashes": {
            "found": disk_dash_total > 0,
            "total_count": disk_dash_total,
            "files": disk_dash_files[:6],
        },
        "visual_artifacts": {
            "required": (
                bool(apply_to_workspace and is_visual_studio)
                if require_visual_proof is None
                else bool(require_visual_proof)
            ),
            "verified": verified_artifacts[:24],
            "missing": missing_artifacts[:24],
        },
        "animation_quality": anim_probe,
        "web_probe": web_probe,
        "media_probe": media_probe,
        "tsc_probe": tsc_probe,
        "contract_drift": contract_drift,
        "static_checks": {
            "json_errors": json_errors[:6],
            "py_syntax_errors": py_syntax_errors[:6],
            "js_syntax_errors": js_syntax_errors[:6],
            "config_syntax_errors": config_syntax_errors[:6],
            "ts_errors": ts_errors[:8],
            "ruff_issues": ruff_issues,
            "secret_hits": secret_hits[:6],
            "personal_path_hits": personal_path_hits[:24],
            "personal_path_exempt_files": personal_path_exempt_files[:24],
        },
        "git_diff_stat": diff_stat,
        "change_digest": {
            "source": change_digest.get("source", "none"),
            "files_changed": change_digest.get("files_changed", 0),
            "summary": change_digest.get("summary", ""),
            "inline_diff": change_digest.get("inline_diff", ""),
            "diff_file_path": change_digest.get("diff_file_path", ""),
            "diff_truncated": bool(change_digest.get("diff_truncated", False)),
            "diff_truncated_files": list(change_digest.get("diff_truncated_files") or []),
        },
        "probe_coverage": {
            "truncated": truncated_coverage,
            "skipped_oversized": _dedupe_str_list(
                skipped_oversized_text
                + sum((list(v.get("skipped_oversized") or []) for v in by_probe.values()), [])
            )[:12],
        },
        "probe_cache_stats": {
            "enabled": cache_enabled,
            "hits": sum(v["hits"] for v in by_probe.values()),
            "misses": sum(v["misses"] for v in by_probe.values()),
            "by_probe": by_probe,
        },
    }


def _has_dash_ap(entries, disk_only=False):
    for entry in entries:
        nx = normalize_text(entry)
        if not any(t in nx for t in ("long dash", "em-dash", "em dash", "en-dash", "en dash", "tiret long")):
            continue
        is_disk = any(loc in nx for loc in ("on disk", "sur disque"))
        if is_disk == disk_only:
            return True
    return False


def _coerce_int_score(val, default=0):
    if val is None or isinstance(val, bool):
        return default
    try:
        return max(0, min(100, int(round(float(val)))))
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# DUAL CODE-ENFORCED SCORE CAPS & ROUND RANKING
# ---------------------------------------------------------------------------
def enforce_dual_caps(
    verdicts,
    strict_proof=True,
    strict_benchmark=True,
    deliverable_text="",
    disk_dash_hits=None,
    require_visual_proof=False,
    verified_visual_artifacts=None,
    static_errors=None,
    animation_quality=None,
    web_probe=None,
    media_probe=None,
    contract_drift=None,
    launch_proof=None,
    raw_task="",
    active_studios=None,
    work_dir=None,
):
    """
    Hard code-level enforcement on judge verdicts:
    1. Missing/false concrete_proof_verified (defaults False!) when strict_proof=True -> cap 80/100.
    2. Visual studio with apply_to_workspace=True and zero verified visual artifacts on disk
       when require_visual_proof=True -> cap 80/100 (`visual_proof_cap_80`).
       Runnable app, site or game changed without a valid launch proof -> cap 80/100 (`launch_proof_cap_80`).
    3. Missing/false world_benchmark_passed (defaults False!) when strict_benchmark=True -> cap 80/100.
    4. Non-empty anti_patterns_triggered, deterministic text/disk long-dash hit, or fatal static
       syntax/secret/web-runtime/media-corrupt hit when strict_benchmark=True -> cap 75/100 and inject blockers.
    5. Personal-path hits are summarized into one entry per file; host-local config files and files
       verified unchanged during the run (static_errors["personal_path_exempt_files"]) never cap.
    Every graded verdict carries score, score_before_cap (int or None), caps_applied and cap_reasons.
    """
    dash_scan = detect_long_dashes(deliverable_text)
    disk_dash = disk_dash_hits if isinstance(disk_dash_hits, dict) else {"found": False, "total_count": 0, "files": []}
    static_err = static_errors if isinstance(static_errors, dict) else {}
    anim_q = animation_quality if isinstance(animation_quality, dict) else {}
    low_fps_hits = list(anim_q.get("low_fps_hits") or [])
    wp = web_probe if isinstance(web_probe, dict) and web_probe.get("status") != "skipped" else {}
    web_err_hits = list(wp.get("page_errors") or []) + list(wp.get("console_errors") or [])
    web_severe_ov = list(wp.get("severe_overflow_hits") or [])
    mp = media_probe if isinstance(media_probe, dict) and media_probe.get("status") != "skipped" else {}
    media_err_hits = list(mp.get("errors") or [])
    raw_media_lufs_hits = list(mp.get("loudness_warnings") or [])
    media_lufs_bypass = bool(mp.get("loudness_cap_bypassed")) or should_bypass_media_loudness_cap(raw_task)
    media_lufs_hits = (
        []
        if media_lufs_bypass
        else [hit for hit in raw_media_lufs_hits if not _is_intermediate_loudness_hit(hit, work_dir=work_dir)]
    )
    launch_proof_exempt = False
    if isinstance(launch_proof, dict) and launch_proof.get("required") and not launch_proof.get("ok"):
        if active_studios and is_pure_media_or_3d_run(active_studios):
            launch_proof_exempt = True
        elif isinstance(launch_proof.get("apps"), list) and launch_proof["apps"]:
            failed_apps = [a for a in launch_proof["apps"] if isinstance(a, dict) and not a.get("ok")]
            launch_proof_exempt = bool(failed_apps) and all(is_remotion_video_target(a) for a in failed_apps)
        elif is_remotion_video_target(launch_proof):
            launch_proof_exempt = True
    cdrift = contract_drift if isinstance(contract_drift, dict) else {}
    drift_count = int(cdrift.get("drift_count") or 0)
    guards_mod = load_sibling_module("foxswarm_harness_guards")
    parse_opt_score = getattr(guards_mod, "parse_optional_score", None) if guards_mod is not None else None
    pii_exempt_files = list(static_err.get("personal_path_exempt_files") or [])
    adjusted = []

    for v in verdicts:
        item = dict(v)
        parsed_raw = parse_opt_score(item.get("score")) if callable(parse_opt_score) else None
        if callable(parse_opt_score) and parsed_raw is None:
            item["graded"] = False
            item["caps_applied"] = []
            item["cap_reasons"] = []
            item["score_before_cap"] = None
            item["blocking_issues"] = [strip_long_dashes(x) for x in _dedupe_str_list(clean_issue_list(item.get("blocking_issues")))]
            adjusted.append(item)
            continue
        item["graded"] = True
        raw_score = parsed_raw if parsed_raw is not None else _coerce_int_score(item.get("score", 0), default=0)
        proof_ok = bool(item.get("concrete_proof_verified", False))
        bench_default = False if strict_benchmark else True
        bench_ok = bool(item.get("world_benchmark_passed", bench_default))

        clean_blockers = clean_issue_list(item.get("blocking_issues"))
        clean_anti_patterns = clean_issue_list(item.get("anti_patterns_triggered"))
        # Judge-copied per-line personal-path hits are pooled with probe hits and summarized per file.
        judge_pii_aps = [ap for ap in clean_anti_patterns if _parse_personal_path_hit(ap) is not None]
        clean_anti_patterns = [ap for ap in clean_anti_patterns if _parse_personal_path_hit(ap) is None]
        judge_ap_count = len(clean_anti_patterns)
        clean_minor = clean_issue_list(item.get("minor_polish_issues"))

        summary_text = item.get("verdict_summary") or item.get("verdict_fr") or item.get("verdict") or ""
        if summary_text:
            clean_sum = strip_long_dashes(str(summary_text).strip())
            item["verdict_summary"] = clean_sum
            item["verdict_fr"] = clean_sum
        strengths_raw = item.get("strengths") or item.get("points_forts_fr") or []
        if isinstance(strengths_raw, list):
            clean_st = [strip_long_dashes(str(x).strip()) for x in strengths_raw if str(x).strip()]
            item["strengths"] = clean_st
            item["points_forts_fr"] = clean_st
        lessons_raw = item.get("durable_lessons") or item.get("durable_lessons_fr") or []
        if isinstance(lessons_raw, list):
            clean_ls = [strip_long_dashes(str(x).strip()) for x in lessons_raw if str(x).strip()]
            item["durable_lessons"] = clean_ls
            item["durable_lessons_fr"] = clean_ls

        if dash_scan["found"]:
            cnt = int(dash_scan["count"])
            noun = "occurrence" if cnt == 1 else "occurrences"
            dash_msg = f"Forbidden long dash detected automatically in deliverable ({cnt} {noun})."
            if not _has_dash_ap(clean_anti_patterns, disk_only=False):
                clean_anti_patterns.append(dash_msg)

        if disk_dash.get("found"):
            file_list = ", ".join(f["path"] for f in (disk_dash.get("files") or [])[:4])
            cnt = int(disk_dash.get("total_count", 0))
            noun = "occurrence" if cnt == 1 else "occurrences"
            disk_msg = f"Forbidden long dash detected on disk ({cnt} {noun}) in: {file_list}"
            if not _has_dash_ap(clean_anti_patterns, disk_only=True):
                clean_anti_patterns.append(disk_msg)

        for sec in (static_err.get("secret_hits") or []):
            clean_anti_patterns.append(f"Potential secret or API key detected on disk: {sec}")
        pii_summaries = summarize_personal_path_hits(
            list(static_err.get("personal_path_hits") or []) + judge_pii_aps,
            exempt_files=pii_exempt_files,
        )
        for pii in pii_summaries:
            clean_anti_patterns.append(f"{_PII_ANTI_PATTERN_PREFIX}{pii}")
        for syn in (
            list(static_err.get("json_errors") or [])
            + list(static_err.get("py_syntax_errors") or [])
            + list(static_err.get("js_syntax_errors") or [])
            + list(static_err.get("config_syntax_errors") or [])
            + list(static_err.get("ts_errors") or [])
        ):
            clean_blockers.append(f"Syntax error detected by local probe: {syn}")

        item["concrete_proof_verified"] = proof_ok
        item["world_benchmark_passed"] = bench_ok
        item["anti_patterns_triggered"] = [strip_long_dashes(x) for x in _dedupe_str_list(clean_anti_patterns)]
        item["minor_polish_issues"] = [strip_long_dashes(x) for x in _dedupe_str_list(clean_minor)]

        capped_score = raw_score
        caps_applied = []
        cap_reason_pairs = []

        def _apply_cap(cap_id, limit, reason, _caps=caps_applied, _reasons=cap_reason_pairs):
            _caps.append(cap_id)
            _reasons.append((limit, f"{reason} ({limit} cap)"))
            return limit

        pii_file_count = len(pii_summaries)
        pii_reason = f"Personal path leak in {pii_file_count} changed file{'' if pii_file_count == 1 else 's'}"

        # Minor polish issues deduct -1 pt each (max -3), never triggering an unfair hard 75/80 cap
        if item["minor_polish_issues"]:
            penalty = min(3, len(item["minor_polish_issues"]))
            capped_score = max(0, capped_score - penalty)

        if strict_proof and not proof_ok:
            capped_score = min(capped_score, _apply_cap("proof_cap_80", 80, "No verified execution or visual proof"))
            clean_blockers.append(
                "Auto-cap 80/100 applied: no verified execution or visual proof provided."
            )

        if require_visual_proof and not (verified_visual_artifacts or []):
            capped_score = min(capped_score, _apply_cap("visual_proof_cap_80", 80, "No rendered visual artifact verified on disk"))
            clean_blockers.append(
                "Auto-cap 80/100 applied: no rendered visual artifact (PNG, screenshot, or SVG) verified on disk."
            )

        if isinstance(launch_proof, dict) and launch_proof.get("required") and not launch_proof.get("ok") and not launch_proof_exempt:
            capped_score = min(capped_score, _apply_cap("launch_proof_cap_80", 80, "The app was never proven to start"))
            clean_blockers.append(f"Auto-cap 80/100 applied: {launch_proof.get('reason')}. Start it for real and write the launch proof file.")

        if strict_benchmark and not bench_ok:
            capped_score = min(capped_score, _apply_cap("benchmark_cap_80", 80, "World benchmark standard not met"))
            clean_blockers.append(
                "Auto-cap 80/100 applied: world benchmark standard not met."
            )

        if strict_benchmark and item["anti_patterns_triggered"]:
            capped_score = min(capped_score, 75)
            caps_applied.append("anti_pattern_cap_75")
            ap_reasons = []
            if pii_summaries:
                ap_reasons.append(pii_reason)
            if dash_scan["found"] or disk_dash.get("found"):
                ap_reasons.append("Forbidden long dash found")
            if static_err.get("secret_hits"):
                ap_reasons.append("Potential secret or API key on disk")
            if judge_ap_count:
                ap_reasons.append(f"Judge flagged {judge_ap_count} anti-pattern{'' if judge_ap_count == 1 else 's'}")
            for reason in ap_reasons or ["Disqualifying anti-pattern"]:
                cap_reason_pairs.append((75, f"{reason} (75 cap)"))
            for ap in item["anti_patterns_triggered"]:
                clean_blockers.append(f"Disqualifying anti-pattern: {ap}")
        else:
            if static_err.get("secret_hits"):
                capped_score = min(capped_score, _apply_cap("secret_leak_cap_75", 75, "Potential secret or API key on disk"))
                for sec in (static_err.get("secret_hits") or []):
                    clean_blockers.append(f"Potential secret or API key detected on disk: {sec}")
            if pii_summaries:
                capped_score = min(capped_score, _apply_cap("personal_path_cap_75", 75, pii_reason))
                for pii in pii_summaries:
                    clean_blockers.append(f"{_PII_ANTI_PATTERN_PREFIX}{pii}")

        if (
            static_err.get("json_errors")
            or static_err.get("py_syntax_errors")
            or static_err.get("js_syntax_errors")
            or static_err.get("config_syntax_errors")
            or static_err.get("ts_errors")
        ):
            capped_score = min(capped_score, _apply_cap("static_syntax_cap_75", 75, "Syntax error found by local probe"))

        if strict_benchmark and low_fps_hits:
            capped_score = min(capped_score, _apply_cap("animation_fluidity_cap_75", 75, "Choppy animation below fluidity minimum"))
            for hit in low_fps_hits:
                clean_blockers.append(
                    f"Choppy animation detected by local probe (75/100 cap): {hit}"
                )

        if strict_benchmark and web_err_hits:
            capped_score = min(capped_score, _apply_cap("web_runtime_cap_75", 75, "Web runtime or console error"))
            for hit in web_err_hits:
                clean_blockers.append(
                    f"Web runtime/console error detected by headless probe (75/100 cap): {hit}"
                )

        if strict_benchmark and web_severe_ov:
            capped_score = min(capped_score, _apply_cap("web_overflow_cap_80", 80, "Severe horizontal overflow"))
            for hit in web_severe_ov:
                clean_blockers.append(
                    f"Severe horizontal overflow detected by headless probe (80/100 cap): {hit}"
                )

        if strict_benchmark and media_err_hits:
            capped_score = min(capped_score, _apply_cap("media_corrupt_cap_75", 75, "Corrupt or unreadable media file"))
            for hit in media_err_hits:
                clean_blockers.append(
                    f"Corrupt or unreadable media file detected by ffprobe (75/100 cap): {hit}"
                )

        if strict_benchmark and media_lufs_hits:
            capped_score = min(capped_score, _apply_cap("media_loudness_cap_80", 80, "Audio loudness off the -14 LUFS target"))
            for hit in media_lufs_hits:
                clean_blockers.append(
                    f"Audio loudness outside -14 LUFS target detected by ffmpeg (80/100 cap): {hit}"
                )

        if strict_benchmark and drift_count > 0:
            capped_score = min(
                capped_score,
                _apply_cap("contract_drift_cap_75", 75, f"Cross-module contract drift ({drift_count} issue{'' if drift_count == 1 else 's'})"),
            )
            clean_blockers.append(
                f"Cross-module contract drift detected by local probe (75/100 cap): {drift_count} issue(s)"
            )

        # Contract: score_before_cap is an int when the engine lowered the score, else None.
        item["score_before_cap"] = raw_score if capped_score < raw_score else None
        item["score"] = capped_score
        # Preserve and clamp the 3 real Jury sub-scores (Engineering / Design / Polish) when provided
        sub_before_cap = {}
        for sub_k in ("score_engineering", "score_design", "score_polish"):
            if item.get(sub_k) is not None:
                raw_sub = item[sub_k]
                if isinstance(raw_sub, bool):
                    item.pop(sub_k, None)
                    continue
                try:
                    sub_v = max(0, min(100, int(round(float(raw_sub)))))
                    sub_before_cap[sub_k] = sub_v
                    if caps_applied and sub_v > capped_score + 5:
                        sub_v = min(sub_v, capped_score + 5)
                    item[sub_k] = sub_v
                except (TypeError, ValueError):
                    item.pop(sub_k, None)
        if sub_before_cap and any(item.get(k) != v for k, v in sub_before_cap.items()):
            item["sub_scores_before_cap"] = sub_before_cap
        item["caps_applied"] = caps_applied
        # Binding (lowest) caps first so the UI's top 3 reasons explain the final score.
        item["cap_reasons"] = _dedupe_str_list(r for _, r in sorted(cap_reason_pairs, key=lambda pair: pair[0]))
        item["blocking_issues"] = [strip_long_dashes(x) for x in _dedupe_str_list(clean_blockers)]
        adjusted.append(item)

    return adjusted


def enforce_proof_cap(verdicts, strict_proof):
    """Backward-compatible v3.0 wrapper calling enforce_dual_caps with proof cap only."""
    return enforce_dual_caps(verdicts, strict_proof=strict_proof, strict_benchmark=False)


def compute_round_ranking(verdicts):
    """Compute round aggregate metrics and Keep/Discard ranking tuple."""
    if not verdicts:
        return {
            "min_score": 0,
            "avg_score": 0.0,
            "blocking_total": 999,
            "all_proofs_verified": False,
            "all_benchmarks_passed": False,
            "proof_caps_triggered": 0,
            "benchmark_caps_triggered": 0,
            "anti_patterns_caught": 0,
            "rank_tuple": (0, -999, 0.0, 0),
        }

    graded_verdicts = [v for v in verdicts if v.get("graded", True) is not False]
    ungraded_count = len(verdicts) - len(graded_verdicts)
    if not graded_verdicts:
        return {
            "min_score": 0,
            "avg_score": 0.0,
            "blocking_total": 999,
            "all_proofs_verified": False,
            "all_benchmarks_passed": False,
            "proof_caps_triggered": 0,
            "benchmark_caps_triggered": 0,
            "anti_patterns_caught": 0,
            "ungraded_count": ungraded_count,
            "rank_tuple": (0, -999, 0.0, 0),
        }

    scores = [_coerce_int_score(v.get("score", 0), default=0) for v in graded_verdicts]
    min_score = min(scores)
    avg_score = round(sum(scores) / len(scores), 2)
    blocking_total = sum(len(v.get("blocking_issues") or []) for v in graded_verdicts)
    all_proofs = all(bool(v.get("concrete_proof_verified", False)) for v in graded_verdicts)
    all_bench = all(bool(v.get("world_benchmark_passed", True)) for v in graded_verdicts)
    proof_caps = sum(
        1
        for v in graded_verdicts
        if "proof_cap_80" in (v.get("caps_applied") or [])
        or "visual_proof_cap_80" in (v.get("caps_applied") or [])
        or "launch_proof_cap_80" in (v.get("caps_applied") or [])
    )
    bench_caps = sum(1 for v in graded_verdicts if "benchmark_cap_80" in (v.get("caps_applied") or []))
    ap_caught = sum(len(v.get("anti_patterns_triggered") or []) for v in graded_verdicts)

    rank_tuple = (min_score, -blocking_total, avg_score, int(all_bench))
    return {
        "min_score": min_score,
        "avg_score": avg_score,
        "blocking_total": blocking_total,
        "all_proofs_verified": all_proofs,
        "all_benchmarks_passed": all_bench,
        "proof_caps_triggered": proof_caps,
        "benchmark_caps_triggered": bench_caps,
        "anti_patterns_caught": ap_caught,
        "ungraded_count": ungraded_count,
        "rank_tuple": rank_tuple,
    }


# ---------------------------------------------------------------------------
# DOMAIN-TAGGED PERSISTENT MEMORY (BACKWARD-COMPATIBLE WITH V3.0)
# ---------------------------------------------------------------------------
_MEMORY_HEADER_RE = re.compile(
    r"^##\s+\[(?P<stamp>[^\]]+)\]\s*(?:\[studios:(?P<studios>[^\]]+)\]\s*)?(?P<title>.*)$"
)


def parse_memory_blocks(raw_text):
    """Parse lessons_learned.md into structured blocks, treating untagged v3.0 entries as ['global']."""
    if not raw_text:
        return []
    blocks = []
    parts = re.split(r"(?m)^(?=##\s+)", raw_text)
    for part in parts:
        chunk = part.strip()
        if not chunk.startswith("## "):
            continue
        first_line = chunk.splitlines()[0].strip()
        m = _MEMORY_HEADER_RE.match(first_line)
        if m:
            stamp = m.group("stamp").strip()
            raw_studios = m.group("studios")
            studios = (
                [s.strip() for s in raw_studios.split(",") if s.strip()]
                if raw_studios
                else ["global"]
            )
            title = m.group("title").strip()
        else:
            stamp = ""
            studios = ["global"]
            title = first_line[3:].strip()
        is_permanent = "regles permanentes de base" in normalize_text(title)
        blocks.append(
            {
                "stamp": stamp,
                "studios": studios,
                "title": title,
                "is_permanent": is_permanent,
                "raw": chunk,
            }
        )
    return blocks


def extract_task_stack_tokens(raw_task, active_studios=None, files_touched=None):
    """Extract normalized stack/domain tokens for smart memory ranking via foxswarm_memory."""
    mod = load_sibling_module("foxswarm_memory")
    fn = getattr(mod, "extract_task_stack_tokens", None) if mod is not None else None
    if callable(fn):
        return set(fn(raw_task, active_studios=active_studios, files_touched=files_touched) or ())
    tokens = set()
    for tok in re.findall(r"[a-z0-9_.-]{3,}", normalize_text(raw_task or "")):
        tokens.add(tok)
    for s in active_studios or ():
        ns = normalize_text(s).strip()
        if ns:
            tokens.add(ns)
    for fp in files_touched or ():
        ext = os.path.splitext(str(fp or ""))[1].lower().lstrip(".")
        if ext:
            tokens.add(ext)
    return tokens


def rank_memory_lessons(memory_blocks, raw_task, active_studios=None, files_touched=None, top_k=5):
    """Rank parsed memory blocks by stack/studio relevance, recency, and recurrence."""
    if not memory_blocks:
        return []
    mod = load_sibling_module("foxswarm_memory")
    fn = getattr(mod, "rank_memory_lessons", None) if mod is not None else None
    if callable(fn):
        return list(
            fn(
                memory_blocks,
                raw_task,
                active_studios=active_studios,
                files_touched=files_touched,
                top_k=top_k,
            )
            or []
        )
    active_set = set(active_studios or ())
    scored = []
    for idx, b in enumerate(memory_blocks):
        if not isinstance(b, dict):
            continue
        studios = set(b.get("studios") or ())
        score = (
            (10 if b.get("is_permanent") else 0)
            + (5 if (active_set & studios) else 0)
            + (2 if "global" in studios else 0)
        )
        scored.append((score, idx, b))
    scored.sort(key=lambda x: (-x[0], -x[1]))
    return [x[2] for x in scored[: max(1, int(top_k or 5))]]


def load_memory_lessons(
    active_studios=None,
    max_chars=5500,
    memory_path=MEMORY_FILE_PATH,
    raw_task=None,
    files_touched=None,
    top_k=5,
    include_permanent=True,
    min_relevance=0.0,
):
    """
    Load persistent lessons prioritizing permanent/[global] blocks first (when include_permanent=True),
    then smart stack-ranked lessons (when raw_task/files_touched are provided) or studio-matched
    newest-first blocks strictly within max_chars.
    """
    limit = max(0, int(max_chars or 0))
    if limit <= 0 or not memory_path or not os.path.exists(memory_path):
        return ""
    try:
        with open(memory_path, "r", encoding="utf-8", errors="ignore") as f:
            raw = f.read().strip()
    except OSError:
        return ""
    if not raw:
        return ""

    blocks = parse_memory_blocks(raw)
    if not blocks:
        if not include_permanent:
            return ""
        return raw[-limit:] if len(raw) > limit else raw

    permanent = [b for b in blocks if b["is_permanent"]] if include_permanent else []
    non_permanent = [b for b in blocks if not b["is_permanent"]]
    rel_floor = max(0.0, float(min_relevance or 0.0))

    if raw_task is not None or files_touched is not None:
        ranked = rank_memory_lessons(
            non_permanent,
            raw_task or "",
            active_studios=active_studios,
            files_touched=files_touched,
            top_k=top_k,
        )
        if rel_floor > 0.0 and ranked:
            filtered_ranked = []
            for b in ranked:
                if not isinstance(b, dict) or not b.get("raw"):
                    continue
                bd = b.get("score_breakdown")
                if isinstance(bd, dict):
                    tf_ov = float(bd.get("tf_overlap", 0.0) or 0.0)
                    st_aff = float(bd.get("studio_affinity", 0.0) or 0.0)
                    if tf_ov < rel_floor and st_aff <= 0.0:
                        continue
                filtered_ranked.append(b)
            ordered = permanent + filtered_ranked
        elif ranked:
            ordered = permanent + [b for b in ranked if isinstance(b, dict) and b.get("raw")]
        elif rel_floor > 0.0:
            ordered = permanent
        else:
            ordered = permanent + list(reversed(non_permanent))[: max(1, int(top_k or 5))]
    else:
        active_set = set(active_studios or [])
        global_blocks = [b for b in non_permanent if "global" in b["studios"]]
        matching_blocks = [
            b for b in non_permanent
            if "global" not in b["studios"] and bool(active_set & set(b["studios"]))
        ]
        other_blocks = [
            b for b in non_permanent
            if "global" not in b["studios"] and not (active_set & set(b["studios"]))
        ]

        # Order: permanent base rules, global lessons (newest first), studio-matched (newest first),
        # then recent general lessons if space remains.
        ordered = permanent + list(reversed(global_blocks)) + list(reversed(matching_blocks)) + list(reversed(other_blocks))

    selected = []
    used = 0
    for b in ordered:
        text = b["raw"]
        sep = 2 if selected else 0
        if used + sep + len(text) > limit:
            if not selected:
                trimmed = truncate_clean_boundary(text, limit)
                if trimmed:
                    selected.append(trimmed)
                    used = len(trimmed)
                break
            continue
        selected.append(text)
        used += sep + len(text)

    return "\n\n".join(selected)


def append_memory_lessons(
    task_title,
    lessons,
    studios=None,
    max_per_studio=20,
    max_total=100,
    memory_path=MEMORY_FILE_PATH,
):
    """Append domain-tagged durable lessons with locking, path scrubbing, and per-studio retention."""
    if not lessons:
        return False
    os.makedirs(os.path.dirname(memory_path), exist_ok=True)
    header = "# Lecons persistantes de l'Arene Qualite Maximale\n\n"
    guards_mod = load_sibling_module("foxswarm_harness_guards")
    scrub_fn = getattr(guards_mod, "scrub_personal_paths", None) if guards_mod is not None else None
    lock_ctx_fn = getattr(guards_mod, "atomic_lockfile", None) if guards_mod is not None else None

    def _scrub(txt):
        cleaned = strip_long_dashes(str(txt or ""))
        return scrub_fn(cleaned) if callable(scrub_fn) else cleaned

    def _do_append():
        existing_blocks = []
        if os.path.exists(memory_path):
            with open(memory_path, "r", encoding="utf-8", errors="ignore") as f:
                raw = f.read()
            existing_blocks = parse_memory_blocks(raw)

        stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
        clean_title = truncate_clean_boundary(_scrub(task_title).replace("\n", " ").strip(), 90, suffix="")
        clean_items = []
        for item in lessons[:4]:
            s = _scrub(item).strip()
            if s:
                clean_items.append(f"- {s}")
        if not clean_items:
            return False

        studio_tags = _dedupe_str_list(studios or ["global"])
        tag_str = ",".join(studio_tags)
        new_raw = f"## [{stamp}] [studios:{tag_str}] {clean_title}\n" + "\n".join(clean_items)
        existing_blocks.append(
            {
                "stamp": stamp,
                "studios": studio_tags,
                "title": clean_title,
                "is_permanent": False,
                "raw": new_raw,
            }
        )

        permanent = [b for b in existing_blocks if b["is_permanent"]]
        dynamic = [b for b in existing_blocks if not b["is_permanent"]]

        # Weighted per-studio retention (recency + secondary tag presence + recurrence hint)
        counts_by_tag = {}
        kept_reversed = []
        for b in reversed(dynamic):
            primary_tag = b["studios"][0] if b["studios"] else "global"
            c = counts_by_tag.get(primary_tag, 0)
            if c < max_per_studio:
                kept_reversed.append(b)
                counts_by_tag[primary_tag] = c + 1
        kept_dynamic = list(reversed(kept_reversed))[-max_total:]

        final_blocks = permanent + kept_dynamic
        content = header + "\n\n".join(b["raw"] for b in final_blocks) + "\n"
        _atomic_write_text(memory_path, content)
        return True

    if callable(lock_ctx_fn):
        with lock_ctx_fn(f"{memory_path}.lock"):
            return _do_append()
    return _do_append()


def _atomic_write_text(target_path, content):
    parent = os.path.dirname(os.path.abspath(target_path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
        for retry_idx in range(3):
            try:
                os.replace(tmp_path, target_path)
                return
            except PermissionError:
                if retry_idx == 2:
                    raise
                time.sleep(0.02 * (retry_idx + 1))
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


# ---------------------------------------------------------------------------
# HARDENED NON-DESTRUCTIVE GIT TREE CHECKPOINT & ROLLBACK
# ---------------------------------------------------------------------------
GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"


def is_git_repo(work_dir):
    try:
        p = run_subprocess_bounded(
            ["git", "rev-parse", "--is-inside-work-tree"],
            cwd=work_dir,
            timeout=15,
            text=True,
        )
        return p.returncode == 0 and p.stdout.strip().lower() == "true"
    except Exception:
        return False


def get_git_root(work_dir):
    try:
        p = run_subprocess_bounded(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=work_dir,
            timeout=15,
            text=True,
        )
        return p.stdout.strip() if p.returncode == 0 and p.stdout.strip() else work_dir
    except Exception:
        return work_dir


def detect_git_repo_root(work_dir):
    """Detect Git work-tree and toplevel root in ONE subprocess spawn."""
    try:
        p = run_subprocess_bounded(
            ["git", "rev-parse", "--is-inside-work-tree", "--show-toplevel"],
            cwd=work_dir,
            timeout=15,
            text=True,
        )
        lines = [ln.strip() for ln in (p.stdout or "").splitlines() if ln.strip()]
        if p.returncode == 0 and len(lines) >= 2 and lines[0].lower() == "true":
            return True, lines[1]
    except Exception:
        pass
    return False, None


def _resolve_git_index_path(repo_root, timeout=15):
    """Resolve real Git index path safely across normal repos, worktrees, and submodules."""
    direct_git = os.path.join(repo_root, ".git")
    if os.path.isdir(direct_git) and os.path.isfile(os.path.join(direct_git, "index")):
        return os.path.join(direct_git, "index")
    env = os.environ.copy()
    env.pop("GIT_INDEX_FILE", None)
    try:
        p = run_subprocess_bounded(
            ["git", "rev-parse", "--git-path", "index"],
            cwd=repo_root,
            env=env,
            timeout=timeout,
            text=True,
        )
        if p.returncode == 0 and p.stdout.strip():
            raw_idx = p.stdout.strip()
            return raw_idx if os.path.isabs(raw_idx) else os.path.normpath(os.path.join(repo_root, raw_idx))
    except Exception:
        pass
    return os.path.join(repo_root, ".git", "index")


def snapshot_git_tree(repo_root, temp_index_path, timeout=60, include_files=True):
    """Capture full working-tree snapshot (tracked + untracked) without touching real Git index or git log."""
    env = os.environ.copy()
    env["GIT_INDEX_FILE"] = temp_index_path
    try:
        real_idx = _resolve_git_index_path(repo_root, timeout=min(15, timeout))
        if real_idx and os.path.isfile(real_idx):
            shutil.copy2(real_idx, temp_index_path)
        elif os.path.exists(temp_index_path):
            os.remove(temp_index_path)

        p_add = run_subprocess_bounded(
            ["git", "add", "-A"],
            cwd=repo_root,
            env=env,
            timeout=timeout,
            text=True,
        )
        if p_add.returncode != 0:
            return None, set()
        p_tree = run_subprocess_bounded(
            ["git", "write-tree"],
            cwd=repo_root,
            env=env,
            timeout=timeout,
            text=True,
        )
        if p_tree.returncode != 0:
            return None, set()
        tree_sha = p_tree.stdout.strip()
        if not include_files:
            return tree_sha, set()
        p_ls = run_subprocess_bounded(
            ["git", "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", "-z", tree_sha],
            cwd=repo_root,
            env=env,
            timeout=timeout,
            text=False,
        )
        files = set()
        if p_ls.returncode == 0 and p_ls.stdout:
            files = {x.decode("utf-8", errors="surrogateescape") for x in p_ls.stdout.split(b"\x00") if x}
        return tree_sha, files
    except (OSError, subprocess.SubprocessError):
        return None, set()


def _prune_empty_parent_dirs(abs_file_path, repo_root):
    """Safely prune empty directories left after removing discarded untracked files."""
    norm_root = os.path.normcase(os.path.abspath(repo_root))
    cur = os.path.dirname(os.path.abspath(abs_file_path))
    while cur and os.path.normcase(cur) != norm_root:
        if os.path.basename(cur) == ".git":
            break
        try:
            os.rmdir(cur)
        except OSError:
            break
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent


def restore_git_tree(repo_root, temp_index_path, target_tree_sha, target_files, timeout=60):
    """Restore workspace cleanly to target_tree_sha (including empty tree), removing extra files and empty dirs."""
    if not target_tree_sha:
        return False
    cur_tree, current_files = snapshot_git_tree(repo_root, temp_index_path, timeout=timeout)
    target_set = set(target_files or set())
    remove_ok = cur_tree is not None
    extra_files = (current_files - target_set) if cur_tree is not None else set()
    for rel_path in extra_files:
        abs_path = os.path.join(repo_root, *rel_path.split("/"))
        if os.path.isfile(abs_path) or os.path.islink(abs_path):
            try:
                os.remove(abs_path)
                _prune_empty_parent_dirs(abs_path, repo_root)
            except OSError:
                remove_ok = False
    env = os.environ.copy()
    env["GIT_INDEX_FILE"] = temp_index_path
    if target_tree_sha == GIT_EMPTY_TREE_SHA or not target_set:
        try:
            run_subprocess_bounded(
                ["git", "read-tree", "--empty"],
                cwd=repo_root,
                env=env,
                timeout=min(15, timeout),
                text=True,
            )
        except Exception:
            pass
        return remove_ok
    try:
        p_chk = run_subprocess_bounded(
            ["git", "checkout", target_tree_sha, "--", "."],
            cwd=repo_root,
            env=env,
            timeout=timeout,
            text=True,
        )
        return p_chk.returncode == 0 and remove_ok
    except (OSError, subprocess.SubprocessError):
        return False


def get_git_diff_stat(repo_root, temp_index_path, base_tree_sha, timeout=30):
    """Return compact git diff --stat between base_tree_sha and current working tree."""
    if not base_tree_sha:
        return ""
    cur_tree, _ = snapshot_git_tree(repo_root, temp_index_path, timeout=timeout, include_files=False)
    if not cur_tree or cur_tree == base_tree_sha:
        return ""
    try:
        p = run_subprocess_bounded(
            ["git", "-c", "core.quotepath=false", "diff", "--stat", base_tree_sha, cur_tree],
            cwd=repo_root,
            timeout=timeout,
            text=True,
        )
        return p.stdout.strip()[:2500] if p.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


# ---------------------------------------------------------------------------
# ATOMIC CRASH-SAFE CHECKPOINTING & RESUME (OUTSIDE TARGET WORKSPACE)
# ---------------------------------------------------------------------------
def create_run_id(task):
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    slug = re.sub(r"[^a-z0-9]+", "_", normalize_text(task)[:32]).strip("_") or "mission"
    rand = secrets.token_hex(2)
    return f"{stamp}_{slug}_{rand}"


def get_checkpoint_path(run_id, runs_dir=RUNS_DIR_PATH):
    safe_id = re.sub(r"[^a-zA-Z0-9_.-]", "_", str(run_id))
    return os.path.join(runs_dir, safe_id, "arena_state.json")


def get_live_events_path(run_id, runs_dir=RUNS_DIR_PATH):
    safe_id = re.sub(r"[^a-zA-Z0-9_.-]", "_", str(run_id))
    return os.path.join(runs_dir, safe_id, "live_events.jsonl")


def append_live_event(run_id, event_type, payload=None, runs_dir=RUNS_DIR_PATH):
    """Append one compact, dash-sanitized JSONL real-time telemetry event for FoxSwarm."""
    try:
        path = get_live_events_path(run_id, runs_dir=runs_dir)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        record = {
            "ts": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds"),
            "run_id": str(run_id),
            "type": str(event_type),
        }
        if isinstance(payload, dict):
            record["data"] = sanitize_payload_dashes(payload)
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
        with open(path, "a", encoding="utf-8", newline="\n") as f:
            f.write(line)
            f.flush()
        return path
    except Exception:
        return None


def update_latest_run_pointer(run_id, status, raw_task="", extra=None, runs_dir=RUNS_DIR_PATH):
    """Atomically write runs/latest_run.json so FoxSwarm detects active runs instantly."""
    try:
        os.makedirs(runs_dir, exist_ok=True)
        ptr_path = os.path.join(runs_dir, "latest_run.json")
        payload = {
            "run_id": str(run_id),
            "status": str(status),
            "raw_task": strip_long_dashes(str(raw_task))[:240],
            "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        }
        if isinstance(extra, dict):
            payload.update(sanitize_payload_dashes(extra))
        _atomic_write_text(ptr_path, json.dumps(payload, indent=2, ensure_ascii=False))
        return ptr_path
    except Exception:
        return None


def _is_protected_paused_quota_run(run_dir_path):
    """Return True when a run directory is paused on quota and must be protected from pruning."""
    state_path = os.path.join(run_dir_path, "arena_state.json")
    if os.path.isfile(state_path):
        try:
            with open(state_path, "r", encoding="utf-8") as f:
                st_data = json.load(f)
            if isinstance(st_data, dict):
                status = str(st_data.get("status") or "").strip().lower()
                phase_done = str(st_data.get("phase_completed") or "").strip().lower()
                if status == "paused_quota":
                    return True
                if phase_done == "done" or bool(status):
                    return False
        except (OSError, ValueError, TypeError):
            pass
    ckpt_path = os.path.join(run_dir_path, "resume_checkpoint.json")
    if os.path.isfile(ckpt_path):
        try:
            with open(ckpt_path, "r", encoding="utf-8") as f:
                ck_data = json.load(f)
            if isinstance(ck_data, dict):
                if str(ck_data.get("status") or "").strip().lower() == "paused_quota":
                    return True
        except (OSError, ValueError, TypeError):
            pass
    return False


def prune_old_runs(runs_dir=RUNS_DIR_PATH, max_runs=20, keep_run_id=None):
    """Keep at most max_runs newest checkpoint directories inside runs_dir (protecting paused_quota runs)."""
    if not os.path.isdir(runs_dir):
        return 0
    entries = []
    for name in os.listdir(runs_dir):
        full = os.path.join(runs_dir, name)
        if os.path.isdir(full):
            try:
                mtime = os.path.getmtime(full)
            except OSError:
                mtime = 0.0
            entries.append((mtime, name, full))
    entries.sort(reverse=True)
    removed = 0
    for idx, (_, name, full) in enumerate(entries):
        if idx < max_runs:
            continue
        if keep_run_id and name == keep_run_id:
            continue
        if _is_protected_paused_quota_run(full):
            continue
        shutil.rmtree(full, ignore_errors=True)
        removed += 1
    return removed


def save_checkpoint(run_id, state_dict, runs_dir=RUNS_DIR_PATH, max_runs=20):
    """Atomically persist workflow state outside target Git workspace."""
    path = get_checkpoint_path(run_id, runs_dir=runs_dir)
    payload = dict(state_dict)
    payload["run_id"] = run_id
    payload["updated_at"] = datetime.datetime.now().isoformat(timespec="seconds")
    _atomic_write_text(path, json.dumps(payload, indent=2, ensure_ascii=False))
    prune_old_runs(runs_dir=runs_dir, max_runs=max_runs, keep_run_id=run_id)
    return path


def load_checkpoint(run_id, runs_dir=RUNS_DIR_PATH):
    """Load an existing crash-safe checkpoint by run_id."""
    path = get_checkpoint_path(run_id, runs_dir=runs_dir)
    if not os.path.isfile(path):
        raise FileNotFoundError(f"Checkpoint not found for run_id={run_id!r}: {path}")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


# ---------------------------------------------------------------------------
# QUOTA AUTO-RESUME & TRACK CHECKPOINTING RE-EXPORTS (VIA SIBLING LOADER)
# ---------------------------------------------------------------------------
class _FallbackQuotaExhaustedError(RuntimeError):
    """Fallback QuotaExhaustedError matching foxswarm_quota.QuotaExhaustedError API."""

    def __init__(self, reason, raw_error="", retry_after_s=0, resume_at_iso="", stage_id="", role=""):
        clean = strip_long_dashes(str(reason or "Quota limit reached"))[:240]
        super().__init__(clean)
        self.reason = clean
        self.raw_error = str(raw_error or "")
        self.retry_after_s = max(0, int(retry_after_s or 0))
        self.resume_at_iso = str(resume_at_iso or "")
        self.stage_id = str(stage_id or "")
        self.role = str(role or "")


def get_quota_module():
    """Load the sibling foxswarm_quota module via CWD-independent sibling loader."""
    return load_sibling_module("foxswarm_quota")


_initial_quota_mod = get_quota_module()
QuotaExhaustedError = getattr(_initial_quota_mod, "QuotaExhaustedError", _FallbackQuotaExhaustedError)


_FALLBACK_QUOTA_PATTERNS = (
    "quota",
    "resource_exhausted",
    "http 429",
    "code 429",
    "status 429",
    "429 too many requests",
    "too many requests",
    "rate limit",
    "rate_limit",
    "exhausted your capacity",
    "model_capacity_exhausted",
    "insufficient_quota",
    "usage limit",
    "daily limit",
    "credit balance",
)

_FALLBACK_RESET_HM_RE = re.compile(
    r"(?:after|in)\s+(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?|s)?)?\s*)?(?:(\d+)\s*s(?:ec(?:onds?|s)?)?)?",
    re.IGNORECASE,
)


def is_quota_or_rate_limit_error(error_text):
    """Return True when error_text represents a quota exhaustion or rate-limit failure."""
    mod = get_quota_module()
    fn = getattr(mod, "is_quota_or_rate_limit_error", None) if mod is not None else None
    if callable(fn):
        return bool(fn(error_text))
    msg = str(error_text or "").lower()
    if not msg:
        return False
    return any(tok in msg for tok in _FALLBACK_QUOTA_PATTERNS)


def parse_quota_reset_delay_s(
    error_text,
    now_epoch=None,
    default_wait_s=900,
    min_wait_s=30,
    max_wait_s=21600,
    buffer_s=30,
    attempt=0,
):
    """Parse quota reset delay and ISO ETA from an error message via foxswarm_quota."""
    mod = get_quota_module()
    fn = getattr(mod, "parse_quota_reset_delay_s", None) if mod is not None else None
    if callable(fn):
        return fn(
            error_text,
            now_epoch=now_epoch,
            default_wait_s=default_wait_s,
            min_wait_s=min_wait_s,
            max_wait_s=max_wait_s,
            buffer_s=buffer_s,
            attempt=attempt,
        )
    now_ts = float(now_epoch) if now_epoch is not None else time.time()
    min_w = max(1, int(min_wait_s))
    max_w = max(min_w, int(max_wait_s))
    buf_s = max(0, int(buffer_s))
    att = max(0, int(attempt))
    base_delay_s = max(min_w, int(default_wait_s)) * (2 ** min(att, 4))
    source = "default"
    text = str(error_text or "")
    for m in _FALLBACK_RESET_HM_RE.finditer(text):
        h_s, m_s, s_s = m.group(1), m.group(2), m.group(3)
        if h_s or m_s or s_s:
            cand_s = int(h_s or 0) * 3600 + int(m_s or 0) * 60 + int(s_s or 0)
            if cand_s > 0:
                base_delay_s = cand_s
                source = "relative_duration"
                break
    delay_s = max(min_w, min(max_w, int(base_delay_s) + buf_s))
    resume_at_iso = datetime.datetime.fromtimestamp(
        now_ts + delay_s, tz=datetime.timezone.utc
    ).isoformat(timespec="seconds").replace("+00:00", "Z")
    return {
        "delay_s": int(delay_s),
        "base_delay_s": int(base_delay_s),
        "buffer_s": int(buf_s),
        "source": source,
        "resume_at_iso": resume_at_iso,
    }


def sanitize_quota_reason(error_text, max_chars=240):
    """Sanitize a quota error string into a concise, dash-free reason."""
    mod = get_quota_module()
    fn = getattr(mod, "sanitize_quota_reason", None) if mod is not None else None
    if callable(fn):
        return str(fn(error_text, max_chars=max_chars) or "")
    cleaned = re.sub(r"\s+", " ", strip_long_dashes(str(error_text or ""))).strip()
    if not cleaned:
        return "Quota limit reached"
    return truncate_clean_boundary(cleaned, max(32, int(max_chars or 240)))


def compute_file_sha256(file_path):
    """Compute (sha256_hex, size_bytes) for a file on disk."""
    mod = get_quota_module()
    fn = getattr(mod, "compute_file_sha256", None) if mod is not None else None
    if callable(fn):
        return fn(file_path)
    h = hashlib.sha256()
    total = 0
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
            total += len(chunk)
    return h.hexdigest(), total


def get_resume_checkpoint_path(run_id, runs_dir=RUNS_DIR_PATH):
    """Return runs/<run_id>/resume_checkpoint.json path via foxswarm_quota."""
    mod = get_quota_module()
    fn = getattr(mod, "get_resume_checkpoint_path", None) if mod is not None else None
    if callable(fn):
        return fn(run_id, runs_dir)
    safe_id = re.sub(r"[^a-zA-Z0-9_.-]", "_", str(run_id))
    return os.path.join(runs_dir, safe_id, "resume_checkpoint.json")


def get_cancel_sentinel_path(run_id, runs_dir=RUNS_DIR_PATH):
    """Return runs/<run_id> cancel sentinel file path via foxswarm_quota."""
    mod = get_quota_module()
    fn = getattr(mod, "get_cancel_sentinel_path", None) if mod is not None else None
    if callable(fn):
        return fn(run_id, runs_dir)
    safe_id = re.sub(r"[^a-zA-Z0-9_.-]", "_", str(run_id))
    return os.path.join(runs_dir, safe_id, "cancel.sentinel")


def is_run_cancelled_sentinel(run_id, runs_dir=RUNS_DIR_PATH):
    """Return True when the run cancel sentinel file exists on disk."""
    mod = get_quota_module()
    fn = getattr(mod, "is_run_cancelled_sentinel", None) if mod is not None else None
    if callable(fn):
        return bool(fn(run_id, runs_dir))
    return os.path.isfile(get_cancel_sentinel_path(run_id, runs_dir=runs_dir))


def build_resume_checkpoint(*args, **kwargs):
    """Build a structured resume checkpoint dict via foxswarm_quota (signature-adaptive)."""
    mod = get_quota_module()
    fn = getattr(mod, "build_resume_checkpoint", None) if mod is not None else None
    if callable(fn):
        if args:
            return fn(*args, **kwargs)
        try:
            sig = inspect.signature(fn)
            params = sig.parameters
            has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
            if has_var_kw:
                res = fn(**kwargs)
            else:
                aliases = {
                    "task": ("raw_task", "task"),
                    "raw_task": ("raw_task", "task"),
                    "cwd": ("workspace_cwd", "cwd"),
                    "workspace_cwd": ("workspace_cwd", "cwd"),
                    "stage": ("paused_stage", "current_stage", "stage"),
                    "paused_stage": ("paused_stage", "current_stage", "stage"),
                    "current_stage": ("paused_stage", "current_stage", "stage"),
                    "retry_after_s": ("resume_after_s", "retry_after_s"),
                    "resume_after_s": ("resume_after_s", "retry_after_s"),
                    "auto_resume_enabled": ("auto_resume_enabled", "auto_resume"),
                }
                matched = {}
                for pname, param in params.items():
                    if pname in kwargs:
                        matched[pname] = kwargs[pname]
                        continue
                    for alt in aliases.get(pname, ()):
                        if alt in kwargs:
                            matched[pname] = kwargs[alt]
                            break
                res = fn(**matched)
            if isinstance(res, dict):
                out = dict(res)
                for k, v in kwargs.items():
                    if k not in out:
                        out[k] = v
                if "status" in kwargs and str(kwargs.get("status") or "").strip():
                    explicit_st = str(kwargs["status"]).strip().lower()
                    out["status"] = explicit_st
                    if explicit_st != "paused_quota":
                        out["quota_pause"] = None
                        if not kwargs.get("quota_reason"):
                            out["quota_reason"] = ""
                return out
            return res
        except TypeError:
            pass
    payload = dict(kwargs)
    status_val = str(payload.get("status") or "paused_quota").strip().lower() or "paused_quota"
    payload["status"] = status_val
    if status_val != "paused_quota":
        payload["quota_pause"] = None
    payload.setdefault("updated_at", datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"))
    payload.setdefault("completed_tracks", [])
    payload.setdefault("pending_tracks", [])
    payload.setdefault("completed_groups", [])
    payload.setdefault("current_round", 0)
    return payload


def save_resume_checkpoint(run_id, checkpoint, runs_dir=RUNS_DIR_PATH):
    """Atomically write runs/<run_id>/resume_checkpoint.json via foxswarm_quota."""
    mod = get_quota_module()
    fn = getattr(mod, "save_resume_checkpoint", None) if mod is not None else None
    if callable(fn):
        return fn(run_id, checkpoint, runs_dir)
    path = get_resume_checkpoint_path(run_id, runs_dir=runs_dir)
    payload = dict(checkpoint) if isinstance(checkpoint, dict) else {}
    payload["run_id"] = str(run_id)
    payload["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    _atomic_write_text(path, json.dumps(payload, indent=2, ensure_ascii=False))
    return path


def load_resume_checkpoint(run_id, runs_dir=RUNS_DIR_PATH):
    """Load runs/<run_id>/resume_checkpoint.json if present (returns None when absent)."""
    mod = get_quota_module()
    fn = getattr(mod, "load_resume_checkpoint", None) if mod is not None else None
    if callable(fn):
        return fn(run_id, runs_dir)
    path = get_resume_checkpoint_path(run_id, runs_dir=runs_dir)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, TypeError):
        return None


def verify_completed_tracks(completed_tracks, run_dir=None):
    """Verify saved completed_tracks against on-disk files and SHA-256 checksums."""
    mod = get_quota_module()
    fn = getattr(mod, "verify_completed_tracks", None) if mod is not None else None
    if callable(fn):
        return fn(completed_tracks, run_dir=run_dir)
    verified = []
    missing_or_corrupt = []
    for item in list(completed_tracks or []):
        if not isinstance(item, dict):
            missing_or_corrupt.append(item)
            continue
        raw_p = str(item.get("file_path") or item.get("rel_path") or "").strip()
        if not raw_p:
            missing_or_corrupt.append(item)
            continue
        cand_path = raw_p
        if not os.path.isabs(cand_path) and run_dir:
            cand_path = os.path.join(run_dir, cand_path)
        elif not os.path.isfile(cand_path) and run_dir and item.get("rel_path"):
            cand_path = os.path.join(run_dir, str(item["rel_path"]))
        if not os.path.isfile(cand_path):
            missing_or_corrupt.append(item)
            continue
        try:
            actual_sha, actual_size = compute_file_sha256(cand_path)
        except OSError:
            missing_or_corrupt.append(item)
            continue
        expected_sha = str(item.get("sha256") or "").strip().lower()
        if actual_size <= 0 or (expected_sha and actual_sha.lower() != expected_sha):
            missing_or_corrupt.append(item)
            continue
        fixed = dict(item)
        fixed["file_path"] = cand_path
        fixed["sha256"] = actual_sha
        fixed["size_bytes"] = actual_size
        verified.append(fixed)
    return verified, missing_or_corrupt


def build_paused_quota_handoff(
    run_id,
    checkpoint,
    workflow_script_path="skills/foxswarm/scripts/foxswarm_workflow.py",
):
    """Build deterministic paused_quota handoff JSON with schedule_tool_call and resume_cli_command."""
    mod = get_quota_module()
    fn = getattr(mod, "build_paused_quota_handoff", None) if mod is not None else None
    if callable(fn):
        return fn(run_id, checkpoint, workflow_script_path=workflow_script_path)
    ck = dict(checkpoint) if isinstance(checkpoint, dict) else {}
    resume_after_s = max(1, int(ck.get("resume_after_s") or ck.get("retry_after_s") or 900))
    resume_at_iso = str(ck.get("resume_at_iso") or "")
    paused_stage = str(ck.get("paused_stage") or "unknown")
    quota_reason = sanitize_quota_reason(ck.get("quota_reason") or "Quota limit reached")
    resume_args = dict(ck.get("resume_args") or {})
    resume_args["resume_run_id"] = str(run_id)
    prompt_text = (
        f"Resume FoxSwarm run {run_id} after quota reset by calling run_workflow with "
        f"ScriptPath={workflow_script_path} and Args={json.dumps(resume_args, ensure_ascii=False)}."
    )
    return {
        "status": "paused_quota",
        "approved": False,
        "run_id": str(run_id),
        "resume_run_id": str(run_id),
        "paused_stage": paused_stage,
        "quota_reason": quota_reason,
        "resume_after_s": resume_after_s,
        "resume_at_iso": resume_at_iso,
        "quota_wait_attempts": int(ck.get("quota_wait_attempts") or 0),
        "completed_tracks": list(ck.get("completed_tracks") or []),
        "pending_tracks": list(ck.get("pending_tracks") or []),
        "completed_groups": list(ck.get("completed_groups") or []),
        "current_round": int(ck.get("current_round") or 0),
        "best_git_tree": ck.get("best_git_tree"),
        "resume_args": resume_args,
        "schedule_tool_call": {
            "DurationSeconds": resume_after_s,
            "Prompt": prompt_text,
        },
        "resume_cli_command": f"python skills/foxswarm/scripts/foxswarm_resume.py --run-id {run_id}",
    }


async def wait_for_quota_reset_async(
    wait_s,
    *,
    poll_s=5.0,
    cancel_check=None,
    on_tick=None,
    sleep_fn=None,
):
    """Cancellable 0-token async wait loop delegating to foxswarm_quota."""
    mod = get_quota_module()
    fn = getattr(mod, "wait_for_quota_reset_async", None) if mod is not None else None
    if callable(fn):
        return await fn(
            wait_s,
            poll_s=poll_s,
            cancel_check=cancel_check,
            on_tick=on_tick,
            sleep_fn=sleep_fn,
        )
    import asyncio

    total_wait = max(0.0, float(wait_s or 0.0))
    step_cap = max(0.05, float(poll_s or 5.0))
    sleeper = sleep_fn if callable(sleep_fn) else asyncio.sleep
    t0 = time.monotonic()
    while True:
        if callable(cancel_check) and bool(cancel_check()):
            waited = round(time.monotonic() - t0, 3)
            return {
                "resumed": False,
                "cancelled": True,
                "waited_s": waited,
                "remaining_s": round(max(0.0, total_wait - waited), 3),
            }
        elapsed = time.monotonic() - t0
        remaining = total_wait - elapsed
        if remaining <= 0.0:
            return {
                "resumed": True,
                "cancelled": False,
                "waited_s": round(elapsed, 3),
                "remaining_s": 0.0,
            }
        step = min(step_cap, remaining)
        await sleeper(step)
        elapsed_after = time.monotonic() - t0
        rem_after = max(0.0, total_wait - elapsed_after)
        if callable(on_tick):
            on_tick(rem_after, elapsed_after)


def wait_for_quota_reset_sync(*args, **kwargs):
    """Cancellable 0-token sync wait loop delegating to foxswarm_quota."""
    mod = get_quota_module()
    fn = getattr(mod, "wait_for_quota_reset_sync", None) if mod is not None else None
    if callable(fn):
        return fn(*args, **kwargs)
    wait_s = args[0] if args else kwargs.get("wait_s", 0.0)
    poll_s = kwargs.get("poll_s", 5.0)
    cancel_check = kwargs.get("cancel_check")
    on_tick = kwargs.get("on_tick")
    sleep_fn = kwargs.get("sleep_fn") or time.sleep
    total_wait = max(0.0, float(wait_s or 0.0))
    step_cap = max(0.05, float(poll_s or 5.0))
    t0 = time.monotonic()
    while True:
        if callable(cancel_check) and bool(cancel_check()):
            waited = round(time.monotonic() - t0, 3)
            return {
                "resumed": False,
                "cancelled": True,
                "waited_s": waited,
                "remaining_s": round(max(0.0, total_wait - waited), 3),
            }
        elapsed = time.monotonic() - t0
        remaining = total_wait - elapsed
        if remaining <= 0.0:
            return {
                "resumed": True,
                "cancelled": False,
                "waited_s": round(elapsed, 3),
                "remaining_s": 0.0,
            }
        sleep_fn(min(step_cap, remaining))
        elapsed_after = time.monotonic() - t0
        rem_after = max(0.0, total_wait - elapsed_after)
        if callable(on_tick):
            on_tick(rem_after, elapsed_after)


# ---------------------------------------------------------------------------
# NON-GIT FILE BACKUP & ROLLBACK (SAFE FALLBACK OUTSIDE GIT REPOS)
# ---------------------------------------------------------------------------
BACKUP_EXCLUDED_EXTS = frozenset({
    ".pak", ".dll", ".exe", ".dat", ".asar", ".mp4", ".wav", ".mov",
})
BACKUP_MAX_TOTAL_BYTES = 100 * 1024 * 1024


def snapshot_workspace_inventory(work_dir, scopes=None, exclude_dirs=None, max_files=10000):
    """Capture bounded sorted list of existing files in work_dir (or scoped subpaths) for non-Git rollback."""
    if not work_dir or not os.path.isdir(work_dir):
        return []
    real_cwd = os.path.realpath(os.path.abspath(work_dir))
    if not scopes and is_ide_or_app_install_dir(real_cwd):
        return []
    excluded_real = []
    for ex in exclude_dirs or ():
        if ex:
            try:
                excluded_real.append(os.path.realpath(os.path.abspath(str(ex))))
            except OSError:
                pass

    def _is_excluded(abs_p):
        return any(_path_within(ex_d, abs_p) for ex_d in excluded_real)

    found = []
    seen = set()

    def _record_file(abs_file):
        if len(found) >= max_files or os.path.islink(abs_file):
            return
        real_f = os.path.realpath(abs_file)
        if not os.path.isfile(real_f) or not _path_within(real_cwd, real_f) or _is_excluded(real_f):
            return
        key = os.path.normcase(real_f)
        if key not in seen:
            seen.add(key)
            found.append(real_f)

    roots = []
    if scopes:
        for raw_p in _split_scope_tokens(scopes):
            raw_os = raw_p.replace("/", os.sep)
            cand = os.path.abspath(raw_os) if os.path.isabs(raw_os) else os.path.abspath(os.path.join(real_cwd, raw_os))
            real_cand = os.path.realpath(cand)
            if _path_within(real_cwd, real_cand):
                roots.append((cand, real_cand))
    else:
        roots.append((real_cwd, real_cwd))

    for cand, real_cand in roots:
        if len(found) >= max_files:
            break
        if os.path.isfile(real_cand):
            _record_file(cand)
        elif os.path.isdir(real_cand):
            for dirpath, dirs, files in os.walk(real_cand, topdown=True, followlinks=False):
                if len(found) >= max_files:
                    break
                dirs[:] = [
                    d
                    for d in sorted(dirs)
                    if d not in SKIP_SCAN_DIRS
                    and not os.path.islink(os.path.join(dirpath, d))
                    and not _is_excluded(os.path.realpath(os.path.join(dirpath, d)))
                ]
                for fname in sorted(files):
                    _record_file(os.path.join(dirpath, fname))
                    if len(found) >= max_files:
                        break
    return found


def snapshot_workspace_files(
    work_dir,
    file_paths,
    backup_dir,
    max_file_bytes=50 * 1024 * 1024,
    max_total_bytes=BACKUP_MAX_TOTAL_BYTES,
    omitted_out=None,
):
    """Save lightweight copies of touched files so Discard rollback works even outside Git repos."""
    saved = []
    if not file_paths or not backup_dir:
        return saved
    os.makedirs(backup_dir, exist_ok=True)
    real_bak = os.path.realpath(os.path.abspath(backup_dir))
    seen = set()
    total_bytes = 0
    for raw_p in file_paths:
        abs_p = _resolve_workspace_file(raw_p, work_dir)
        if not abs_p or not os.path.isfile(abs_p) or os.path.islink(abs_p):
            continue
        try:
            real_p = os.path.realpath(abs_p)
            key = os.path.normcase(real_p)
            if key in seen or _path_within(real_bak, real_p):
                continue
            seen.add(key)
            _, ext = os.path.splitext(real_p)
            if ext.lower() in BACKUP_EXCLUDED_EXTS:
                if isinstance(omitted_out, list):
                    omitted_out.append(real_p)
                continue
            fsize = os.path.getsize(real_p)
            if max_file_bytes and fsize > max_file_bytes:
                if isinstance(omitted_out, list):
                    omitted_out.append(real_p)
                continue
            if max_total_bytes and (total_bytes + fsize) > max_total_bytes:
                if isinstance(omitted_out, list):
                    omitted_out.append(real_p)
                continue
            try:
                rel = os.path.relpath(real_p, work_dir)
            except ValueError:
                rel = f"_ext_{len(saved)}_{os.path.basename(real_p)}"
            if rel.startswith(".."):
                rel = f"_ext_{len(saved)}_{os.path.basename(real_p)}"
            dst = os.path.join(backup_dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(real_p, dst)
            total_bytes += fsize
            saved.append({"src": abs_p, "backup": dst})
        except (OSError, ValueError):
            continue
    return saved


def snapshot_owned_scopes_backup(
    cwd,
    paths,
    backup_dir,
    max_file_bytes=50 * 1024 * 1024,
    exclude_dirs=None,
    max_total_bytes=BACKUP_MAX_TOTAL_BYTES,
    omitted_out=None,
):
    """Snapshot existing files across concrete file/directory scopes into backup_dir for restore_workspace_files()."""
    saved = []
    if not cwd or not paths or not backup_dir or not os.path.isdir(cwd):
        return saved
    real_cwd = os.path.realpath(os.path.abspath(cwd))
    os.makedirs(backup_dir, exist_ok=True)
    real_bak = os.path.realpath(os.path.abspath(backup_dir))
    excluded_real = [real_bak]
    for ex in exclude_dirs or ():
        if ex:
            try:
                excluded_real.append(os.path.realpath(os.path.abspath(str(ex))))
            except OSError:
                pass
    seen = set()
    total_bytes = [0]

    def _is_excluded(abs_p):
        return any(_path_within(ex_d, abs_p) for ex_d in excluded_real)

    def _backup_one(abs_file):
        if os.path.islink(abs_file):
            return
        real_f = os.path.realpath(abs_file)
        key = os.path.normcase(real_f)
        if not os.path.isfile(real_f) or key in seen or not _path_within(real_cwd, real_f) or _is_excluded(real_f):
            return
        seen.add(key)
        try:
            _, ext = os.path.splitext(real_f)
            if ext.lower() in BACKUP_EXCLUDED_EXTS:
                if isinstance(omitted_out, list):
                    omitted_out.append(real_f)
                return
            fsize = os.path.getsize(real_f)
            if max_file_bytes and fsize > max_file_bytes:
                if isinstance(omitted_out, list):
                    omitted_out.append(real_f)
                return
            if max_total_bytes and (total_bytes[0] + fsize) > max_total_bytes:
                if isinstance(omitted_out, list):
                    omitted_out.append(real_f)
                return
            rel = os.path.relpath(real_f, real_cwd)
            if rel.startswith(".."):
                return
            dst = os.path.join(backup_dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(real_f, dst)
            total_bytes[0] += fsize
            saved.append({"src": real_f, "backup": dst})
        except (OSError, ValueError):
            return

    for raw_p in _split_scope_tokens(paths):
        raw_os = raw_p.replace("/", os.sep)
        cand = os.path.abspath(raw_os) if os.path.isabs(raw_os) else os.path.abspath(os.path.join(real_cwd, raw_os))
        real_cand = os.path.realpath(cand)
        if not _path_within(real_cwd, real_cand) or _is_excluded(real_cand):
            continue
        if real_cand == real_cwd and is_ide_or_app_install_dir(real_cwd):
            continue
        if os.path.isfile(real_cand):
            _backup_one(cand)
        elif os.path.isdir(real_cand):
            for dirpath, dirs, files in os.walk(real_cand, topdown=True, followlinks=False):
                dirs[:] = [
                    d for d in sorted(dirs)
                    if d not in SKIP_SCAN_DIRS
                    and not os.path.islink(os.path.join(dirpath, d))
                    and not _is_excluded(os.path.realpath(os.path.join(dirpath, d)))
                ]
                for fname in sorted(files):
                    _backup_one(os.path.join(dirpath, fname))
    return saved


def merge_nongit_backup_entries(base_entries, overlay_entries):
    """Merge non-Git backup records by normalized source path so earlier snapshots remain restorable."""
    merged = {}
    order = []
    for seq in (base_entries or (), overlay_entries or ()):
        for entry in seq:
            if not isinstance(entry, dict) or not entry.get("src"):
                continue
            key = os.path.normcase(os.path.realpath(str(entry["src"])))
            if key not in merged:
                order.append(key)
            merged[key] = dict(entry)
    return [merged[k] for k in order]


def restore_workspace_files(
    saved_entries,
    work_dir=None,
    baseline_files=None,
    scopes=None,
    candidate_files=None,
    exclude_dirs=None,
    inventory_limit=10000,
    omitted_files=None,
):
    """Restore backed-up files and delete newly created stray files when a baseline inventory is supplied."""
    ok = True
    real_cwd = os.path.realpath(os.path.abspath(work_dir)) if work_dir and os.path.isdir(work_dir) else None
    restored_norm = set()
    omitted_norm = set()
    for om in omitted_files or ():
        if om:
            abs_om = _resolve_workspace_file(om, real_cwd) if real_cwd else os.path.abspath(str(om))
            if abs_om:
                omitted_norm.add(os.path.normcase(os.path.realpath(abs_om)))

    for entry in saved_entries or []:
        if not isinstance(entry, dict):
            continue
        src = entry.get("src")
        bak = entry.get("backup")
        if not src:
            continue
        if entry.get("existed") is False and not bak:
            try:
                real_s = os.path.realpath(src)
                if (real_cwd is None or _path_within(real_cwd, real_s)) and (os.path.isfile(src) or os.path.islink(src)):
                    os.remove(src)
                    if real_cwd:
                        _prune_empty_parent_dirs(src, real_cwd)
            except OSError:
                ok = False
            continue
        if not bak or not os.path.isfile(bak):
            continue
        try:
            abs_src = os.path.abspath(src)
            if real_cwd is not None and not _path_within(real_cwd, os.path.realpath(os.path.dirname(abs_src))):
                continue
            os.makedirs(os.path.dirname(abs_src), exist_ok=True)
            shutil.copy2(bak, abs_src)
            restored_norm.add(os.path.normcase(os.path.realpath(abs_src)))
        except OSError:
            ok = False

    if real_cwd and baseline_files is not None:
        baseline_norm = set(restored_norm)
        for bp in baseline_files:
            if bp:
                abs_bp = _resolve_workspace_file(bp, real_cwd)
                if abs_bp:
                    baseline_norm.add(os.path.normcase(os.path.realpath(abs_bp)))

        to_inspect = []
        seen_inspect = set()
        if len(baseline_files) < int(inventory_limit):
            for cur_f in snapshot_workspace_inventory(
                real_cwd,
                scopes=scopes,
                exclude_dirs=exclude_dirs,
                max_files=inventory_limit,
            ):
                k = os.path.normcase(cur_f)
                if k not in seen_inspect:
                    seen_inspect.add(k)
                    to_inspect.append(cur_f)
        elif scopes:
            for cur_f in snapshot_workspace_inventory(
                real_cwd,
                scopes=scopes,
                exclude_dirs=exclude_dirs,
                max_files=inventory_limit,
            ):
                k = os.path.normcase(cur_f)
                if k not in seen_inspect:
                    seen_inspect.add(k)
                    to_inspect.append(cur_f)
        for raw_c in candidate_files or ():
            abs_c = _resolve_workspace_file(raw_c, real_cwd)
            if not abs_c or not (os.path.isfile(abs_c) or os.path.islink(abs_c)):
                continue
            real_c = os.path.realpath(abs_c)
            if _path_within(real_cwd, real_c):
                k = os.path.normcase(real_c)
                if k not in seen_inspect:
                    seen_inspect.add(k)
                    to_inspect.append(real_c)

        for cur_f in to_inspect:
            k = os.path.normcase(os.path.realpath(cur_f))
            if k in baseline_norm or k in omitted_norm:
                continue
            if not _path_within(real_cwd, os.path.realpath(cur_f)):
                continue
            try:
                if os.path.isfile(cur_f) or os.path.islink(cur_f):
                    os.remove(cur_f)
                    _prune_empty_parent_dirs(cur_f, real_cwd)
            except OSError:
                ok = False

    if omitted_norm:
        # Partial backup: never report full rollback success if a touched/scoped file was omitted from backup.
        touched_omitted = False
        for raw_c in candidate_files or ():
            abs_c = _resolve_workspace_file(raw_c, real_cwd) if real_cwd else os.path.abspath(str(raw_c))
            if abs_c:
                kc = os.path.normcase(os.path.realpath(abs_c))
                if kc in omitted_norm and kc not in restored_norm:
                    touched_omitted = True
                    break
        if touched_omitted or not (candidate_files or ()):
            ok = False

    return ok


_TRANSIENT_TRANSPORT_PATTERNS = (
    "transport error",
    "http 404",
    "code 404",
    "not_found",
    "requested entity was not found",
    "http 429",
    "code 429",
    "rate limit",
    "resource_exhausted",
    "too many requests",
    "http 500",
    "http 502",
    "http 503",
    "http 504",
    "internal error",
    "unavailable",
    "deadline exceeded",
    "timed out",
    "timeout",
    "connection reset",
    "connection aborted",
    "broken pipe",
    "temporarily unavailable",
    "econnreset",
    "etimedout",
    "socket hang up",
    "overloaded",
    "bad gateway",
    "gateway timeout",
)


_LONG_QUOTA_EXHAUSTION_PATTERNS = (
    "quota",
    "resource_exhausted",
    "resourceexhausted",
    "exhausted your capacity",
    "exhausted capacity",
    "capacity exhausted",
    "model_capacity_exhausted",
    "insufficient_quota",
    "usage limit",
    "spending limit",
    "billing limit",
    "credit balance",
    "plan limit",
    "daily limit",
    "weekly limit",
    "monthly limit",
    "limit resets",
    "terminal_quota",
    "quota_exhausted",
)

_QUOTA_RESET_WINDOW_PHRASES = (
    "resets in ",
    "reset in ",
    "resets after ",
    "reset after ",
    "resets at ",
    "reset at ",
)

_LONG_RETRY_DURATION_RE = re.compile(
    r"(?:try again in|retry[- ]?after|wait|reset(?:s)?\s+(?:in|after))\s*[:=]?\s*"
    r"(?:(\d+)\s*(?:h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b|(\d+)\s*(?:s|sec|secs|second|seconds)?\b)",
    re.IGNORECASE,
)


def _is_long_quota_exhaustion(exc):
    """Return True when exc represents a long quota exhaustion rather than a short transport blip."""
    if exc is None:
        return False
    q_cls = getattr(get_quota_module(), "QuotaExhaustedError", None)
    if isinstance(exc, QuotaExhaustedError) or (q_cls is not None and isinstance(exc, q_cls)) or type(exc).__name__ == "QuotaExhaustedError":
        return True
    msg = str(exc or "")
    low = msg.lower()
    if not low:
        return False
    if any(pat in low for pat in _LONG_QUOTA_EXHAUSTION_PATTERNS):
        return True
    if is_quota_or_rate_limit_error(msg):
        if any(phrase in low for phrase in _QUOTA_RESET_WINDOW_PHRASES):
            return True
        for m in _LONG_RETRY_DURATION_RE.finditer(msg):
            hm_val, sec_val = m.group(1), m.group(2)
            if hm_val is not None and int(hm_val) >= 1:
                return True
            if sec_val is not None and int(sec_val) >= 30:
                return True
        try:
            parsed = parse_quota_reset_delay_s(
                msg,
                default_wait_s=900,
                min_wait_s=1,
                max_wait_s=21600,
                buffer_s=0,
            )
            if isinstance(parsed, dict):
                src = str(parsed.get("source") or "").strip().lower()
                base_s = int(parsed.get("base_delay_s") or 0)
                if src and not any(tok in src for tok in ("default", "fallback", "backoff", "none")) and base_s >= 30:
                    return True
        except Exception:
            pass
    return False


def is_transient_transport_error(exc):
    """Return True when an agent error is a transient network/transport failure worth auto-retrying."""
    if _is_long_quota_exhaustion(exc):
        return False
    msg = str(exc or "").lower()
    if not msg:
        return False
    return any(pat in msg for pat in _TRANSIENT_TRANSPORT_PATTERNS)


def create_wave_quota_state():
    """Create a shared per-wave quota coordination state dict for parallel workers."""
    return {
        "hit": False,
        "error": None,
        "delay_s": -1,
        "rate_limit_hits": 0,
        "event": None,
    }


def trip_wave_quota_state(wave_state, q_err=None):
    """Mark a shared wave quota state as tripped and wake any sibling backoff waiters."""
    if not isinstance(wave_state, dict):
        return False
    wave_state["hit"] = True
    if q_err is not None:
        d_s = int(getattr(q_err, "retry_after_s", 0) or 0)
        if wave_state.get("error") is None or d_s > int(wave_state.get("delay_s", -1)):
            wave_state["error"] = q_err
            wave_state["delay_s"] = d_s
    ev = wave_state.get("event")
    if ev is not None and hasattr(ev, "set"):
        try:
            ev.set()
        except Exception:
            pass
    return True


def record_wave_rate_limit_hit(wave_state, q_err=None, threshold=2):
    """Increment wave-wide 429 hit count and trip the shared flag once threshold is reached."""
    if not isinstance(wave_state, dict):
        return False
    if wave_state.get("hit"):
        if q_err is not None:
            trip_wave_quota_state(wave_state, q_err)
        return True
    hits = int(wave_state.get("rate_limit_hits") or 0) + 1
    wave_state["rate_limit_hits"] = hits
    if hits >= max(1, int(threshold)):
        trip_wave_quota_state(wave_state, q_err)
        return True
    return False


async def wait_backoff_or_wave_quota(backoff_s, wave_state=None):
    """Sleep up to backoff_s, waking immediately if wave_state trips; return True when tripped."""
    delay = max(0.0, float(backoff_s or 0.0))
    if not isinstance(wave_state, dict):
        if delay > 0.0:
            await asyncio.sleep(delay)
        return False
    if wave_state.get("hit"):
        return True
    ev = wave_state.get("event")
    if ev is None:
        ev = asyncio.Event()
        wave_state["event"] = ev
        if wave_state.get("hit"):
            ev.set()
            return True
    if delay <= 0.0:
        return bool(wave_state.get("hit"))
    try:
        await asyncio.wait_for(ev.wait(), timeout=delay)
    except asyncio.TimeoutError:
        pass
    return bool(wave_state.get("hit"))


def compute_wave_stagger_delay(idx, total_in_wave=1, step_s=0.25, max_s=6.0):
    """Return 0.0s for waves <= 8 agents, or gentle stagger on larger waves to avoid burst 404/429 spikes."""
    try:
        i = max(0, int(idx))
        wave_n = int(total_in_wave)
        step = max(0.0, float(step_s))
        cap = max(0.0, float(max_s))
    except (TypeError, ValueError):
        return 0.0
    if wave_n <= 8 or i == 0 or step <= 0.0:
        return 0.0
    return round(min(i * step, cap), 3)


# ---------------------------------------------------------------------------
# ANTI-HANG WATCHDOG, BOUNDED SUBPROCESSES & PROGRESS TRACKING
# ---------------------------------------------------------------------------


class AgentStallError(TimeoutError):
    """Raised when an agent stalls with zero transcript progress or hits its hard ceiling."""

    def __init__(self, message, *, kind="stall", elapsed_s=0.0, idle_s=0.0):
        super().__init__(message)
        self.kind = str(kind or "stall")
        self.elapsed_s = round(float(elapsed_s or 0.0), 2)
        self.idle_s = round(float(idle_s or 0.0), 2)


def resolve_agent_timeouts(
    phase_name,
    active_studios=None,
    stall_override=None,
    hard_override=None,
    poll_override=None,
    initial_think_override=None,
    is_focused=False,
):
    """Return stage- and studio-calibrated anti-hang stall and hard timeout ceilings in seconds."""
    p = str(phase_name or "").lower()
    heavy_media = is_heavy_media_studios(active_studios)
    focused = bool(is_focused) or ("focused" in p)

    if "judge" in p:
        stall_s = 330.0 if heavy_media else 270.0
        init_s = 420.0 if heavy_media else 360.0
        hard_s = 900.0 if heavy_media else 720.0
    elif "stage_1" in p or "director" in p or "grounding" in p:
        stall_s, init_s, hard_s = 300.0, 420.0, 780.0
    elif "semi" in p:
        stall_s, init_s, hard_s = 360.0, 480.0, 1080.0
    elif "synth" in p or "visual_ab" in p or (focused and "compete" in p):
        stall_s = 660.0 if heavy_media else 480.0
        init_s = 780.0 if heavy_media else 600.0
        hard_s = 2700.0 if heavy_media else 1800.0
    elif "pre_jury" in p:
        stall_s = 300.0 if heavy_media else 240.0
        init_s = 360.0 if heavy_media else 300.0
        hard_s = 900.0 if heavy_media else 720.0
    elif "improve" in p:
        stall_s = 600.0 if heavy_media else 270.0
        init_s = 720.0 if heavy_media else 360.0
        hard_s = 2400.0 if heavy_media else 1200.0
    elif "compete" in p:
        stall_s = 600.0 if heavy_media else 420.0
        init_s = 720.0 if heavy_media else 540.0
        hard_s = 2400.0 if heavy_media else 1500.0
    else:
        stall_s, init_s, hard_s = 360.0, 480.0, 1200.0

    stall_was_overridden = False
    if stall_override is not None:
        try:
            v = float(stall_override)
            if v > 0:
                stall_s = v
                stall_was_overridden = True
        except (TypeError, ValueError):
            pass
    if stall_was_overridden:
        init_s = stall_s
    if initial_think_override is not None:
        try:
            v = float(initial_think_override)
            if v > 0:
                init_s = v
        except (TypeError, ValueError):
            pass
    if hard_override is not None:
        try:
            v = float(hard_override)
            if v > 0:
                hard_s = v
        except (TypeError, ValueError):
            pass
    if hard_s < stall_s:
        hard_s = stall_s
    init_s = min(max(stall_s, init_s), hard_s)

    poll_s = 10.0
    if poll_override is not None:
        try:
            v = float(poll_override)
            if v > 0:
                poll_s = v
        except (TypeError, ValueError):
            pass
    poll_s = min(poll_s, max(0.02, stall_s / 3.0))

    return {
        "stall_timeout_s": round(stall_s, 3),
        "initial_think_timeout_s": round(init_s, 3),
        "hard_timeout_s": round(hard_s, 3),
        "no_file_change_s": round(min(hard_s * 0.75, max(stall_s * 2.0, 600.0)), 3),
        "poll_interval_s": round(poll_s, 3),
    }


_ARENA_TAG_SCAN_RE = re.compile(r"\[ARENA_TAG\s+run=([^\s\]]+)\s+agent=([^\]]+)\]")
_TRANSCRIPT_HEAD_TAG_CACHE = {}
_TRANSCRIPT_HEAD_TAG_LOCK = threading.Lock()


def find_agent_transcript_file(
    run_id,
    agent_key,
    brain_dir=BRAIN_DIR_PATH,
    conv_id=None,
    max_dirs=160,
    head_bytes=65536,
    fallback_agent_key=None,
    min_mtime=None,
):
    """Locate an in-flight agent's transcript.jsonl safely via conv_id or wide (>=64 KB) [ARENA_TAG] scan."""
    if not brain_dir or not os.path.isdir(brain_dir):
        return None
    real_base = os.path.realpath(brain_dir)
    cid = str(conv_id or "").strip()
    if cid and _CONV_ID_SAFE_RE.match(cid) and ".." not in cid:
        cand = os.path.join(brain_dir, cid, ".system_generated", "logs", "transcript.jsonl")
        try:
            real_c = os.path.realpath(cand)
            if os.path.commonpath([real_base, real_c]) == real_base and os.path.isfile(real_c):
                return real_c
        except (OSError, ValueError):
            pass

    if not run_id or not (agent_key or fallback_agent_key):
        return None
    want_tag = (str(run_id), str(agent_key)) if agent_key else None
    want_fb = (str(run_id), str(fallback_agent_key)) if (fallback_agent_key and fallback_agent_key != agent_key) else None
    mtime_floor = float(min_mtime) if min_mtime is not None else None
    dirs = _scan_brain_transcript_dirs(brain_dir, mtime_floor=mtime_floor)
    if dirs is None:
        return None

    min_head = max(65536, int(head_bytes or 65536))
    fallback_hit = None
    for _, mtime_ns, fsize, tr_path in dirs[:max_dirs]:
        try:
            real_tr = os.path.realpath(tr_path)
            if os.path.commonpath([real_base, real_tr]) != real_base:
                continue
            tags = _read_transcript_head_tags(real_tr, mtime_ns, fsize, min_head=min_head)
            if want_tag and want_tag in tags:
                return real_tr
            if want_fb and fallback_hit is None and want_fb in tags:
                fallback_hit = real_tr
        except (OSError, ValueError):
            continue
    return fallback_hit


def _scan_brain_transcript_dirs(brain_dir, mtime_floor=None):
    try:
        dirs = []
        with os.scandir(brain_dir) as it:
            for entry in it:
                if not _CONV_ID_SAFE_RE.match(entry.name):
                    continue
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                tr_path = os.path.join(entry.path, ".system_generated", "logs", "transcript.jsonl")
                try:
                    tr_st = os.stat(tr_path)
                except OSError:
                    continue
                if mtime_floor is not None and tr_st.st_mtime < mtime_floor:
                    continue
                dirs.append((tr_st.st_mtime, tr_st.st_mtime_ns, tr_st.st_size, tr_path))
        dirs.sort(reverse=True)
        return dirs
    except OSError:
        return None


def _read_transcript_head_tags(real_tr, mtime_ns, fsize, min_head=65536):
    max_first = max(min_head, 262144)
    ck = (os.path.normcase(real_tr), mtime_ns, fsize, min_head)
    with _TRANSCRIPT_HEAD_TAG_LOCK:
        tags = _TRANSCRIPT_HEAD_TAG_CACHE.get(ck)
    if tags is not None:
        return tags
    with open(real_tr, "rb") as f:
        fl = f.readline(max_first)
        raw_head = fl + f.read(min_head - len(fl)) if len(fl) < min_head else fl
    tags = frozenset(_ARENA_TAG_SCAN_RE.findall(raw_head.decode("utf-8", errors="ignore")))
    with _TRANSCRIPT_HEAD_TAG_LOCK:
        if len(_TRANSCRIPT_HEAD_TAG_CACHE) >= 1024:
            _TRANSCRIPT_HEAD_TAG_CACHE.clear()
        _TRANSCRIPT_HEAD_TAG_CACHE[ck] = tags
    return tags


def scan_agent_transcripts_batch(run_id, requests, brain_dir=None, max_dirs=160, head_bytes=65536):
    """Locate transcripts for many concurrent waiters in at most ONE os.scandir(brain_dir) pass."""
    if brain_dir is None:
        brain_dir = os.environ.get("FOXSWARM_BRAIN_DIR") or BRAIN_DIR_PATH
    if not brain_dir or not os.path.isdir(brain_dir) or not requests:
        return {}
    real_base = os.path.realpath(brain_dir)
    resolved, pending = {}, []
    for req in requests:
        if not isinstance(req, dict) or req.get("id") is None:
            continue
        wid, cid = req["id"], str(req.get("conv_id") or "").strip()
        if cid and _CONV_ID_SAFE_RE.match(cid) and ".." not in cid:
            cand = os.path.join(brain_dir, cid, ".system_generated", "logs", "transcript.jsonl")
            try:
                real_c = os.path.realpath(cand)
                if os.path.commonpath([real_base, real_c]) == real_base and os.path.isfile(real_c):
                    resolved[wid] = real_c
                    continue
            except (OSError, ValueError):
                pass
        ak, fk = req.get("agent_key"), req.get("fallback_agent_key")
        if run_id and (ak or fk):
            pending.append({
                "id": wid,
                "want_p": (str(run_id), str(ak)) if ak else None,
                "want_fb": (str(run_id), str(fk)) if (fk and fk != ak) else None,
                "min_mtime": float(req["min_mtime"]) if req.get("min_mtime") is not None else None,
            })
    if not pending:
        return resolved
    by_p, by_fb = {}, {}
    floors = [x["min_mtime"] for x in pending]
    global_floor = None if any(m is None for m in floors) else min(floors)
    for it in pending:
        if it["want_p"]:
            by_p.setdefault(it["want_p"], []).append(it)
        if it["want_fb"]:
            by_fb.setdefault(it["want_fb"], []).append(it)
    dirs = _scan_brain_transcript_dirs(brain_dir, mtime_floor=global_floor)
    if not dirs:
        return resolved
    min_head = max(65536, int(head_bytes or 65536))
    scan_limit = max(int(max_dirs or 160), len(pending) + 64)
    rem_p = {it["id"] for it in pending if it["want_p"]}
    fb_hits = {}
    for tr_mtime, mtime_ns, fsize, tr_path in dirs[:scan_limit]:
        try:
            real_tr = os.path.realpath(tr_path)
            if os.path.commonpath([real_base, real_tr]) != real_base:
                continue
            tags = _read_transcript_head_tags(real_tr, mtime_ns, fsize, min_head=min_head)
            for tag in tags:
                for it in by_p.get(tag, ()):
                    wid = it["id"]
                    if wid not in resolved and (it["min_mtime"] is None or tr_mtime >= it["min_mtime"]):
                        resolved[wid] = real_tr
                        rem_p.discard(wid)
                for it in by_fb.get(tag, ()):
                    wid = it["id"]
                    if wid not in resolved and wid not in fb_hits and (it["min_mtime"] is None or tr_mtime >= it["min_mtime"]):
                        fb_hits[wid] = real_tr
            if not rem_p and all((it["id"] in resolved or it["id"] in fb_hits) for it in pending):
                break
        except (OSError, ValueError):
            continue
    for wid, path in fb_hits.items():
        resolved.setdefault(wid, path)
    return resolved


def _scan_task_logs_progress(tasks_dir):
    """Return (max_mtime_ns, total_size) across regular *.log files in sibling tasks/ without following symlinks."""
    if (
        not tasks_dir
        or not os.path.isdir(tasks_dir)
        or os.path.islink(tasks_dir)
        or (hasattr(os.path, "isjunction") and os.path.isjunction(tasks_dir))
    ):
        return 0, 0
    try:
        with os.scandir(tasks_dir) as it:
            entries = list(it)
    except OSError:
        return 0, 0
    max_m_ns, total_sz = 0, 0
    for entry in entries:
        if not entry.name.lower().endswith(".log"):
            continue
        try:
            if not entry.is_file(follow_symlinks=False):
                continue
            # Use os.lstat() rather than entry.stat(follow_symlinks=False): on Windows NTFS,
            # DirEntry.stat() returns stale cached directory metadata (size=0 / frozen mtime)
            # while a subprocess holds a task-*.log handle open and flushes output.
            tst = os.lstat(entry.path)
            if not stat.S_ISREG(tst.st_mode):
                continue
        except OSError:
            continue
        max_m_ns = max(max_m_ns, int(tst.st_mtime_ns))
        total_sz += int(tst.st_size)
    return max_m_ns, total_sz


def read_transcript_progress_signature(transcript_path):
    """Return lightweight (mtime_ns, size) signature across transcript logs and sibling ../tasks/*.log files."""
    if not transcript_path:
        return None
    try:
        st = os.stat(transcript_path)
        m_ns, sz = int(st.st_mtime_ns), int(st.st_size)
    except OSError:
        return None
    logs_dir = os.path.dirname(transcript_path)
    full_p = os.path.join(logs_dir, "transcript_full.jsonl")
    if full_p != transcript_path:
        try:
            fst = os.stat(full_p)
            m_ns = max(m_ns, int(fst.st_mtime_ns))
            sz += int(fst.st_size)
        except OSError:
            pass
    tasks_dir = os.path.join(os.path.dirname(logs_dir), "tasks") if logs_dir else ""
    task_m_ns, task_sz = _scan_task_logs_progress(tasks_dir)
    if task_m_ns > m_ns:
        m_ns = task_m_ns
    sz += task_sz
    return (m_ns, sz)


def _kill_process_tree_silent(proc):
    """Kill a timed-out subprocess and all its descendants silently (Windows taskkill + POSIX killpg)."""
    if proc is None:
        return
    try:
        if os.name == "nt" and proc.pid:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                creationflags=NO_WINDOW_FLAGS,
            )
        elif os.name != "nt" and proc.pid and hasattr(os, "killpg"):
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, getattr(signal, "SIGKILL", 9))
            except ProcessLookupError:
                pass
    except Exception:
        pass
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.wait(timeout=3)
    except Exception:
        pass


def run_subprocess_bounded(cmd, *, timeout=15, cwd=None, env=None, input_data=None, text=True):
    """Run a child process silently with strict timeout, UTF-8 decoding, and guaranteed process-tree cleanup."""
    bound = max(0.2, float(timeout))
    popen_kwargs = {
        "cwd": cwd,
        "env": env,
        "stdin": subprocess.PIPE if input_data is not None else subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": bool(text),
    }
    if text:
        popen_kwargs["encoding"] = "utf-8"
        popen_kwargs["errors"] = "replace"
    if os.name == "nt":
        popen_kwargs["creationflags"] = NO_WINDOW_FLAGS
    else:
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(cmd, **popen_kwargs)
    try:
        stdout, stderr = proc.communicate(input=input_data, timeout=bound)
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    except subprocess.TimeoutExpired:
        _kill_process_tree_silent(proc)
        try:
            proc.communicate(timeout=1)
        except Exception:
            pass
        raise subprocess.TimeoutExpired(cmd, bound)


# ---------------------------------------------------------------------------
# TELEMETRY TRACKER
# ---------------------------------------------------------------------------


TOKEN_USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_tokens")
TOKEN_PHASE_GROUPS = (
    ("improve", "Improver"),
    ("semi", "Groups"),
    ("compete", "Builders"),
    ("synth", "Integrator"),
    ("visual_ab", "Integrator"),
    ("pre_jury", "Integrator"),
    ("judge", "Jury"),
    ("stage_1", "Prep"),
)
TOKEN_GROUP_ORDER = ("Prep", "Builders", "Groups", "Integrator", "Jury", "Improver", "Other")


def read_token_usage(tokens_fn, target, baseline=None):
    """
    Read tokens_used(target) defensively: {} when the harness lacks it, fails, or reports nothing.
    Pass the reading taken before a turn as `baseline` to isolate that turn on a reused agent handle.
    """
    if not callable(tokens_fn) or target is None:
        return {}
    try:
        raw = tokens_fn(target)
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}
    usage = {}
    for key in TOKEN_USAGE_KEYS:
        try:
            usage[key] = max(0, int(raw.get(key) or 0))
        except (TypeError, ValueError, OverflowError):
            usage[key] = 0
    if baseline and all(usage[k] >= int(baseline.get(k, 0)) for k in TOKEN_USAGE_KEYS):
        usage = {k: usage[k] - int(baseline.get(k, 0)) for k in TOKEN_USAGE_KEYS}
    return usage if any(usage.values()) else {}


def token_phase_group(phase_name):
    """Map an engine stage id to the phase label shown in the FoxSwarm panel."""
    name = str(phase_name or "").lower()
    for needle, label in TOKEN_PHASE_GROUPS:
        if needle in name:
            return label
    return "Other"


def format_token_count(value):
    """Compact token count: 950, 48k, 1.2M."""
    n = max(0, int(value or 0))
    if n < 1000:
        return str(n)
    if n < 999_500:
        return f"{n / 1000:.0f}k"
    return f"{n / 1_000_000:.1f}M"


def format_token_usage_line(token_usage):
    """One readable line, heaviest phase first; '' when no agent reported usage."""
    phases = (token_usage or {}).get("by_phase") or {}
    fresh = int((token_usage or {}).get("fresh_tokens") or 0)
    if not phases or fresh <= 0:
        return ""
    ranked = sorted(phases.items(), key=lambda kv: -kv[1]["fresh_tokens"])
    parts = ", ".join(f"{name} {b['share_pct']}% ({format_token_count(b['fresh_tokens'])})" for name, b in ranked)
    line = f"Tokens: {format_token_count(fresh)} fresh, {format_token_count(token_usage.get('cache_read_tokens'))} cached. {parts}."
    missing = int(token_usage.get("unmeasured_calls") or 0)
    if missing:
        line += f" Not measured: {missing} failed or interrupted call{'s' if missing > 1 else ''}."
    return line


class TelemetryTracker:
    """Track agent calls, durations, tokens, retries, stalls, conversation IDs, declared tools, and cap hits."""

    def __init__(self, start_time=None):
        self.start_time = start_time if start_time is not None else time.monotonic()
        self.calls = []
        self.declared_tools = []
        self.proof_caps_total = 0
        self.benchmark_caps_total = 0
        self.anti_patterns_caught_total = 0
        self.stalled_agents_total = 0
        self.prior_token_usage = {}

    def seed_token_usage(self, token_usage):
        """Carry over the token totals of a paused run so a resumed run reports the full cost."""
        self.prior_token_usage = token_usage if isinstance(token_usage, dict) else {}

    def record(
        self,
        phase_name,
        role,
        model,
        duration_s,
        ok,
        retries=0,
        conversation_id=None,
        error=None,
        type_name="self",
        stalled=False,
        prompt_bytes=0,
        output_bytes=0,
        truncated=False,
        tokens=None,
    ):
        entry = {
            "phase": phase_name,
            "role": role,
            "model": model,
            "type_name": str(type_name or "self"),
            "duration_s": round(float(duration_s), 2),
            "ok": bool(ok),
            "retries": int(retries),
            "conversation_id": conversation_id,
        }
        if prompt_bytes:
            entry["prompt_bytes"] = int(prompt_bytes)
        if output_bytes:
            entry["output_bytes"] = int(output_bytes)
        if tokens:
            entry["tokens"] = dict(tokens)
        if truncated:
            entry["truncated"] = True
        if stalled:
            entry["stalled"] = True
            self.stalled_agents_total += 1
        if error:
            entry["error"] = strip_long_dashes(str(error))[:220]
        self.calls.append(entry)

    def add_declared_tools(self, tools):
        for t in tools or []:
            s = str(t).strip()
            if s and s not in self.declared_tools:
                self.declared_tools.append(s)

    def record_round_caps(self, ranking):
        self.proof_caps_total += int(ranking.get("proof_caps_triggered", 0))
        self.benchmark_caps_total += int(ranking.get("benchmark_caps_triggered", 0))
        self.anti_patterns_caught_total += int(ranking.get("anti_patterns_caught", 0))

    def token_usage(self):
        """
        Token totals per phase. Shares use fresh tokens (input + output) because re-read cached
        prefixes dominate raw totals and would hide which role does the work.
        """
        prior = self.prior_token_usage
        phases = {}
        for name, b in (prior.get("by_phase") or {}).items():
            phases[name] = {k: int(b.get(k) or 0) for k in ("calls", *TOKEN_USAGE_KEYS)}
        measured = int(prior.get("measured_calls") or 0)
        unmeasured = int(prior.get("unmeasured_calls") or 0)
        for c in self.calls:
            tokens = c.get("tokens")
            if not tokens:
                unmeasured += 1
                continue
            measured += 1
            bucket = phases.setdefault(token_phase_group(c["phase"]), dict.fromkeys(("calls", *TOKEN_USAGE_KEYS), 0))
            bucket["calls"] += 1
            for key in TOKEN_USAGE_KEYS:
                bucket[key] += int(tokens.get(key) or 0)
        if not measured:
            return {}
        totals = {k: sum(b[k] for b in phases.values()) for k in TOKEN_USAGE_KEYS}
        fresh_total = totals["input_tokens"] + totals["output_tokens"]
        by_phase = {}
        for name in sorted(phases, key=lambda n: TOKEN_GROUP_ORDER.index(n) if n in TOKEN_GROUP_ORDER else 99):
            b = phases[name]
            fresh = b["input_tokens"] + b["output_tokens"]
            by_phase[name] = {**b, "fresh_tokens": fresh, "share_pct": round(100 * fresh / fresh_total) if fresh_total else 0}
        usage = {
            "measured_calls": measured,
            "unmeasured_calls": unmeasured,
            **totals,
            "fresh_tokens": fresh_total,
            "by_phase": by_phase,
        }
        usage["line"] = format_token_usage_line(usage)
        return usage

    def summary(self):
        by_phase = {}
        succeeded = 0
        failed = 0
        retries = 0
        for c in self.calls:
            p = c["phase"]
            bucket = by_phase.setdefault(p, {"spawned": 0, "ok": 0, "failed": 0, "duration_s": 0.0})
            bucket["spawned"] += 1
            if c["ok"]:
                bucket["ok"] += 1
                succeeded += 1
            else:
                bucket["failed"] += 1
                failed += 1
            bucket["duration_s"] = round(bucket["duration_s"] + c["duration_s"], 2)
            retries += c["retries"]

        return {
            "total_agents_spawned": len(self.calls),
            "agents_succeeded": succeeded,
            "agents_failed": failed,
            "stalled_agents_count": self.stalled_agents_total,
            "total_retries": retries,
            "total_wall_s": round(time.monotonic() - self.start_time, 2),
            "proof_caps_triggered": self.proof_caps_total,
            "benchmark_caps_triggered": self.benchmark_caps_total,
            "anti_patterns_caught": self.anti_patterns_caught_total,
            "declared_tools_used": list(self.declared_tools),
            "by_phase": by_phase,
            "token_usage": self.token_usage(),
            "agent_calls": list(self.calls),
        }


def estimate_payload_bytes(obj):
    """Estimate UTF-8 byte size of a prompt or structured agent response for telemetry."""
    if obj is None:
        return 0
    if isinstance(obj, str):
        return len(obj.encode("utf-8", errors="ignore"))
    try:
        return len(json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8", errors="ignore"))
    except Exception:
        return len(str(obj).encode("utf-8", errors="ignore"))
