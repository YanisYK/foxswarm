"""Zero-dependency quota detection, reset-window parsing, atomic checkpointing,
and cooperative 0-token wait loops for FoxSwarm (Issue #39).

Pure Python 3 stdlib only, Windows and POSIX safe, zero subprocesses, zero
network calls, and zero imports from sibling FoxSwarm modules.
"""

from __future__ import annotations

import asyncio
import datetime
import email.utils
import hashlib
import inspect
import json
import math
import os
import posixpath
import re
import tempfile
import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

__all__ = [
    "CANCEL_SENTINEL_FILENAME",
    "DEFAULT_BUFFER_SECONDS",
    "DEFAULT_POLL_SECONDS",
    "DEFAULT_WAIT_SECONDS",
    "MAX_WAIT_SECONDS",
    "MIN_POLL_SECONDS",
    "MIN_WAIT_SECONDS",
    "RESUME_CHECKPOINT_FILENAME",
    "RUN_ID_RE",
    "QuotaExhaustedError",
    "atomic_write_json",
    "build_paused_quota_handoff",
    "build_resume_checkpoint",
    "compute_file_sha256",
    "format_utc_iso",
    "get_cancel_sentinel_path",
    "get_resume_checkpoint_path",
    "is_quota_or_rate_limit_error",
    "is_run_cancelled_sentinel",
    "is_valid_run_id",
    "load_resume_checkpoint",
    "parse_iso_utc_timestamp",
    "parse_quota_reset_delay_s",
    "resolve_default_runs_dir",
    "resolve_safe_run_dir",
    "sanitize_quota_reason",
    "save_resume_checkpoint",
    "verify_completed_tracks",
    "wait_for_quota_reset_async",
    "wait_for_quota_reset_sync",
]

RESUME_CHECKPOINT_FILENAME = "resume_checkpoint.json"
CANCEL_SENTINEL_FILENAME = "cancel.flag"
_CANCEL_SENTINEL_ALIASES = (
    CANCEL_SENTINEL_FILENAME,
    "CANCEL",
    "CANCELLED",
    "cancel_requested",
)

DEFAULT_WAIT_SECONDS = 900
MIN_WAIT_SECONDS = 30
MAX_WAIT_SECONDS = 21600
DEFAULT_BUFFER_SECONDS = 30
DEFAULT_POLL_SECONDS = 5.0
MIN_POLL_SECONDS = 0.02

RUN_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{3,160}$")

# Traceback / test-harness framing lines stripped before quota pattern matching
# so filenames like foxswarm_quota.py or line numbers like "line 429" never
# create false positives.
_PY_TRACEBACK_FRAME_RE = re.compile(
    r'^\s*File\s+"[^"]+",\s+line\s+\d+(?:,\s+in\s+\S+)?\s*$',
    re.MULTILINE,
)
_JS_STACK_FRAME_RE = re.compile(
    r"^\s*at\s+(?:[^\r\n(]+\s+\()?[^\r\n)]+:\d+:\d+\)?\s*$",
    re.MULTILINE,
)
_UNITTEST_HEADER_RE = re.compile(
    r"^\s*(?:FAIL|ERROR)\s*:\s*test_[A-Za-z0-9_]+(?:\s+\([^)]+\))?\s*$",
    re.MULTILINE,
)

# Ordinary local syntax, runtime, and test exceptions that must not be
# misclassified as upstream quota exhaustion.
_LOCAL_CODE_ERROR_RE = re.compile(
    r"^\s*(?:"
    r"SyntaxError|IndentationError|TabError|NameError|TypeError|"
    r"AttributeError|KeyError|IndexError|ValueError|ZeroDivisionError|"
    r"ImportError|ModuleNotFoundError|AssertionError|FileNotFoundError|"
    r"IsADirectoryError|PermissionError|UnboundLocalError|"
    r"ReferenceError|RangeError|URIError"
    r")\s*:",
    re.MULTILINE,
)
_CODE_REF_EXCLUSION_RE = re.compile(
    r"(?i)\b(?:is\s+not\s+defined|cannot\s+import\s+name|"
    r"has\s+no\s+attribute|no\s+module\s+named|missing\s+\d+\s+required)\b"
)

# High-precision upstream quota / rate-limit signatures.
_HARD_API_QUOTA_PATTERNS = (
    re.compile(r"\bRESOURCE_EXHAUSTED\b", re.IGNORECASE),
    re.compile(r"\b(?:ResourceExhausted|QuotaExhaustedError|RateLimitError|TooManyRequests)\b"),
    re.compile(
        r"\b(?:rate_limit_exceeded|insufficient[\s_-]quota|quota_exceeded|quota_exhausted)\b",
        re.IGNORECASE,
    ),
    re.compile(r"\btoo\s+many\s+requests\b", re.IGNORECASE),
    re.compile(
        r"(?i)(?<!exit\s)(?<!return\s)\b(?:http(?:/\d(?:\.\d)?)?|status(?:\s+code)?|"
        r"status_code|grpc\s+code|error(?:\s+code)?|response\s+code)\s*[:=\s/-]\s*429\b"
    ),
    re.compile(
        r'(?i)["\'](?:status|code|status_code|http_status)["\']\s*:\s*["\']?429\b'
    ),
    re.compile(
        r"(?i)\b429\s*(?:[:\-]\s*)?(?:too\s+many\s+requests|resource_exhausted|"
        r"rate\s*limit|quota|usage\s+limit|try\s+again|retry)\b"
    ),
    re.compile(
        r"(?i)\bretry[- ]after\s*[:=]\s*"
        r"(?:\d+(?:\.\d+)?|[A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4})"
    ),
)

