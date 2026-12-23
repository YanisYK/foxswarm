"""Zero-dependency Harness2-inspired runtime guards for FoxSwarm.

Pure Python stdlib, Windows and POSIX safe, zero subprocesses, zero network calls.
Master toggle: FOXSWARM_HARNESS_GUARDS=0 bypasses guards and restores prior behavior.
"""

from contextlib import contextmanager
import hashlib
import json
import math
import os
import random
import re
import time

__all__ = [
    "DEFAULT_FORBIDDEN_VERDICT_MARKERS",
    "RunLedger",
    "assign_blind_ids",
    "atomic_lockfile",
    "check_diversity_collapse",
    "compute_run_identity",
    "guards_enabled",
    "neutral_fallback_label",
    "parse_optional_score",
    "promote_gate",
    "scrub_personal_paths",
    "validate_experience_entry",
]

DEFAULT_FORBIDDEN_VERDICT_MARKERS = (
    # FoxSwarm Jury / rubric markers
    "proof_cap_80",
    "benchmark_cap_80",
    "rank_tuple",
    "RUBRICS.json",
    "anti_patterns_triggered",
    # Harness2 GRADER_VERDICT_MARKERS (context.py:419-427)
    "deterministic_eval_summary",
    "deterministic_eval_result",
    "judge_scope_and_deterministic_status",
    "Judge findings on the rendered result",
    '"passed_count"',
    '"pass_rate"',
    '"test_pass_rate"',
)

_IGNORED_IDENTITY_PARTS = frozenset({"__pycache__", ".DS_Store", "node_modules", ".pytest_cache"})
_REJECTED_VERDICTS = frozenset({"hurt", "no observed effect", "no_observed_effect"})
_FIELD_TAG_RE = re.compile(r"^\s*(cue|lesson|evidence|verdicts|error_signature|domain|polarity)\s*:\s*(.*)$", re.IGNORECASE)
_URL_RE = re.compile(r"(?:https?|wss?)://[^\s\"'<>`)\]]+", re.IGNORECASE)
_WIN_HOME_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])(?:file:///)?[A-Za-z]:(?:\\{1,2}|/)(?:Users|Documents and Settings)(?:\\{1,2}|/)(?!Public\b|Default\b|DefaultUser0\b|All\b)[A-Za-z0-9][A-Za-z0-9._-]{0,31}"
)
_WSL_HOME_RE = re.compile(r"(?i)(?<![A-Za-z0-9_.-])/mnt/[a-z]/Users/[A-Za-z0-9][A-Za-z0-9._-]{0,31}")
_POSIX_HOME_RE = re.compile(r"(?<![A-Za-z0-9_.:-])(?:file://)?/(?:Users|home)/(?!Shared\b|dev\b)[A-Za-z0-9][A-Za-z0-9._-]{0,31}")


def guards_enabled() -> bool:
    return os.environ.get("FOXSWARM_HARNESS_GUARDS", "1").strip() != "0"


def scrub_personal_paths(text: str) -> str:
    """Replace local Windows/WSL/POSIX user-home prefixes with neutral placeholders."""
    if not text:
        return ""
    urls = []

    def _stash_url(m):
        urls.append(m.group(0))
        return f"__FOXSWARM_URL_{len(urls) - 1}__"

    out = _URL_RE.sub(_stash_url, str(text))
    out = _WIN_HOME_RE.sub("<WIN_USERS_DIR>", out)
    out = _WSL_HOME_RE.sub("<WIN_USERS_DIR>", out)
    out = _POSIX_HOME_RE.sub("<POSIX_HOME_DIR>", out)
    for idx, val in enumerate(urls):
        out = out.replace(f"__FOXSWARM_URL_{idx}__", val)
    return out


def _parse_tagged_multiline(text: str) -> dict:
    """Parse multiline cue/lesson/evidence/verdicts blocks without colon-split truncation."""
    fields = {}
    current = None
    for line in str(text).splitlines():
        m = _FIELD_TAG_RE.match(line)
        if m:
            current = m.group(1).lower()
            fields[current] = [m.group(2).strip()] if m.group(2).strip() else []
        elif current is not None:
            stripped = line.rstrip()
            if stripped:
                fields[current].append(stripped)
    return {k: "\n".join(v).strip() for k, v in fields.items()}


