"""Zero-latency workspace shareability pre-check and direct disjoint write policy.

Pure stdlib, zero side effects, and zero subprocess spawns. Designed to be loaded
as a standalone sibling module alongside ``foxswarm_core.py`` and
``foxswarm_workflow.py`` regardless of the active working directory.
"""

from __future__ import annotations

import os
import re
from typing import Any

__all__ = [
    "can_use_workspace_share",
    "resolve_direct_disjoint_write",
]

_MAX_META_BYTES = 4096
_MAX_PACKED_REFS_BYTES = 16 * 1024 * 1024
_MAX_PARENT_HOPS = 64
_HEX_SHA_RE = re.compile(r"^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$")
_HEX_SHA_BYTES_RE = re.compile(rb"^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$")
_GIT_DIR_LOCKS = ("index.lock", "HEAD.lock")
_COMMON_DIR_LOCKS = ("packed-refs.lock", "shallow.lock")


def _coerce_path_str(value: object) -> str | None:
    """Convert a string or PathLike to a non-empty path string free of NUL bytes."""
    if value is None or isinstance(value, (bool, bytes, bytearray)):
        return None
    if isinstance(value, str):
        raw = value
    elif isinstance(value, os.PathLike):
        try:
            fspath = os.fspath(value)
        except (TypeError, ValueError):
            return None
        if not isinstance(fspath, str):
            return None
        raw = fspath
    else:
        return None
    if not raw or not raw.strip() or "\x00" in raw:
        return None
    return raw


def _is_within_dir(parent_real: str, child_real: str) -> bool:
    """Return True when child_real is equal to or nested inside parent_real."""
    norm_parent = os.path.normcase(os.path.realpath(parent_real))
    norm_child = os.path.normcase(os.path.realpath(child_real))
    try:
        return os.path.commonpath([norm_parent, norm_child]) == norm_parent
    except ValueError:
        return False


def _find_git_root(start_real: str, max_depth: int = _MAX_PARENT_HOPS) -> str | None:
    """Walk upward from start_real looking for a .git directory or gitfile."""
    current = start_real
    for _ in range(max_depth):
        if os.path.exists(os.path.join(current, ".git")):
            return current
        parent = os.path.dirname(current)
        if not parent or parent == current:
            break
        current = parent
    return None


def _read_bounded_line(file_path: str, max_bytes: int = _MAX_META_BYTES) -> str | None:
    """Read the first non-empty UTF-8 line from a small Git metadata file."""
    with open(file_path, "rb") as fh:
        raw = fh.read(max_bytes)
    if not raw or b"\x00" in raw:
        return None
    text = raw.decode("utf-8", errors="replace")
    for line in text.splitlines():
        stripped = line.strip()
        if stripped:
            return stripped
    return None


def _resolve_git_dirs(repo_root_real: str) -> tuple[str | None, str | None, str]:
    """Resolve (git_dir, common_dir, reason) from repo_root_real/.git without subprocesses."""
    dot_git = os.path.join(repo_root_real, ".git")
    if os.path.isdir(dot_git):
        git_dir = os.path.realpath(dot_git)
    elif os.path.isfile(dot_git):
        line = _read_bounded_line(dot_git)
        if not line or line[:7].lower() != "gitdir:":
            return None, None, "git_gitfile_invalid"
        target = line[7:].strip()
        if not target or "\x00" in target:
            return None, None, "git_gitfile_invalid"
        candidate = target if os.path.isabs(target) else os.path.join(repo_root_real, target)
        git_dir = os.path.realpath(os.path.abspath(candidate))
        if not os.path.isdir(git_dir):
            return None, None, "git_gitdir_missing"
    else:
        return None, None, "git_metadata_missing"

    common_dir = git_dir
    commondir_file = os.path.join(git_dir, "commondir")
    if os.path.isfile(commondir_file):
        cd_line = _read_bounded_line(commondir_file)
        if not cd_line or "\x00" in cd_line:
            return None, None, "git_commondir_invalid"
        cd_candidate = cd_line if os.path.isabs(cd_line) else os.path.join(git_dir, cd_line)
        common_dir = os.path.realpath(os.path.abspath(cd_candidate))
        if not os.path.isdir(common_dir):
            return None, None, "git_commondir_missing"
    return git_dir, common_dir, "ok"