_SOFT_QUOTA_PATTERNS = (
    re.compile(
        r"(?i)\b(?:quota|usage|rate|request|token|credit|message|prompt|model|api)\s+"
        r"(?:limit|cap|allowance|budget)\s*"
        r"(?:(?:has\s+been|is|was)\s+)?(?:reached|exceeded|exhausted|hit|met|depleted)\b"
    ),
    re.compile(
        r"(?i)\b(?:exceeded|reached|hit|exhausted|depleted|out\s+of)\s+"
        r"(?:your\s+|the\s+|current\s+|daily\s+|hourly\s+|5[- ]?hour\s+|api\s+|model\s+)?"
        r"(?:quota|usage\s+limit|rate\s+limit|request\s+limit|token\s+limit|credits?|capacity)\b"
    ),
    re.compile(
        r"(?i)\bquota\s+(?:(?:has\s+been|is|was)\s+)?"
        r"(?:exceeded|exhausted|depleted|limit|reached|hit|"
        r"will\s+reset|resets?|reset\s+in|reset\s+at)\b"
    ),
    re.compile(r"(?i)\b(?:usage|rate|spending|billing|plan)\s+limit\b"),
    re.compile(r"(?i)\brate[- ]limited\b"),
    re.compile(r"(?i)\b(?:5[- ]?hour|rolling|daily|hourly)\s+(?:quota|usage\s+limit)\b"),
    re.compile(
        r"(?i)\b(?:requests|tokens)\s+per\s+(?:minute|hour|day|second)\s+"
        r"(?:limit|quota|exceeded|reached)\b"
    ),
    re.compile(r"(?i)\b(?:model|server|service)\s+capacity\s+exhausted\b"),
    re.compile(
        r"(?i)\b(?:quota|usage|limit|window|allowance|capacity)\s+"
        r"(?:will\s+)?resets?\s+(?:in|at|after|on)\b"
    ),
    re.compile(
        r"(?i)\bresets?\s+in\s+(?:\d+(?:\.\d+)?\s*"
        r"(?:d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|"
        r"s|sec|secs|second|seconds)(?![A-Za-z])|\d{1,2}:\d{2})\b"
    ),
    re.compile(
        r"(?i)\b(?:please\s+)?(?:try\s+again|retry)\s+(?:in|after)\s+"
        r"(?:\d+(?:\.\d+)?\s*(?:d|day|days|h|hr|hrs|hour|hours|m|min|mins|"
        r"minute|minutes|s|sec|secs|second|seconds)(?![A-Za-z])|\d{1,2}:\d{2})\b"
    ),
)

# Reset window parsing patterns.
_RETRY_AFTER_NUM_RE = re.compile(
    r'(?i)(?:\bretry[-_ ]?after\b|["\']retry[_-]?after["\'])\s*[:=]\s*["\']?(\d+(?:\.\d+)?)\b'
)
_RETRY_DELAY_RE = re.compile(
    r'(?i)["\']?retry[_-]?delay["\']?\s*[:=]\s*["\']?(\d+(?:\.\d+)?)\s*s\b'
)
_RETRY_AFTER_DATE_RE = re.compile(
    r"(?i)\bretry[- ]after\s*[:=]\s*"
    r"([A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC))"
)
_ISO_TS_RE = re.compile(
    r"\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?"
    r"(?:Z|[+-]\d{2}:?\d{2}|\s*UTC)?)\b",
    re.IGNORECASE,
)
_ISO_CUE_RE = re.compile(
    r"(?i)(?:resets?\s+(?:at|on)|until|available\s+(?:at|after)|"
    r"retry\s+(?:at|after)|try\s+again\s+(?:at|after)|"
    r"reset[_-]?(?:at|time)[\"']?\s*[:=]\s*[\"']?)\s*$"
)
_DURATION_UNIT_RE = re.compile(
    r"(?i)(?<![0-9.])(\d+(?:\.\d+)?)\s*"
    r"(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])"
)
_DURATION_ATOM = (
    r"\d+(?:\.\d+)?\s*"
    r"(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])"
)
_DURATION_SEQ_PATTERN = (
    rf"{_DURATION_ATOM}(?:(?:\s*,?\s*(?:and\s+)?|\s*){_DURATION_ATOM})*"
)
_ANCHORED_DURATION_RE = re.compile(
    rf"(?i)\b(?:resets?\s+in|reset\s+after|try\s+again\s+(?:in|after)|"
    rf"retry\s+(?:in|after)|wait(?:\s+for)?|available\s+in|cooldown(?:\s+of)?|"
    rf"back\s+in)\s+(?:about\s+|approximately\s+)?({_DURATION_SEQ_PATTERN})"
)
_ANCHORED_HMS_RE = re.compile(
    r"(?i)\b(?:resets?\s+in|reset\s+after|try\s+again\s+in|retry\s+in|wait(?:\s+for)?)\s+"
    r"(\d{1,2}):(\d{2})(?::(\d{2}))?\b"
)
_STANDALONE_DURATION_RE = re.compile(
    rf"(?i)(?<![A-Za-z0-9_-])({_DURATION_SEQ_PATTERN})"
)
_WINDOW_NOUN_AFTER_RE = re.compile(
    r"(?i)^\s*[-]?\s*(?:usage|limit|quota|window|rolling|plan|cycle|period|cap|allowance)\b"
)
_CLOCK_TS_RE = re.compile(
    r"(?i)\b(?:resets?\s+at|reset\s+at|until|available\s+at|try\s+again\s+at|"
    r"retry\s+at|at)\s+"
    r"(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?\s*"
    r"(UTC|GMT|Z|[+-]\d{2}:?\d{2})?\b"
)

# Sanitization patterns (written without literal personal paths or long dashes).
_LONG_DASH_RE = re.compile("[\u2013\u2014]")
_CTRL_WS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_MULTI_WS_RE = re.compile(r"\s+")
_BEARER_RE = re.compile(
    r"(?i)((?:authorization\s*[:=]\s*)?bearer\s+)[A-Za-z0-9._~+/=-]{8,}"
)
_URL_CREDS_RE = re.compile(r"(?i)(https?://)[^@\s/]+:[^@\s/]+@")
_URL_SECRET_PARAM_RE = re.compile(
    r"(?i)([?&](?:key|api[_-]?key|apikey|token|access[_-]?token|secret|auth|sig|signature)=)"
    r"[^&\s\"'<>]+"
)
_PREFIXED_TOKEN_RE = re.compile(
    r"\b(?:AIza[0-9A-Za-z_-]{20,}|"
    r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|"
    r"(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|ya29)[._-][A-Za-z0-9._-]{12,}|"
    r"(?:sk|ghp|gho|ghu|ghs|ghr|glpat)[A-Za-z0-9_-]{16,})\b"
)
_KV_SECRET_RE = re.compile(
    r"(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|"
    r"client[_-]?secret|session[_-]?token|cookie|password|passwd|secret|token)\s*"
    r"([=:])\s*(?:\"[^\"\s]{6,}\"|'[^'\s]{6,}'|[^\s,&;'\"}\]]{6,})"
)
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_WIN_HOME_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])(?:file:///)?[A-Za-z]:(?:\\{1,2}|/)"
    r"(?:Users|Documents and Settings)(?:\\{1,2}|/)"
    r"(?!Public\b|Default\b|DefaultUser0\b|All\b)[A-Za-z0-9][A-Za-z0-9._-]{0,31}"
)
_WSL_HOME_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_.-])/mnt/[a-z]/(?:Users)/[A-Za-z0-9][A-Za-z0-9._-]{0,31}"
)
_POSIX_HOME_RE = re.compile(
    r"(?<![A-Za-z0-9_.:-])(?:file://)?/(?:Users|home)/"
    r"(?!Shared\b|dev\b)[A-Za-z0-9][A-Za-z0-9._-]{0,31}"
)