def validate_experience_entry(
    entry,
    *,
    final_approved: bool,
    strict: bool = False,
    forbidden_markers=None,
):
    """Gate durable experience/lesson writes against unapproved runs and verdict leakage."""
    if not final_approved:
        return False, "run_not_approved", None

    markers = DEFAULT_FORBIDDEN_VERDICT_MARKERS if forbidden_markers is None else tuple(forbidden_markers)
    raw_text = json.dumps(entry, ensure_ascii=False) if isinstance(entry, dict) else str(entry or "")
    if not raw_text.strip():
        return False, "empty_entry", None

    low = raw_text.lower()
    for mk in markers:
        if mk and str(mk).lower() in low:
            return False, f"forbidden_marker:{mk}", None

    if isinstance(entry, dict):
        cleaned = dict(entry)
        for key in ("cue", "lesson", "evidence", "text", "summary"):
            if key in cleaned and cleaned[key] is not None:
                cleaned[key] = scrub_personal_paths(str(cleaned[key])).strip()
        verdicts = [str(v).strip().lower() for v in (cleaned.get("verdicts") or cleaned.get("cited_verdicts") or []) if str(v).strip()]
        if verdicts and set(verdicts).issubset(_REJECTED_VERDICTS):
            return False, "non_positive_verdict_only", None
        if strict:
            for req in ("cue", "lesson", "evidence"):
                if not str(cleaned.get(req) or "").strip():
                    return False, f"missing_required:{req}", None
        return True, "ok", cleaned

    cleaned_str = scrub_personal_paths(str(entry)).strip()
    if strict:
        parsed = _parse_tagged_multiline(cleaned_str)
        for req in ("cue", "lesson", "evidence"):
            if not parsed.get(req):
                return False, f"missing_required:{req}", None
        if parsed.get("verdicts"):
            vset = {p.strip().lower() for p in re.split(r"[,;|\n]+", parsed["verdicts"]) if p.strip()}
            if vset and vset.issubset(_REJECTED_VERDICTS):
                return False, "non_positive_verdict_only", None
        parsed["verdicts"] = [p.strip().lower() for p in re.split(r"[,;|\n]+", parsed.get("verdicts", "")) if p.strip()]
        return True, "ok", parsed
    return True, "ok", cleaned_str


def _excel_id(idx: int) -> str:
    chars = []
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        chars.append(chr(ord("A") + rem))
    return "".join(reversed(chars))


def assign_blind_ids(labels, *, run_id: str, round_idx: int, mode: str = "jury"):
    """Assign deterministic anonymized A..Z, AA.. labels via non-cryptographic SHA-1 shuffle."""
    ordered = sorted(str(x) for x in labels)
    # Non-cryptographic deterministic seeding matching Harness2 core/selection.py:71
    digest = hashlib.sha1(f"{run_id}|{round_idx}|{mode}".encode("utf-8")).hexdigest()[:12]
    rng = random.Random(int(digest, 16))
    rng.shuffle(ordered)
    id_to_label = {_excel_id(i): lbl for i, lbl in enumerate(ordered)}
    label_to_id = {lbl: bid for bid, lbl in id_to_label.items()}
    return id_to_label, label_to_id


def neutral_fallback_label(labels, base_label=None) -> str:
    items = [str(x) for x in labels]
    if not items:
        return ""
    if base_label is not None and str(base_label) in items:
        return str(base_label)
    return sorted(items)[0]


class RunLedger:
    """Detect duplicate (phase, agent_key, retry_idx) records and budget overruns."""

    def __init__(self, expected_calls=None, max_budget=None):
        self.expected_calls = expected_calls
        self.max_budget = max_budget
        self._seen = set()
        self.duplicates = []
        self.recorded = 0

    def record(self, phase: str, agent_key: str, *, allow_retry_idx: int = 0) -> list:
        warnings = []
        key = (str(phase), str(agent_key), int(allow_retry_idx))
        if key in self._seen:
            label = f"{phase}:{agent_key}:r{allow_retry_idx}"
            self.duplicates.append(label)
            warnings.append(f"duplicate_call:{label}")
        else:
            self._seen.add(key)
        self.recorded += 1
        if self.max_budget is not None and self.recorded > int(self.max_budget):
            warnings.append(f"budget_exceeded:{self.recorded}>{self.max_budget}")
        return warnings

    def summary(self) -> dict:
        over = self.max_budget is not None and self.recorded > int(self.max_budget)
        return {
            "recorded": self.recorded,
            "duplicates": list(self.duplicates),
            "over_budget": over,
            "expected": self.expected_calls,
        }