def _loose_ref_valid(base_dir: str, ref_parts: list[str]) -> bool:
    """Return True when a loose ref file exists inside base_dir with a valid ref payload."""
    candidate = os.path.join(base_dir, *ref_parts)
    if not os.path.isfile(candidate):
        return False
    if not _is_within_dir(base_dir, candidate):
        return False
    line = _read_bounded_line(candidate, max_bytes=256)
    if not line:
        return False
    return bool(_HEX_SHA_RE.fullmatch(line) or line.lower().startswith("ref:"))


def _packed_ref_exists(common_dir: str, ref_name: str) -> bool:
    """Return True when ref_name is present in common_dir/packed-refs."""
    packed_path = os.path.join(common_dir, "packed-refs")
    if not os.path.isfile(packed_path):
        return False
    if os.path.getsize(packed_path) > _MAX_PACKED_REFS_BYTES:
        return True
    ref_bytes = ref_name.encode("utf-8", errors="surrogateescape")
    with open(packed_path, "rb") as fh:
        for raw_line in fh:
            stripped = raw_line.strip()
            if not stripped or stripped.startswith((b"#", b"^")):
                continue
            parts = stripped.split(None, 1)
            if len(parts) == 2 and parts[1] == ref_bytes and _HEX_SHA_BYTES_RE.fullmatch(parts[0]):
                return True
    return False


def _validate_head_commit(git_dir: str, common_dir: str) -> tuple[bool, str]:
    """Verify HEAD points to a real commit (not missing, malformed, or unborn)."""
    head_path = os.path.join(git_dir, "HEAD")
    if not os.path.isfile(head_path):
        return False, "git_head_missing"
    head_line = _read_bounded_line(head_path)
    if not head_line:
        return False, "git_head_invalid"
    if _HEX_SHA_RE.fullmatch(head_line):
        return True, "ok"
    if head_line[:4].lower() != "ref:":
        return False, "git_head_invalid"

    ref_name = head_line[4:].strip()
    if not ref_name or "\\" in ref_name or "\x00" in ref_name or ref_name.startswith("/"):
        return False, "git_head_invalid"
    ref_parts = ref_name.split("/")
    if len(ref_parts) < 2 or ref_parts[0] != "refs" or any(not p or p in (".", "..") for p in ref_parts):
        return False, "git_head_invalid"

    if _loose_ref_valid(common_dir, ref_parts):
        return True, "ok"
    if git_dir != common_dir and _loose_ref_valid(git_dir, ref_parts):
        return True, "ok"
    reftable_list = os.path.join(common_dir, "reftable", "tables.list")
    if os.path.isfile(reftable_list) and os.path.getsize(reftable_list) > 0:
        return True, "ok"
    if _packed_ref_exists(common_dir, ref_name):
        return True, "ok"
    return False, "git_unborn_head"


def _find_active_git_lock(git_dir: str, common_dir: str) -> str | None:
    """Return the first active Git lock filename blocking shared worktree creation."""
    for lock_name in _GIT_DIR_LOCKS:
        if os.path.exists(os.path.join(git_dir, lock_name)):
            return lock_name
    for lock_name in _COMMON_DIR_LOCKS:
        if os.path.exists(os.path.join(common_dir, lock_name)):
            return lock_name
    return None


def _sanitize_reason_fragment(raw: object, max_chars: int = 120) -> str:
    """Normalize a diagnostic reason fragment with zero long dashes or multiline noise."""
    text = str(raw or "").replace("\u2014", "-").replace("\u2013", "-")
    text = " ".join(text.split()).strip()
    if len(text) > max_chars:
        text = text[: max_chars - 3].rstrip() + "..."
    return text