_UNIT_SECONDS = {
    "d": 86400.0,
    "day": 86400.0,
    "days": 86400.0,
    "h": 3600.0,
    "hr": 3600.0,
    "hrs": 3600.0,
    "hour": 3600.0,
    "hours": 3600.0,
    "m": 60.0,
    "min": 60.0,
    "mins": 60.0,
    "minute": 60.0,
    "minutes": 60.0,
    "s": 1.0,
    "sec": 1.0,
    "secs": 1.0,
    "second": 1.0,
    "seconds": 1.0,
}


def format_utc_iso(epoch_s: float) -> str:
    """Format a POSIX epoch timestamp as a compact UTC ISO-8601 string."""
    dt = datetime.datetime.fromtimestamp(float(epoch_s), tz=datetime.timezone.utc)
    return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_iso_utc_timestamp(raw_iso: str) -> float | None:
    """Parse an ISO-8601 timestamp string into a UTC POSIX epoch float."""
    if not isinstance(raw_iso, str):
        return None
    text = raw_iso.strip()
    if not text:
        return None
    if text.upper().endswith(" UTC"):
        text = text[:-4].strip() + "+00:00"
    elif text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt.timestamp()


def sanitize_quota_reason(error_text: object, max_chars: int = 240) -> str:
    """Sanitize a quota error message: strip secrets, PII, local paths, and long dashes."""
    if error_text is None:
        return ""
    text = str(error_text)
    if not text.strip():
        return ""
    text = _LONG_DASH_RE.sub("-", text)
    text = _CTRL_WS_RE.sub(" ", text)
    text = _URL_CREDS_RE.sub(r"\1[REDACTED]@", text)
    text = _URL_SECRET_PARAM_RE.sub(r"\1[REDACTED]", text)
    text = _BEARER_RE.sub(r"\1[REDACTED]", text)
    text = _KV_SECRET_RE.sub(r"\1\2[REDACTED]", text)
    text = _PREFIXED_TOKEN_RE.sub("[REDACTED]", text)
    text = _EMAIL_RE.sub("[REDACTED_EMAIL]", text)
    text = _WIN_HOME_RE.sub("<USER_DIR>", text)
    text = _WSL_HOME_RE.sub("<USER_DIR>", text)
    text = _POSIX_HOME_RE.sub("<USER_DIR>", text)
    text = _MULTI_WS_RE.sub(" ", text).strip()

    limit = max(0, int(max_chars))
    if limit == 0:
        return ""
    if len(text) <= limit:
        return text
    if limit <= 3:
        return text[:limit]
    return text[: limit - 3].rstrip() + "..."