def compute_run_identity(config_snapshot: dict, task_prompt: str, source_paths) -> str:
    """Return content-addressed SHA-256[:16] over config, prompt, and source file bytes."""
    h = hashlib.sha256()
    h.update(json.dumps(config_snapshot or {}, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8"))
    h.update(b"\x00")
    h.update(str(task_prompt or "").strip().encode("utf-8"))
    for raw_p in sorted(str(p) for p in (source_paths or ())):
        norm_parts = set(raw_p.replace("\\", "/").split("/"))
        if (norm_parts & _IGNORED_IDENTITY_PARTS) or raw_p.endswith(".pyc"):
            continue
        h.update(b"\x01")
        h.update(raw_p.replace("\\", "/").encode("utf-8"))
        if os.path.isfile(raw_p):
            try:
                with open(raw_p, "rb") as fh:
                    h.update(fh.read())
            except OSError:
                h.update(b"<unreadable>")
    return h.hexdigest()[:16]


def promote_gate(base_scores: dict, cand_scores: dict, *, max_drop: float = 0.02, min_gain: float = 0.01):
    """Fail-closed paired comparison gate before promoting a candidate harness or prompt."""
    base_keys = set((base_scores or {}).keys())
    cand_keys = set((cand_scores or {}).keys())
    if not base_keys:
        return False, "empty_baseline"
    if base_keys != cand_keys:
        missing = sorted(base_keys - cand_keys)
        extra = sorted(cand_keys - base_keys)
        return False, f"incomplete_coverage:missing={missing[:5]},extra={extra[:5]}"
    deltas = []
    for k in sorted(base_keys):
        bv, cv = base_scores[k], cand_scores[k]
        if isinstance(bv, bool) or isinstance(cv, bool) or not isinstance(bv, (int, float)) or not isinstance(cv, (int, float)):
            return False, f"invalid_score:{k}"
        if not (math.isfinite(bv) and math.isfinite(cv)):
            return False, f"non_finite_score:{k}"
        deltas.append(float(cv) - float(bv))
    worst = min(deltas)
    mean = sum(deltas) / len(deltas)
    if worst < -float(max_drop) - 1e-12:
        return False, f"worst_delta_below_limit:{worst:.4f}<-{max_drop:.4f}"
    if mean < float(min_gain) - 1e-12:
        return False, f"mean_delta_below_limit:{mean:.4f}<{min_gain:.4f}"
    return True, f"promoted:mean={mean:.4f},worst={worst:.4f}"


def check_diversity_collapse(texts, *, threshold: float = 0.85) -> dict:
    """Compute pairwise non-empty line-Jaccard similarity across parallel candidate texts."""
    sets = [
        {ln.strip() for ln in str(t or "").splitlines() if ln.strip()}
        for t in (texts or ())
    ]
    n = len(sets)
    if n < 2:
        return {"mean_line_jaccard": 0.0, "collapsed": False, "pairs": 0}
    total = 0.0
    pairs = 0
    for i in range(n):
        for j in range(i + 1, n):
            union = sets[i] | sets[j]
            sim = (len(sets[i] & sets[j]) / len(union)) if union else 1.0
            total += sim
            pairs += 1
    mean_sim = total / pairs if pairs else 0.0
    return {"mean_line_jaccard": round(mean_sim, 4), "collapsed": mean_sim > float(threshold), "pairs": pairs}


def is_blind_ab_enabled(guards_mod=None, env=None) -> bool:
    """Return True when blind A..Z visual A/B IDs are active (default ON unless explicitly disabled)."""
    e = os.environ if env is None else env
    if str(e.get("FOXSWARM_BLIND_IDS", "1")).strip() == "0":
        return False
    mod = guards_mod
    if mod is None:
        return guards_enabled(env=e)
    try:
        enabled = mod.guards_enabled(env=e) if env is not None else mod.guards_enabled()
    except TypeError:
        enabled = mod.guards_enabled()
    return bool(enabled and hasattr(mod, "assign_blind_ids"))


def is_strict_experience_enabled(env=None) -> bool:
    """Return True when FOXSWARM_STRICT_EXPERIENCE=1 enforces strict lesson admission."""
    e = os.environ if env is None else env
    return str(e.get("FOXSWARM_STRICT_EXPERIENCE", "0")).strip() == "1"


def resolve_workflow_attribution_mode(mem_dir_path: str, lesson_attr_mod) -> str:
    """Resolve effective attribution mode ('off' | 'shadow' | 'enforce') fail-closed for a memory dir."""
    mode = "off"
    if lesson_attr_mod is not None:
        try:
            if hasattr(lesson_attr_mod, "resolve_effective_attribution_mode"):
                mode = lesson_attr_mod.resolve_effective_attribution_mode(mem_dir_path)
            elif hasattr(lesson_attr_mod, "attribution_mode"):
                raw = lesson_attr_mod.attribution_mode()
                mode = "shadow" if raw == "auto" else raw
        except Exception:
            mode = "off"
    return mode if mode in ("off", "shadow", "enforce") else "off"


def parse_optional_score(val):
    """Parse an integer score in [0, 100]; return None for None/bool/NaN/non-numeric."""
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        num = float(val)
    elif isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        try:
            num = float(s)
        except ValueError:
            return None
    else:
        return None
    if not math.isfinite(num):
        return None
    return max(0, min(100, int(round(num))))


@contextmanager
def atomic_lockfile(lock_path, *, timeout_s: float = 5.0, stale_s: float = 30.0):
    """Cross-platform O_CREAT|O_EXCL advisory lockfile with bounded backoff and stale recovery."""
    lock_str = os.fspath(lock_path)
    parent = os.path.dirname(lock_str)
    if parent:
        os.makedirs(parent, exist_ok=True)
    deadline = time.monotonic() + max(0.05, float(timeout_s))
    delay = 0.01
    fd = None
    while True:
        try:
            fd = os.open(lock_str, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, f"{os.getpid()}:{time.time():.3f}".encode("ascii"))
            os.close(fd)
            fd = None
            break
        except FileExistsError:
            try:
                age = time.time() - os.path.getmtime(lock_str)
                if age > float(stale_s):
                    os.unlink(lock_str)
                    continue
            except OSError:
                continue
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Could not acquire lockfile within {timeout_s}s: {os.path.basename(lock_str)}")
            time.sleep(delay)
            delay = min(0.1, delay * 1.6)
    try:
        yield lock_str
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(lock_str)
        except OSError:
            pass