def can_use_workspace_share(
    work_dir: str | os.PathLike[str] | None,
    git_enabled: bool = False,
    git_root: str | os.PathLike[str] | None = None,
) -> tuple[bool, str]:
    """Run a 0ms filesystem pre-check for ``workspace='share'`` support.

    Verifies directory existence, active Git flag, repository boundary, ``.git``
    and ``commondir`` metadata, non-unborn ``HEAD``, absence of blocking Git lock
    files, and writability of the shared Git storage directory without spawning
    any subprocesses or writing to disk.
    """
    raw_work = _coerce_path_str(work_dir)
    if raw_work is None:
        return False, "invalid_work_dir"

    try:
        real_work = os.path.realpath(os.path.abspath(raw_work))
        if not os.path.exists(real_work):
            return False, "work_dir_not_found"
        if not os.path.isdir(real_work):
            return False, "work_dir_not_directory"
        if not bool(git_enabled):
            return False, "git_disabled_or_not_repo"

        if git_root is not None:
            raw_root = _coerce_path_str(git_root)
            if raw_root is None:
                return False, "invalid_git_root"
            real_root = os.path.realpath(os.path.abspath(raw_root))
            if not os.path.isdir(real_root):
                return False, "git_root_not_found"
            if not _is_within_dir(real_root, real_work):
                return False, "work_dir_outside_git_root"
        else:
            real_root = _find_git_root(real_work)
            if real_root is None:
                return False, "git_metadata_missing"

        git_dir, common_dir, dir_reason = _resolve_git_dirs(real_root)
        if not git_dir or not common_dir:
            return False, dir_reason
        if _is_within_dir(git_dir, real_work):
            return False, "work_dir_inside_git_dir"
        if not os.path.isdir(os.path.join(common_dir, "objects")):
            return False, "git_objects_missing"

        head_ok, head_reason = _validate_head_commit(git_dir, common_dir)
        if not head_ok:
            return False, head_reason

        active_lock = _find_active_git_lock(git_dir, common_dir)
        if active_lock is not None:
            return False, f"git_lock_active:{active_lock}"

        if not os.access(common_dir, os.W_OK):
            return False, "git_dir_not_writable"
        worktrees_dir = os.path.join(common_dir, "worktrees")
        if os.path.exists(worktrees_dir):
            if not os.path.isdir(worktrees_dir):
                return False, "git_worktrees_invalid"
            if not os.access(worktrees_dir, os.W_OK):
                return False, "git_worktrees_not_writable"
        return True, "ok"
    except OSError as exc:
        return False, f"git_probe_io_error:{type(exc).__name__}"


def resolve_direct_disjoint_write(
    apply_to_workspace: bool,
    is_parallel_builders: bool,
    disjoint_check: dict[str, Any] | None,
    git_enabled: bool,
    nongit_backup_ready: bool,
) -> tuple[bool, str]:
    """Decide whether parallel builders can safely write disjoint scopes directly.

    Returns ``(True, reason)`` only when workspace edits are allowed, parallel
    builder mode is active, track scopes are strictly disjoint, and at least one
    rollback mechanism (Git safety or non-Git atomic scope backup) is active.
    """
    if not bool(apply_to_workspace):
        return False, "apply_to_workspace_disabled"
    if not bool(is_parallel_builders):
        return False, "not_parallel_builders"
    if not isinstance(disjoint_check, dict):
        return False, "disjoint_check_invalid"

    if disjoint_check.get("disjoint") is not True:
        detail = _sanitize_reason_fragment(disjoint_check.get("reason"))
        if detail:
            return False, f"scopes_not_disjoint:{detail}"
        return False, "scopes_not_disjoint"

    if "resolved_paths" in disjoint_check and disjoint_check["resolved_paths"] is not None:
        raw_paths = disjoint_check["resolved_paths"]
        if not isinstance(raw_paths, (list, tuple, set)):
            return False, "empty_resolved_scopes"
        if not any(_coerce_path_str(p) is not None for p in raw_paths):
            return False, "empty_resolved_scopes"

    git_safe = bool(git_enabled)
    backup_safe = bool(nongit_backup_ready)
    if git_safe and backup_safe:
        return True, "auto_direct_disjoint_git_and_backup_safe"
    if git_safe:
        return True, "auto_direct_disjoint_git_safe"
    if backup_safe:
        return True, "auto_direct_disjoint_nongit_backup_safe"
    return False, "no_rollback_safety"