class QuotaExhaustedError(RuntimeError):
    """Raised when an upstream model/API quota or rate-limit window is exhausted."""

    def __init__(
        self,
        reason: str,
        raw_error: str = "",
        retry_after_s: int | float = 0,
        resume_at_iso: str = "",
        stage_id: str = "",
        role: str = "",
    ) -> None:
        clean_reason = sanitize_quota_reason(reason or raw_error) or "Quota or rate limit exhausted"
        try:
            retry_s = max(0, int(round(float(retry_after_s or 0))))
        except (TypeError, ValueError):
            retry_s = 0
        self.reason = clean_reason
        self.raw_error = str(raw_error or "")
        self.retry_after_s = retry_s
        self.resume_at_iso = str(resume_at_iso or "")
        self.stage_id = str(stage_id or "")
        self.role = str(role or "")

        parts = [clean_reason]
        if self.stage_id:
            parts.append(f"stage={self.stage_id}")
        if self.role:
            parts.append(f"role={self.role}")
        if self.retry_after_s > 0:
            parts.append(f"retry_after_s={self.retry_after_s}")
        if self.resume_at_iso:
            parts.append(f"resume_at={self.resume_at_iso}")
        super().__init__(" | ".join(parts))

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-safe summary dictionary of this quota exception."""
        return {
            "reason": self.reason,
            "retry_after_s": self.retry_after_s,
            "resume_at_iso": self.resume_at_iso,
            "stage_id": self.stage_id,
            "role": self.role,
        }


def is_quota_or_rate_limit_error(error_text: object) -> bool:
    """Return True when error_text represents an upstream quota or rate-limit fault.

    Avoids false positives on ordinary Python/JS syntax errors, assertion
    failures, missing imports, traceback line numbers, or test names.
    """
    if isinstance(error_text, QuotaExhaustedError):
        return True
    if error_text is None:
        return False
    raw = str(error_text).strip()
    if not raw:
        return False

    cleaned = _PY_TRACEBACK_FRAME_RE.sub("", raw)
    cleaned = _JS_STACK_FRAME_RE.sub("", cleaned)
    cleaned = _UNITTEST_HEADER_RE.sub("", cleaned)
    cleaned = cleaned.strip()
    if not cleaned:
        return False

    is_local_code_err = bool(_LOCAL_CODE_ERROR_RE.search(cleaned))
    if is_local_code_err and _CODE_REF_EXCLUSION_RE.search(cleaned):
        return False

    for pat in _HARD_API_QUOTA_PATTERNS:
        if pat.search(cleaned):
            if is_local_code_err:
                # Reject local assertion/syntax/name/key errors even if their
                # message quotes "429" or "RESOURCE_EXHAUSTED".
                if re.search(
                    r"^\s*(?:AssertionError|SyntaxError|IndentationError|TabError|"
                    r"NameError|ImportError|ModuleNotFoundError|AttributeError|"
                    r"TypeError|KeyError|IndexError|FileNotFoundError)\s*:",
                    cleaned,
                    re.MULTILINE,
                ):
                    return False
            return True

    if is_local_code_err:
        return False

    return any(pat.search(cleaned) for pat in _SOFT_QUOTA_PATTERNS)


def _sum_duration_tokens(fragment: str) -> int | None:
    total = 0.0
    matched = False
    for m in _DURATION_UNIT_RE.finditer(fragment):
        val = float(m.group(1))
        unit = m.group(2).lower()
        mult = _UNIT_SECONDS.get(unit)
        if mult is not None:
            total += val * mult
            matched = True
    if not matched:
        return None
    return max(0, int(math.ceil(total)))


def _parse_retry_after(text: str, now_ts: float) -> tuple[int, str] | None:
    m_num = _RETRY_AFTER_NUM_RE.search(text)
    if m_num:
        return max(0, int(math.ceil(float(m_num.group(1))))), "retry_after"
    m_delay = _RETRY_DELAY_RE.search(text)
    if m_delay:
        return max(0, int(math.ceil(float(m_delay.group(1))))), "retry_after"
    m_date = _RETRY_AFTER_DATE_RE.search(text)
    if m_date:
        try:
            dt = email.utils.parsedate_to_datetime(m_date.group(1))
        except (TypeError, ValueError):
            dt = None
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            delta = dt.timestamp() - now_ts
            if delta > 0:
                return int(math.ceil(delta)), "retry_after_http_date"
    return None


def _parse_iso_future(text: str, now_ts: float) -> tuple[int, str] | None:
    cued_delta: int | None = None
    first_future: int | None = None
    for m in _ISO_TS_RE.finditer(text):
        ts = parse_iso_utc_timestamp(m.group(1))
        if ts is None:
            continue
        delta = ts - now_ts
        if delta <= 0:
            continue
        secs = int(math.ceil(delta))
        prefix = text[max(0, m.start() - 40) : m.start()]
        if _ISO_CUE_RE.search(prefix):
            cued_delta = secs
            break
        if first_future is None:
            first_future = secs
    chosen = cued_delta if cued_delta is not None else first_future
    if chosen is not None:
        return chosen, "iso_timestamp"
    return None


def _parse_relative_duration(text: str) -> tuple[int, str] | None:
    m_anch = _ANCHORED_DURATION_RE.search(text)
    if m_anch:
        secs = _sum_duration_tokens(m_anch.group(1))
        if secs is not None:
            return secs, "relative_duration"

    m_hms = _ANCHORED_HMS_RE.search(text)
    if m_hms:
        h = int(m_hms.group(1))
        mins = int(m_hms.group(2))
        sec = int(m_hms.group(3) or 0)
        if mins < 60 and sec < 60:
            return h * 3600 + mins * 60 + sec, "relative_duration"

    for m in _STANDALONE_DURATION_RE.finditer(text):
        start, end = m.start(1), m.end(1)
        # Skip hyphenated quota window labels like "5-hour usage limit".
        if re.search(r"^\d+\s*-\s*(?:hour|hr|day|minute|min)\b", text[start : end + 12], re.IGNORECASE):
            continue
        if _WINDOW_NOUN_AFTER_RE.search(text[end : end + 24]):
            continue
        secs = _sum_duration_tokens(m.group(1))
        if secs is not None:
            return secs, "relative_duration"
    return None


def _parse_tz_token(tz_raw: str | None) -> datetime.timezone:
    if not tz_raw:
        return datetime.timezone.utc
    token = tz_raw.strip().upper()
    if token in ("UTC", "GMT", "Z"):
        return datetime.timezone.utc
    m = re.fullmatch(r"([+-])(\d{2}):?(\d{2})", token)
    if not m:
        return datetime.timezone.utc
    sign = 1 if m.group(1) == "+" else -1
    offset = datetime.timedelta(hours=int(m.group(2)), minutes=int(m.group(3)))
    return datetime.timezone(sign * offset)


def _parse_clock_timestamp(text: str, now_ts: float) -> tuple[int, str] | None:
    for m in _CLOCK_TS_RE.finditer(text):
        hour = int(m.group(1))
        minute_raw = m.group(2)
        second_raw = m.group(3)
        ampm = (m.group(4) or "").lower()
        tz_raw = m.group(5)
        # Require minutes, am/pm, or timezone so phrases like "at 5" do not match.
        if minute_raw is None and not ampm and not tz_raw:
            continue
        minute = int(minute_raw or 0)
        second = int(second_raw or 0)
        if minute >= 60 or second >= 60:
            continue
        if ampm:
            if hour < 1 or hour > 12:
                continue
            if ampm == "am":
                hour = 0 if hour == 12 else hour
            else:
                hour = 12 if hour == 12 else hour + 12
        elif hour > 23:
            continue

        tz = _parse_tz_token(tz_raw)
        now_dt = datetime.datetime.fromtimestamp(now_ts, tz=tz)
        candidate = now_dt.replace(hour=hour, minute=minute, second=second, microsecond=0)
        if candidate <= now_dt:
            candidate += datetime.timedelta(days=1)
        delta = int(math.ceil(candidate.timestamp() - now_ts))
        if delta > 0:
            return delta, "clock_timestamp"
    return None


def parse_quota_reset_delay_s(
    error_text: object,
    now_epoch: float | None = None,
    default_wait_s: int = DEFAULT_WAIT_SECONDS,
    min_wait_s: int = MIN_WAIT_SECONDS,
    max_wait_s: int = MAX_WAIT_SECONDS,
    buffer_s: int = DEFAULT_BUFFER_SECONDS,
    attempt: int = 0,
) -> dict[str, Any]:
    """Parse an explicit quota reset delay/timestamp or fall back to bounded backoff.

    Returns dict with keys: delay_s, base_delay_s, buffer_s, source, resume_at_iso.
    """
    now_ts = float(time.time()) if now_epoch is None else float(now_epoch)
    min_w = max(0, int(round(float(min_wait_s))))
    max_w = max(min_w, int(round(float(max_wait_s))))
    buf_s = max(0, int(round(float(buffer_s))))
    default_w = max(1, int(round(float(default_wait_s))))
    att = max(0, int(attempt or 0))
    text = str(error_text or "")

    parsed = (
        _parse_retry_after(text, now_ts)
        or _parse_iso_future(text, now_ts)
        or _parse_relative_duration(text)
        or _parse_clock_timestamp(text, now_ts)
    )

    if parsed is not None:
        base_delay_s, source = parsed
        applied_buffer_s = buf_s
        delay_s = max(min_w, min(max_w, base_delay_s + applied_buffer_s))
    else:
        base_delay_s = int(default_w * (2 ** min(att, 6)))
        applied_buffer_s = 0
        source = "fallback_backoff"
        delay_s = max(min_w, min(max_w, base_delay_s))

    return {
        "delay_s": int(delay_s),
        "base_delay_s": int(base_delay_s),
        "buffer_s": int(applied_buffer_s),
        "source": source,
        "resume_at_iso": format_utc_iso(now_ts + delay_s),
    }


def compute_file_sha256(file_path: str | os.PathLike[str]) -> tuple[str, int]:
    """Stream-compute (sha256_hex, size_bytes) for a regular file."""
    path_str = os.fspath(file_path)
    hasher = hashlib.sha256()
    total_bytes = 0
    with open(path_str, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
            total_bytes += len(chunk)
    return hasher.hexdigest(), total_bytes


def is_valid_run_id(run_id: object) -> bool:
    """Validate run_id strictly against ^[A-Za-z0-9_.-]{3,160}$ without traversal."""
    if not isinstance(run_id, str):
        return False
    if not RUN_ID_RE.fullmatch(run_id):
        return False
    if ".." in run_id or run_id.startswith(".") or run_id.endswith("."):
        return False
    return True


def resolve_default_runs_dir() -> str:
    """Resolve the default FoxSwarm runs root directory."""
    env_runs = os.environ.get("FOXSWARM_RUNS_DIR", "").strip()
    if env_runs:
        return os.path.abspath(env_runs)
    env_home = os.environ.get("FOXSWARM_HOME", "").strip()
    if env_home:
        return os.path.abspath(os.path.join(env_home, "runs"))
    gemini_home = os.environ.get("GEMINI_HOME", "").strip()
    if not gemini_home:
        gemini_home = os.path.join(os.path.expanduser("~"), ".gemini")
    return os.path.abspath(os.path.join(gemini_home, "foxswarm", "runs"))


def _is_within_real_dir(parent_real: str, child_real: str, *, allow_equal: bool = False) -> bool:
    norm_parent = os.path.normcase(parent_real)
    norm_child = os.path.normcase(child_real)
    try:
        common = os.path.commonpath([norm_parent, norm_child])
    except ValueError:
        return False
    if common != norm_parent:
        return False
    if not allow_equal and norm_child == norm_parent:
        return False
    return True


def _has_symlink_component(base_dir: str, target_path: str) -> bool:
    """Return True if target_path or any relative segment under base_dir is a symlink."""
    try:
        rel = os.path.relpath(os.path.abspath(target_path), os.path.abspath(base_dir))
    except ValueError:
        return True
    if rel == ".." or rel.startswith(".." + os.sep):
        return True
    cur = os.path.abspath(base_dir)
    for part in Path(rel).parts:
        if part in ("", "."):
            continue
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            return True
    return False


def resolve_safe_run_dir(
    run_id: str,
    runs_dir: str | os.PathLike[str] | None = None,
) -> str:
    """Validate run_id and resolve <runs_dir>/<run_id> without traversal or symlinks."""
    if not is_valid_run_id(run_id):
        raise ValueError(f"Invalid run_id: {run_id!r}")
    raw_base = os.fspath(runs_dir) if runs_dir is not None and str(runs_dir).strip() else resolve_default_runs_dir()
    if not isinstance(raw_base, str) or "\x00" in raw_base or not raw_base.strip():
        raise ValueError("Invalid runs_dir")
    base_abs = os.path.abspath(raw_base)
    candidate = os.path.join(base_abs, run_id)
    if os.path.islink(candidate):
        raise ValueError(f"Symlink run directory rejected: {run_id!r}")
    base_real = os.path.realpath(base_abs)
    cand_real = os.path.realpath(candidate)
    if not _is_within_real_dir(base_real, cand_real, allow_equal=False):
        raise ValueError(f"Run directory escapes runs_dir: {run_id!r}")
    return candidate


def get_resume_checkpoint_path(
    run_id: str,
    runs_dir: str | os.PathLike[str] | None = None,
) -> str:
    """Return the validated path to <runs_dir>/<run_id>/resume_checkpoint.json."""
    run_dir = resolve_safe_run_dir(run_id, runs_dir)
    return os.path.join(run_dir, RESUME_CHECKPOINT_FILENAME)


def get_cancel_sentinel_path(
    run_id: str,
    runs_dir: str | os.PathLike[str] | None = None,
) -> str:
    """Return the validated path to <runs_dir>/<run_id>/cancel.flag."""
    run_dir = resolve_safe_run_dir(run_id, runs_dir)
    return os.path.join(run_dir, CANCEL_SENTINEL_FILENAME)


def is_run_cancelled_sentinel(
    run_id: str,
    runs_dir: str | os.PathLike[str] | None = None,
) -> bool:
    """Return True if a valid non-symlink cancel sentinel file exists for run_id."""
    try:
        run_dir = resolve_safe_run_dir(run_id, runs_dir)
    except ValueError:
        return False
    if not os.path.isdir(run_dir) or os.path.islink(run_dir):
        return False
    for name in _CANCEL_SENTINEL_ALIASES:
        sentinel = os.path.join(run_dir, name)
        if os.path.exists(sentinel) and not os.path.islink(sentinel) and os.path.isfile(sentinel):
            return True
    return False


def atomic_write_json(file_path: str | os.PathLike[str], payload: dict[str, Any]) -> str:
    """Atomically write a JSON object as UTF-8 (no BOM) via same-dir temp file + os.replace."""
    target = os.path.abspath(os.fspath(file_path))
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    if os.path.islink(target):
        raise ValueError(f"Refusing to write through symlink: {target}")
    encoded = (json.dumps(payload, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    fd, tmp_path = tempfile.mkstemp(prefix=".foxswarm_tmp_", suffix=".json", dir=parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(encoded)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return target


def _resolve_track_candidate(raw_path: str, run_dir: str | None) -> tuple[str | None, str | None]:
    if not isinstance(raw_path, str) or not raw_path.strip() or "\x00" in raw_path:
        return None, "missing_file_path"
    if run_dir is not None:
        run_abs = os.path.abspath(run_dir)
        run_real = os.path.realpath(run_abs)
        candidate = os.path.abspath(raw_path) if os.path.isabs(raw_path) else os.path.abspath(os.path.join(run_abs, raw_path))
        if _has_symlink_component(run_abs, candidate):
            return None, "symlink_rejected"
        cand_real = os.path.realpath(candidate)
        if not _is_within_real_dir(run_real, cand_real, allow_equal=False):
            return None, "path_outside_run_dir"
        return candidate, None

    if not os.path.isabs(raw_path) and ".." in Path(raw_path).parts:
        return None, "path_traversal_rejected"
    candidate = os.path.abspath(raw_path)
    if os.path.islink(candidate):
        return None, "symlink_rejected"
    return candidate, None


def _normalize_completed_track(
    entry: dict[str, Any],
    run_dir: str | None,
) -> dict[str, Any]:
    file_path = str(entry.get("file_path") or entry.get("path") or "")
    sha256_val = str(entry.get("sha256") or "").strip().lower()
    size_val = entry.get("size_bytes")
    if file_path and (not sha256_val or size_val is None):
        cand, err = _resolve_track_candidate(file_path, run_dir)
        if err is None and cand and os.path.isfile(cand):
            try:
                computed_sha, computed_size = compute_file_sha256(cand)
                sha256_val = sha256_val or computed_sha
                if size_val is None:
                    size_val = computed_size
            except OSError:
                pass
    summary_raw = str(entry.get("summary") or "")
    summary_clean = _LONG_DASH_RE.sub("-", summary_raw).strip()
    return {
        "index": int(entry.get("index", 0)),
        "angle_name": _LONG_DASH_RE.sub("-", str(entry.get("angle_name") or entry.get("name") or "")).strip(),
        "file_path": file_path,
        "sha256": sha256_val,
        "size_bytes": int(size_val) if size_val is not None else 0,
        "summary": summary_clean,
    }


def _normalize_pending_track(entry: dict[str, Any]) -> dict[str, Any]:
    owned = entry.get("owned_scope")
    if owned is None:
        owned_norm: Any = []
    elif isinstance(owned, list):
        owned_norm = [str(item) for item in owned]
    else:
        owned_norm = str(owned)
    return {
        "index": int(entry.get("index", 0)),
        "angle_name": _LONG_DASH_RE.sub("-", str(entry.get("angle_name") or entry.get("name") or "")).strip(),
        "owned_scope": owned_norm,
    }


def _normalize_completed_group(
    entry: dict[str, Any],
    run_dir: str | None,
) -> dict[str, Any]:
    file_path = str(entry.get("file_path") or entry.get("path") or "")
    sha256_val = str(entry.get("sha256") or "").strip().lower()
    size_val = entry.get("size_bytes")
    if file_path and (not sha256_val or size_val is None):
        cand, err = _resolve_track_candidate(file_path, run_dir)
        if err is None and cand and os.path.isfile(cand):
            try:
                computed_sha, computed_size = compute_file_sha256(cand)
                sha256_val = sha256_val or computed_sha
                if size_val is None:
                    size_val = computed_size
            except OSError:
                pass
    raw_group_idx = entry.get("group_idx")
    if raw_group_idx is None:
        raw_group_idx = entry.get("index", 0)
    return {
        "pass": int(entry.get("pass", entry.get("pass_idx", 0))),
        "group_idx": int(raw_group_idx or 0),
        "file_path": file_path,
        "sha256": sha256_val,
        "size_bytes": int(size_val) if size_val is not None else 0,
    }


def build_resume_checkpoint(
    run_id: str,
    paused_stage: str = "stage_2",
    completed_tracks: Iterable[dict[str, Any]] | None = None,
    pending_tracks: Iterable[dict[str, Any]] | None = None,
    completed_groups: Iterable[dict[str, Any]] | None = None,
    current_round: int = 0,
    best_git_tree: str | None = None,
    quota_reason: str = "",
    resume_at_iso: str = "",
    resume_after_s: int | float = 0,
    quota_wait_attempts: int = 0,
    resume_args: dict[str, Any] | None = None,
    task: str = "",
    auto_resume_enabled: bool = True,
    paused_at_iso: str | None = None,
    run_dir: str | os.PathLike[str] | None = None,
    extra: dict[str, Any] | None = None,
    status: str = "paused_quota",
) -> dict[str, Any]:
    """Construct the canonical checkpoint payload shared across modules."""
    if not is_valid_run_id(run_id):
        raise ValueError(f"Invalid run_id: {run_id!r}")

    status_val = _LONG_DASH_RE.sub("-", str(status or "paused_quota")).strip().lower() or "paused_quota"
    is_paused = status_val == "paused_quota"

    run_dir_str = os.fspath(run_dir) if run_dir is not None else None
    norm_completed = [
        _normalize_completed_track(item, run_dir_str)
        for item in (completed_tracks or [])
        if isinstance(item, dict)
    ]
    norm_pending = [
        _normalize_pending_track(item)
        for item in (pending_tracks or [])
        if isinstance(item, dict)
    ]
    norm_groups = [
        _normalize_completed_group(item, run_dir_str)
        for item in (completed_groups or [])
        if isinstance(item, dict)
    ]

    if is_paused:
        clean_reason = sanitize_quota_reason(quota_reason) or "Quota or rate limit reached"
    else:
        clean_reason = sanitize_quota_reason(quota_reason) if quota_reason else ""

    after_s = max(0, int(round(float(resume_after_s or 0))))
    now_iso = str(paused_at_iso or format_utc_iso(time.time()))
    target_iso = str(resume_at_iso or "")
    if is_paused and not target_iso and after_s > 0:
        base_ts = parse_iso_utc_timestamp(now_iso) or time.time()
        target_iso = format_utc_iso(base_ts + after_s)

    attempts = max(0, int(quota_wait_attempts or 0))
    if is_paused:
        stage_label = _LONG_DASH_RE.sub("-", str(paused_stage or "unknown")).strip() or "unknown"
    else:
        stage_label = _LONG_DASH_RE.sub("-", str(paused_stage or "")).strip()

    norm_args = dict(resume_args) if isinstance(resume_args, dict) else {}
    norm_args["resume_run_id"] = run_id
    if task and not norm_args.get("task"):
        norm_args["task"] = str(task)
    norm_args.setdefault("task", "")

    tree_val = str(best_git_tree).strip() if best_git_tree else None
    quota_pause: dict[str, Any] | None = (
        {
            "paused_stage": stage_label,
            "quota_reason": clean_reason,
            "resume_at_iso": target_iso,
            "resume_after_s": after_s,
            "quota_wait_attempts": attempts,
            "completed_tracks_count": len(norm_completed),
            "pending_tracks_count": len(norm_pending),
            "auto_resume_enabled": bool(auto_resume_enabled),
            "paused_at_iso": now_iso,
        }
        if is_paused
        else None
    )

    payload: dict[str, Any] = {
        "schema_version": 1,
        "status": status_val,
        "run_id": run_id,
        "paused_stage": stage_label,
        "completed_tracks": norm_completed,
        "pending_tracks": norm_pending,
        "completed_groups": norm_groups,
        "current_round": max(0, int(current_round or 0)),
        "best_git_tree": tree_val,
        "quota_reason": clean_reason,
        "resume_at_iso": target_iso,
        "resume_after_s": after_s,
        "quota_wait_attempts": attempts,
        "resume_args": norm_args,
        "quota_pause": quota_pause,
        "updated_at_iso": now_iso,
    }
    if isinstance(extra, dict):
        for key, value in extra.items():
            if key not in payload:
                payload[key] = value
    return payload


def save_resume_checkpoint(
    run_id: str,
    checkpoint: dict[str, Any],
    runs_dir: str | os.PathLike[str] | None = None,
) -> str:
    """Atomically write checkpoint JSON to <runs_dir>/<run_id>/resume_checkpoint.json."""
    if not isinstance(checkpoint, dict):
        raise ValueError("checkpoint must be a dict")
    path = get_resume_checkpoint_path(run_id, runs_dir)
    run_dir = os.path.dirname(path)
    os.makedirs(run_dir, exist_ok=True)
    if os.path.islink(run_dir) or os.path.islink(path):
        raise ValueError(f"Symlink rejected while saving checkpoint for {run_id!r}")
    return atomic_write_json(path, checkpoint)


def load_resume_checkpoint(
    run_id: str,
    runs_dir: str | os.PathLike[str] | None = None,
    *,
    strict: bool = False,
) -> dict[str, Any] | None:
    """Load and validate <runs_dir>/<run_id>/resume_checkpoint.json (None if absent or corrupt unless strict)."""
    path = get_resume_checkpoint_path(run_id, runs_dir)
    if not os.path.exists(path):
        return None
    run_dir = os.path.dirname(path)
    if os.path.islink(run_dir) or os.path.islink(path) or not os.path.isfile(path):
        raise ValueError(f"Unsafe checkpoint path for {run_id!r}")
    if not _is_within_real_dir(os.path.realpath(run_dir), os.path.realpath(path), allow_equal=False):
        raise ValueError(f"Checkpoint path escapes run directory for {run_id!r}")
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        if strict:
            raise ValueError(f"Corrupt resume checkpoint for {run_id!r}: {exc}") from exc
        return None
    if not isinstance(data, dict):
        if strict:
            raise ValueError(f"Resume checkpoint for {run_id!r} must be a JSON object")
        return None
    return data


def _verify_single_track(
    entry: Any,
    run_dir_str: str | None,
) -> tuple[bool, dict[str, Any]]:
    if not isinstance(entry, dict):
        return False, {"entry": entry, "reason": "invalid_entry"}

    raw_path = entry.get("file_path") or entry.get("path") or ""
    candidate, path_err = _resolve_track_candidate(raw_path, run_dir_str)
    if path_err is not None or candidate is None:
        return False, {**entry, "reason": path_err or "invalid_path"}
    if not os.path.isfile(candidate):
        return False, {**entry, "reason": "missing_file", "resolved_path": candidate}

    try:
        actual_sha, actual_size = compute_file_sha256(candidate)
    except OSError as exc:
        return False, {**entry, "reason": f"read_error:{exc.__class__.__name__}", "resolved_path": candidate}

    if actual_size <= 0:
        return False, {**entry, "reason": "empty_file", "resolved_path": candidate, "actual_size_bytes": 0}

    expected_size = entry.get("size_bytes")
    if expected_size is not None:
        try:
            expected_size_int = int(expected_size)
        except (TypeError, ValueError):
            expected_size_int = -1
        if expected_size_int > 0 and actual_size != expected_size_int:
            return False, {
                **entry,
                "reason": "size_mismatch",
                "resolved_path": candidate,
                "actual_size_bytes": actual_size,
                "actual_sha256": actual_sha,
            }

    expected_sha = str(entry.get("sha256") or "").strip().lower()
    if expected_sha and actual_sha.lower() != expected_sha:
        return False, {
            **entry,
            "reason": "sha256_mismatch",
            "resolved_path": candidate,
            "actual_sha256": actual_sha,
            "actual_size_bytes": actual_size,
        }

    return True, {
        **entry,
        "resolved_path": candidate,
        "sha256": actual_sha,
        "size_bytes": actual_size,
        "verified": True,
    }


def verify_completed_tracks(
    completed_tracks: Iterable[dict[str, Any]] | None,
    run_dir: str | os.PathLike[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Verify completed track files on disk by containment, non-emptiness, size, and SHA-256.

    Returns (verified, missing_or_corrupt).
    """
    verified: list[dict[str, Any]] = []
    missing_or_corrupt: list[dict[str, Any]] = []
    run_dir_str = os.fspath(run_dir) if run_dir is not None else None

    for entry in completed_tracks or []:
        ok, record = _verify_single_track(entry, run_dir_str)
        if ok:
            verified.append(record)
        else:
            missing_or_corrupt.append(record)

    return verified, missing_or_corrupt


def build_paused_quota_handoff(
    run_id: str,
    checkpoint: dict[str, Any],
    workflow_script_path: str = "skills/foxswarm/scripts/foxswarm_workflow.py",
) -> dict[str, Any]:
    """Build the structured paused_quota handoff JSON with native schedule_tool_call."""
    if not is_valid_run_id(run_id):
        raise ValueError(f"Invalid run_id: {run_id!r}")
    ckpt = checkpoint if isinstance(checkpoint, dict) else {}

    paused_stage = _LONG_DASH_RE.sub("-", str(ckpt.get("paused_stage") or "unknown")).strip() or "unknown"
    quota_reason = sanitize_quota_reason(ckpt.get("quota_reason") or "") or "Quota or rate limit reached"
    resume_at_iso = str(ckpt.get("resume_at_iso") or "")
    resume_after_s = max(0, int(round(float(ckpt.get("resume_after_s") or 0))))

    if resume_after_s > 0:
        duration_s = resume_after_s
    else:
        target_ts = parse_iso_utc_timestamp(resume_at_iso)
        if target_ts is not None:
            duration_s = max(MIN_WAIT_SECONDS, int(math.ceil(target_ts - time.time())))
        else:
            duration_s = DEFAULT_WAIT_SECONDS

    resume_args = dict(ckpt.get("resume_args") or {}) if isinstance(ckpt.get("resume_args"), dict) else {}
    resume_args["resume_run_id"] = run_id
    resume_args.setdefault("task", "")

    wf_posix = str(workflow_script_path or "skills/foxswarm/scripts/foxswarm_workflow.py").replace("\\", "/")
    wf_dir = posixpath.dirname(wf_posix)
    resume_script = f"{wf_dir}/foxswarm_resume.py" if wf_dir else "foxswarm_resume.py"
    resume_cli_command = f"python {resume_script} --wait --run-id {run_id}"

    args_json = json.dumps(resume_args, ensure_ascii=False, separators=(",", ":"))
    schedule_prompt = (
        f"FoxSwarm quota reset window reached for run {run_id} (paused at {paused_stage}). "
        f"Resume immediately by calling run_workflow with ScriptPath='{wf_posix}' and Args={args_json}. "
        f"Completed tracks verified on disk will be skipped automatically."
    )

    completed_tracks = list(ckpt.get("completed_tracks") or [])
    pending_tracks = list(ckpt.get("pending_tracks") or [])
    completed_groups = list(ckpt.get("completed_groups") or [])
    quota_wait_attempts = max(0, int(ckpt.get("quota_wait_attempts") or 0))
    current_round = max(0, int(ckpt.get("current_round") or 0))
    best_git_tree = ckpt.get("best_git_tree") or None

    return {
        "status": "paused_quota",
        "approved": False,
        "run_id": run_id,
        "resume_run_id": run_id,
        "paused_stage": paused_stage,
        "quota_reason": quota_reason,
        "resume_after_s": resume_after_s,
        "resume_at_iso": resume_at_iso,
        "quota_wait_attempts": quota_wait_attempts,
        "completed_tracks": completed_tracks,
        "pending_tracks": pending_tracks,
        "completed_groups": completed_groups,
        "current_round": current_round,
        "best_git_tree": best_git_tree,
        "resume_args": resume_args,
        "schedule_tool_call": {
            "DurationSeconds": int(duration_s),
            "Prompt": schedule_prompt,
        },
        "resume_cli_command": resume_cli_command,
    }


def _detect_tick_arity(on_tick: Callable[..., Any] | None) -> int:
    if on_tick is None:
        return -1
    try:
        sig = inspect.signature(on_tick)
    except (TypeError, ValueError):
        return 2
    pos_count = 0
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_POSITIONAL:
            return 2
        if param.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        ):
            pos_count += 1
    return min(2, pos_count)


def _invoke_tick_sync(
    on_tick: Callable[..., Any] | None,
    arity: int,
    waited_s: float,
    remaining_s: float,
    total_s: float,
) -> None:
    if on_tick is None:
        return
    if arity >= 2:
        on_tick(waited_s, remaining_s)
    elif arity == 1:
        on_tick({"waited_s": waited_s, "remaining_s": remaining_s, "total_s": total_s})
    else:
        on_tick()


async def _invoke_tick_async(
    on_tick: Callable[..., Any] | None,
    arity: int,
    waited_s: float,
    remaining_s: float,
    total_s: float,
) -> None:
    if on_tick is None:
        return
    if arity >= 2:
        res = on_tick(waited_s, remaining_s)
    elif arity == 1:
        res = on_tick({"waited_s": waited_s, "remaining_s": remaining_s, "total_s": total_s})
    else:
        res = on_tick()
    if inspect.isawaitable(res):
        await res


async def _check_cancel_async(cancel_check: Callable[[], Any] | None) -> bool:
    if cancel_check is None:
        return False
    res = cancel_check()
    if inspect.isawaitable(res):
        res = await res
    return bool(res)


async def wait_for_quota_reset_async(
    wait_s: float,
    *,
    poll_s: float = DEFAULT_POLL_SECONDS,
    cancel_check: Callable[[], Any] | None = None,
    on_tick: Callable[..., Any] | None = None,
    sleep_fn: Callable[[float], Any] | None = None,
) -> dict[str, Any]:
    """Cooperatively sleep in cancellable slices consuming zero LLM tokens (async)."""
    total_wait = max(0.0, float(wait_s))
    slice_s = max(0.001, float(poll_s))
    tick_arity = _detect_tick_arity(on_tick)
    use_virtual_clock = sleep_fn is not None
    sleeper = sleep_fn if sleep_fn is not None else asyncio.sleep

    if await _check_cancel_async(cancel_check):
        return {
            "resumed": False,
            "cancelled": True,
            "waited_s": 0.0,
            "remaining_s": round(total_wait, 3),
        }

    if total_wait <= 0.0:
        return {
            "resumed": True,
            "cancelled": False,
            "waited_s": 0.0,
            "remaining_s": 0.0,
        }

    start_mono = time.monotonic()
    waited_s = 0.0

    while waited_s < total_wait - 1e-9:
        remaining = max(0.0, total_wait - waited_s)
        step = min(slice_s, remaining)
        sleep_res = sleeper(step)
        if inspect.isawaitable(sleep_res):
            await sleep_res

        if use_virtual_clock:
            waited_s = min(total_wait, waited_s + step)
        else:
            waited_s = min(total_wait, time.monotonic() - start_mono)

        remaining_after = max(0.0, total_wait - waited_s)
        await _invoke_tick_async(
            on_tick,
            tick_arity,
            round(waited_s, 3),
            round(remaining_after, 3),
            round(total_wait, 3),
        )

        if await _check_cancel_async(cancel_check):
            return {
                "resumed": False,
                "cancelled": True,
                "waited_s": round(waited_s, 3),
                "remaining_s": round(remaining_after, 3),
            }

    return {
        "resumed": True,
        "cancelled": False,
        "waited_s": round(waited_s, 3),
        "remaining_s": 0.0,
    }


def wait_for_quota_reset_sync(
    wait_s: float,
    *,
    poll_s: float = DEFAULT_POLL_SECONDS,
    cancel_check: Callable[[], Any] | None = None,
    on_tick: Callable[..., Any] | None = None,
    sleep_fn: Callable[[float], Any] | None = None,
) -> dict[str, Any]:
    """Cooperatively sleep in cancellable slices consuming zero LLM tokens (sync)."""
    total_wait = max(0.0, float(wait_s))
    slice_s = max(0.001, float(poll_s))
    tick_arity = _detect_tick_arity(on_tick)
    use_virtual_clock = sleep_fn is not None
    sleeper = sleep_fn if sleep_fn is not None else time.sleep

    if cancel_check is not None and bool(cancel_check()):
        return {
            "resumed": False,
            "cancelled": True,
            "waited_s": 0.0,
            "remaining_s": round(total_wait, 3),
        }

    if total_wait <= 0.0:
        return {
            "resumed": True,
            "cancelled": False,
            "waited_s": 0.0,
            "remaining_s": 0.0,
        }

    start_mono = time.monotonic()
    waited_s = 0.0

    while waited_s < total_wait - 1e-9:
        remaining = max(0.0, total_wait - waited_s)
        step = min(slice_s, remaining)
        sleeper(step)

        if use_virtual_clock:
            waited_s = min(total_wait, waited_s + step)
        else:
            waited_s = min(total_wait, time.monotonic() - start_mono)

        remaining_after = max(0.0, total_wait - waited_s)
        _invoke_tick_sync(
            on_tick,
            tick_arity,
            round(waited_s, 3),
            round(remaining_after, 3),
            round(total_wait, 3),
        )

        if cancel_check is not None and bool(cancel_check()):
            return {
                "resumed": False,
                "cancelled": True,
                "waited_s": round(waited_s, 3),
                "remaining_s": round(remaining_after, 3),
            }

    return {
        "resumed": True,
        "cancelled": False,
        "waited_s": round(waited_s, 3),
        "remaining_s": 0.0,
    }
