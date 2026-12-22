"""
Extended deterministic 0-token local preflight probes for FoxSwarm.

Pure Python standard library with bounded CREATE_NO_WINDOW subprocess execution.
Self-contained sibling module (zero circular import on foxswarm_core.py) so it can
be loaded cleanly via sys.path or importlib relative to Path(__file__).resolve().parent.

Exports:
- probe_config_syntax_files(config_files, work_dir, probe_cache=None, failed_fps=None, cache_stats=None) -> list[str]
- probe_js_syntax_files(js_files, work_dir, node_exe, probe_cache=None, failed_fps=None, cache_stats=None) -> list[str]
- probe_typescript_tsc(ts_files, work_dir, probe_cache=None, failed_fps=None, cache_stats=None, timeout=20) -> dict
- scan_personal_path_leaks(content, raw_path) -> list[str]
- classify_mechanical_preflight_blockers(preflight_result) -> dict
"""

import contextlib
import getpass
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time

__all__ = [
    "classify_mechanical_preflight_blockers",
    "probe_config_syntax_files",
    "probe_js_syntax_files",
    "probe_typescript_tsc",
    "scan_personal_path_leaks",
]

NO_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_CONFIG_SYNTAX_EXTS = frozenset({".toml", ".yml", ".yaml"})
_JS_SYNTAX_EXTS = frozenset({".js", ".mjs", ".cjs"})
_TS_PROBE_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts"})
_MAX_CONFIG_FILES_DEFAULT = 20
_MAX_CONFIG_FILE_BYTES = 512 * 1024
_MAX_JS_FILES_DEFAULT = 20
_MAX_JS_FILE_BYTES = 10 * 1024 * 1024
_MAX_TS_CONFIGS = 3
_MAX_TSC_TIMEOUT_S = 20.0
_MAX_TSC_ERRORS = 12
_MAX_PII_HITS_PER_FILE = 8

_PII_SKIP_BASENAMES = frozenset({
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "uv.lock",
    "poetry.lock",
    "cargo.lock",
})
_PII_SKIP_SUFFIXES = (".min.js", ".min.css", ".map")

_MISSING_DEPS_TS_CODES = frozenset({"TS2307", "TS2688", "TS2792", "TS7016"})

_PLACEHOLDER_USERNAMES = frozenset({
    # Generic documentation / test / placeholder identities
    "user", "username", "user_name", "user-name", "yourname", "your_name", "your-name",
    "myuser", "my_user", "my-user", "name", "me", "you", "owner", "person", "someone",
    "example", "sample", "demo", "test", "tester", "testuser", "test_user", "test-user",
    "placeholder", "redacted", "anon", "anonymous", "guest", "nobody", "operator",
    "alice", "bob", "charlie", "dave", "eve", "mallory", "john", "jane", "johndoe",
    "janedoe", "john_doe", "jane_doe", "john-doe", "jane-doe", "foo", "bar", "baz",
    "xxx", "yyy", "zzz", "abc", "student", "author", "maintainer", "contributor",
    # CI, container, and cloud service accounts
    "dev", "developer", "admin", "administrator", "root", "runner", "runneradmin",
    "ubuntu", "debian", "alpine", "centos", "fedora", "arch", "ec2-user", "ssm-user",
    "azureuser", "cloud-user", "opc", "bitnami", "circleci", "travis", "jenkins",
    "gitlab-runner", "buildkite", "codespace", "vscode", "gitpod", "node", "python",
    "app", "appuser", "service", "svc", "worker", "nonroot", "www-data", "nginx",
    "postgres", "mysql", "redis", "docker", "podman", "container", "nixbld",
    # OS built-in shared/default user directories
    "public", "default", "defaultuser0", "shared", "all",
})

_WEB_HOME_ROUTE_SEGMENTS = frozenset({
    "dashboard", "settings", "profile", "login", "logout", "signin", "signup",
    "register", "about", "contact", "pricing", "features", "docs", "blog", "news",
    "feed", "explore", "search", "overview", "index", "main", "page", "pages",
    "apps", "api", "assets", "static", "images", "img", "icons", "styles", "css",
    "js", "components", "layout", "views", "routes", "new", "edit", "view", "list",
    "detail", "details", "create", "update", "delete", "help", "support", "faq",
    "terms", "privacy", "legal", "status", "health", "metrics", "analytics",
    "billing", "account", "notifications", "messages", "inbox", "calendar", "tasks",
    "projects", "teams", "workspace", "workspaces", "welcome", "onboarding", "hero",
    "banner", "header", "footer", "nav", "menu", "modal", "card", "grid", "en",
    "fr", "de", "es", "it", "pt", "ja", "ko", "zh", "v1", "v2", "v3",
})

_URL_SPAN_RE = re.compile(r"(?:https?|wss?)://[^\s\"'<>`)\]]+", re.IGNORECASE)

_WIN_PERSONAL_PATH_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])"
    r"(?P<prefix>(?:file:///)?[A-Za-z]:(?:\\{1,2}|/)(?:Users|Documents and Settings)(?:\\{1,2}|/))"
    r"(?P<user>[A-Za-z0-9][A-Za-z0-9._-]{1,31})"
    r"(?P<after>$|[^A-Za-z0-9._-])"
)
_WSL_PERSONAL_PATH_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_.-])"
    r"(?P<prefix>/mnt/[a-z]/Users/)"
    r"(?P<user>[A-Za-z0-9][A-Za-z0-9._-]{1,31})"
    r"(?P<after>$|[^A-Za-z0-9._-])"
)
_MACOS_PERSONAL_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_.:-])"
    r"(?P<prefix>(?:file://)?/Users/)"
    r"(?P<user>[A-Za-z0-9][A-Za-z0-9._-]{1,31})"
    r"(?P<after>$|[^A-Za-z0-9._-])"
)
_LINUX_PERSONAL_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_.:-])"
    r"(?P<prefix>(?:file://)?/home/)"
    r"(?P<user>[A-Za-z0-9][A-Za-z0-9._-]{1,31})"
    r"(?P<after>/|$|[^A-Za-z0-9._-])"
)

_VALID_PATH_AFTER_CHARS = frozenset({"", "\\", "/", '"', "'", "`", " ", "\t", "\r", "\n", ",", ";", ")", "]", "}", ">", ":"})
_WEB_ROUTE_CTX_RE = re.compile(
    r"(?:\b(?:href|src|to|action|pathname|redirect|navigate|route)\s*[:=(]\s*[\"']?"
    r"|<\s*Route\b[^>]*\bpath\s*=\s*[\"']?"
    r"|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+)$",
    re.IGNORECASE,
)
_LINUX_FS_CUE_RE = re.compile(
    r"\b(?:home|home_dir|homedir|user_dir|userdir|base_dir|root_dir|workdir|work_dir|cwd|path|chdir|expanduser|volume|mount)\b",
    re.IGNORECASE,
)

_NODE_ERR_LINE_RE = re.compile(r"^\s*(SyntaxError|ReferenceError|TypeError|Error)\s*:\s*(.+)$")
_NODE_LOC_LINE_RE = re.compile(r":(\d+)\s*$")
_ESM_SYNTAX_HINT_MAX_CHARS = 65536
_ESM_SYNTAX_HINT_RE = re.compile(
    r"(?m)^[ \t]*(?:export[ \t]+(?:default|const|let|var|function|async[ \t]+function|class|\{|\*)"
    r"|import[ \t]+(?:[\w*{}, \t\r\n]{1,512}[ \t]+from[ \t]+[\"']|[\"']))"
)
_ESM_MODE_ERR_RE = re.compile(
    r"(?:cannot use import statement outside a module"
    r"|unexpected token ['\"]?export['\"]?"
    r"|cannot use ['\"]?import\.meta['\"]? outside a module"
    r"|await is only valid in async functions)",
    re.IGNORECASE,
)
_CJS_MODE_ERR_RE = re.compile(
    r"(?:'return' outside of function"
    r"|illegal return statement"
    r"|strict mode"
    r"|duplicate parameter name"
    r"|unexpected eval or arguments)",
    re.IGNORECASE,
)
_JSX_ERR_RE = re.compile(r"unexpected token ['\"]?<['\"]?", re.IGNORECASE)
_JSX_BODY_TAG_RE = re.compile(
    r"(?:return\s*\(?\s*<[A-Za-z][A-Za-z0-9_.:-]*(?:\s|>|/)"
    r"|=>\s*\(?\s*<[A-Za-z][A-Za-z0-9_.:-]*(?:\s|>|/)"
    r"|<>[\s\S]{0,400}</>"
    r"|from\s+[\"']react(?:/jsx-runtime)?[\"']"
    r"|require\(\s*[\"']react[\"']\s*\))"
)
_JSX_CLOSE_TAG_RE = re.compile(r"(?:/>|</[A-Za-z][A-Za-z0-9_.:-]*>|<\s*/>)")
_FLOW_PRAGMA_RE = re.compile(r"@flow\b")

_TSC_FILE_ERR_RE = re.compile(
    r"^(?P<file>.+?)(?:\((?P<line>\d+),(?P<col>\d+)\)|:(?P<line2>\d+):(?P<col2>\d+))"
    r"\s*(?::|-)\s*error\s+(?P<code>TS\d+)\s*:\s*(?P<msg>.+)$"
)
_TSC_GLOBAL_ERR_RE = re.compile(r"^error\s+(?P<code>TS\d+)\s*:\s*(?P<msg>.+)$")


# ---------------------------------------------------------------------------
# SELF-CONTAINED LOW-LEVEL HELPERS
# ---------------------------------------------------------------------------
def _strip_long_dashes(text):
    """Replace forbidden em-dashes and en-dashes with standard short hyphens."""
    if text is None:
        return ""
    return str(text).replace("\u2014", "-").replace("\u2013", "-")


def _file_fingerprint(abs_path):
    """Return portable (normcase_realpath, mtime_ns, size) cache key or None."""
    if not abs_path:
        return None
    try:
        real_p = os.path.realpath(abs_path)
        st = os.stat(real_p)
        return (os.path.normcase(real_p), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None


def _probe_cache_bucket(probe_cache, ns):
    """Return or initialize a named cache bucket dict inside probe_cache."""
    if not isinstance(probe_cache, dict):
        return None
    bucket = probe_cache.get(ns)
    if not isinstance(bucket, dict):
        bucket = {}
        probe_cache[ns] = bucket
    return bucket


def _mark_probe_fail(bucket, fp, failed_set):
    """Evict fp from bucket and record it in failed_set so failures are never cached."""
    if fp is None:
        return
    if isinstance(bucket, dict):
        bucket.pop(fp, None)
    if isinstance(failed_set, set):
        failed_set.add(fp)


def _bump_cache_stat(cache_stats, key):
    if isinstance(cache_stats, dict):
        cache_stats[key] = int(cache_stats.get(key, 0)) + 1


_CMD_METACHARS = frozenset("&|<>^%!\r\n")


def _has_cmd_metachars(text):
    return any(ch in _CMD_METACHARS for ch in str(text or ""))


def _is_windows_batch_cmd(cmd):
    return bool(cmd) and str(cmd[0]).lower().endswith((".cmd", ".bat"))


def _path_within(base, target):
    try:
        real_b = os.path.normcase(os.path.realpath(base))
        real_t = os.path.normcase(os.path.realpath(target))
        return os.path.commonpath([real_b, real_t]) == real_b
    except (OSError, ValueError):
        return False


def _resolve_workspace_file(raw_path, work_dir):
    """Resolve raw_path against work_dir safely without assuming CWD."""
    if raw_path is None:
        return ""
    s = os.fspath(raw_path).strip() if isinstance(raw_path, (str, os.PathLike)) else str(raw_path).strip()
    if not s:
        return ""
    if os.sep == "/" and "\\" in s and not os.path.exists(s):
        s = s.replace("\\", "/")
    if os.path.isabs(s):
        return os.path.abspath(s)
    if work_dir:
        return os.path.abspath(os.path.join(os.fspath(work_dir), s))
    return os.path.abspath(s)


def _normalize_file_entries(raw_entries, work_dir, allowed_exts):
    """Accept (raw_p, abs_p, fp), (raw_p, abs_p), dict, or str/Path entries; dedupe by realpath."""
    normalized = []
    seen_real = set()
    real_work = (
        os.path.realpath(os.fspath(work_dir))
        if (work_dir and os.path.isdir(work_dir))
        else ""
    )
    for entry in raw_entries or ():
        raw_p, abs_p, fp = "", "", None
        if isinstance(entry, (tuple, list)):
            if len(entry) >= 3:
                raw_p, abs_p, fp = str(entry[0] or ""), str(entry[1] or ""), entry[2]
            elif len(entry) == 2:
                raw_p, abs_p = str(entry[0] or ""), str(entry[1] or "")
            elif len(entry) == 1:
                raw_p = str(entry[0] or "")
        elif isinstance(entry, dict):
            raw_p = str(entry.get("raw") or entry.get("path") or entry.get("raw_path") or "")
            abs_p = str(entry.get("abs") or entry.get("abs_path") or "")
            fp = entry.get("fp")
        elif isinstance(entry, (str, os.PathLike)):
            raw_p = os.fspath(entry)
        else:
            continue

        raw_p = raw_p.strip()
        abs_p = _resolve_workspace_file(abs_p or raw_p, work_dir)
        if not abs_p or not os.path.isfile(abs_p):
            continue
        if real_work and not _path_within(real_work, os.path.realpath(abs_p)):
            continue
        _, ext = os.path.splitext(abs_p)
        ext_low = ext.lower()
        if allowed_exts and ext_low not in allowed_exts:
            continue
        if fp is None:
            fp = _file_fingerprint(abs_p)
        canon = fp[0] if (isinstance(fp, tuple) and fp) else os.path.normcase(os.path.realpath(abs_p))
        if canon in seen_real:
            continue
        seen_real.add(canon)
        display_p = raw_p or os.path.basename(abs_p)
        normalized.append((display_p, abs_p, ext_low, fp))
    return normalized


def _kill_process_tree_silent(proc):
    """Kill a timed-out subprocess and all descendants silently without flashing windows."""
    if proc is None:
        return
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        if os.name == "nt" and proc.pid:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
                creationflags=NO_WINDOW_FLAGS,
            )
        elif os.name != "nt" and proc.pid and hasattr(os, "killpg"):
            with contextlib.suppress(ProcessLookupError):
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, getattr(signal, "SIGKILL", 9))
    with contextlib.suppress(OSError):
        proc.kill()
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        proc.wait(timeout=3)


def _run_subprocess_bounded(cmd, *, timeout=15, cwd=None, env=None, input_data=None, text=True):
    """Run a child process silently with strict timeout, UTF-8 decoding, and process-tree cleanup."""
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
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            proc.communicate(timeout=1)
        raise subprocess.TimeoutExpired(cmd, bound)


def _resolve_stable_node_exe():
    """Find a stable node binary without relying on ephemeral fnm_multishells paths."""
    node_exe = shutil.which("node")
    if node_exe and "fnm_multishells" not in node_exe.lower():
        return node_exe
    home_dir = os.path.expanduser("~")
    fnm_root = os.path.join(home_dir, "AppData", "Roaming", "fnm", "node-versions")
    if os.path.isdir(fnm_root):
        try:
            for ver in sorted(os.listdir(fnm_root), reverse=True):
                cand = os.path.join(fnm_root, ver, "installation", "node.exe")
                if os.path.isfile(cand):
                    return cand
        except OSError:
            pass
    return node_exe or ""


# ---------------------------------------------------------------------------
# 1. JAVASCRIPT SYNTAX PROBE (ESM + CJS SAFE, CACHED, ZERO FALSE POSITIVES)
# ---------------------------------------------------------------------------
def _nearest_package_type(abs_path, work_dir, pkg_type_cache):
    """Return 'module', 'commonjs', or None from nearest enclosing package.json within work_dir."""
    real_w = os.path.realpath(work_dir) if (work_dir and os.path.isdir(work_dir)) else ""
    if not real_w:
        return None
    cur = os.path.dirname(os.path.realpath(abs_path))
    if not _path_within(real_w, cur):
        return None
    visited = []
    while cur:
        key = os.path.normcase(cur)
        if key in pkg_type_cache:
            res = pkg_type_cache[key]
            for v in visited:
                pkg_type_cache[v] = res
            return res
        visited.append(key)
        pkg_path = os.path.join(cur, "package.json")
        if os.path.isfile(pkg_path):
            pkg_type = None
            try:
                with open(pkg_path, "r", encoding="utf-8", errors="ignore") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    raw_t = str(data.get("type") or "").strip().lower()
                    if raw_t in ("module", "commonjs"):
                        pkg_type = raw_t
            except (OSError, json.JSONDecodeError, ValueError):
                pkg_type = None
            for v in visited:
                pkg_type_cache[v] = pkg_type
            return pkg_type
        if real_w and os.path.normcase(cur) == os.path.normcase(real_w):
            break
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        if real_w and not _path_within(real_w, parent):
            break
        cur = parent
    for v in visited:
        pkg_type_cache[v] = None
    return None


def _extract_node_syntax_error(stderr_text, stdout_text, raw_path):
    """Extract real SyntaxError line and line number from node --check output (skipping Node version banner)."""
    combined = (stderr_text or "") + "\n" + (stdout_text or "")
    lines = [ln.rstrip() for ln in combined.splitlines() if ln.strip()]
    lineno = None
    if lines:
        m_loc = _NODE_LOC_LINE_RE.search(lines[0])
        if m_loc:
            lineno = m_loc.group(1)

    best_detail = ""
    for ln in lines:
        m_err = _NODE_ERR_LINE_RE.match(ln)
        if m_err:
            best_detail = f"{m_err.group(1)}: {m_err.group(2).strip()}"
            if m_err.group(1) == "SyntaxError":
                break
    if not best_detail:
        for ln in lines:
            st = ln.strip()
            if st.startswith(("Node.js v", "at ")) or set(st) <= {"^", "~", " "}:
                continue
            if _NODE_LOC_LINE_RE.search(st) and (os.sep in st or "/" in st):
                continue
            best_detail = st
            break
    if not best_detail:
        best_detail = "SyntaxError"

    clean_detail = _strip_long_dashes(best_detail)[:150]
    prefix = f"{raw_path}:{lineno}" if lineno else raw_path
    return f"{prefix}: {clean_detail}"


def _looks_like_jsx_in_js(content, err_detail):
    """Return True only when node failed on '<' AND the .js file contains genuine React/JSX markup."""
    if not content or not _JSX_ERR_RE.search(err_detail or ""):
        return False
    return bool(_JSX_BODY_TAG_RE.search(content) and _JSX_CLOSE_TAG_RE.search(content))


def _has_flow_pragma(content):
    if not content:
        return False
    return bool(_FLOW_PRAGMA_RE.search(content[:512]))


def _check_js_with_temp_ext(node_exe, raw_bytes, ext_suffix, cwd, timeout=6.0, runner=None):
    """Run node --check on an isolated temporary .mjs/.cjs copy (zero workspace writes)."""
    exec_fn = runner if callable(runner) else _run_subprocess_bounded
    with tempfile.TemporaryDirectory(prefix="foxswarm_js_") as tmpdir:
        tmp_file = os.path.join(tmpdir, f"probe{ext_suffix}")
        with open(tmp_file, "wb") as f:
            f.write(raw_bytes)
        return exec_fn(
            [node_exe, "--check", tmp_file],
            cwd=cwd,
            timeout=timeout,
            text=True,
        )


def probe_js_syntax_files(
    js_files,
    work_dir,
    node_exe,
    probe_cache=None,
    failed_fps=None,
    cache_stats=None,
    *,
    subprocess_runner=None,
):
    """
    Fast, fingerprint-cached, CREATE_NO_WINDOW syntax probe for .js, .mjs, and .cjs files.
    Handles ESM and CJS .js files cleanly regardless of package.json 'type', and avoids
    false positives on React JSX-in-.js or @flow files.
    """
    node_bin = str(node_exe or "").strip()
    if not node_bin:
        return []
    exec_fn = subprocess_runner if callable(subprocess_runner) else _run_subprocess_bounded

    entries = _normalize_file_entries(js_files, work_dir, _JS_SYNTAX_EXTS)
    if not entries:
        return []

    node_cache = _probe_cache_bucket(probe_cache, "node_js")
    uncached = []
    for raw_p, abs_p, ext_low, fp in entries[:_MAX_JS_FILES_DEFAULT]:
        if fp is not None and fp[2] > _MAX_JS_FILE_BYTES:
            if isinstance(cache_stats, dict):
                cache_stats.setdefault("skipped_oversized", []).append(_display_rel_path(abs_p, work_dir))
            continue
        is_failed = isinstance(failed_fps, set) and fp in failed_fps
        if node_cache is not None and fp is not None and node_cache.get(fp) is True and not is_failed:
            _bump_cache_stat(cache_stats, "hits")
            continue
        _bump_cache_stat(cache_stats, "misses")
        uncached.append((raw_p, abs_p, ext_low, fp))

    if not uncached:
        return []

    cwd = work_dir if (work_dir and os.path.isdir(work_dir)) else None
    pkg_type_cache = {}
    errors = []
    deadline = time.monotonic() + 20.0

    for raw_p, abs_p, ext_low, fp in uncached:
        rem = deadline - time.monotonic()
        if rem < 1.0:
            break
        per_timeout = min(6.0, max(1.0, rem))
        try:
            pr = exec_fn(
                [node_bin, "--check", abs_p],
                cwd=cwd,
                timeout=per_timeout,
                text=True,
            )
        except (FileNotFoundError, PermissionError):
            break
        except (OSError, subprocess.SubprocessError):
            _mark_probe_fail(node_cache, fp, failed_fps)
            continue

        if pr.returncode == 0:
            if node_cache is not None and fp is not None and not (isinstance(failed_fps, set) and fp in failed_fps):
                node_cache[fp] = True
            continue

        # .mjs must be valid ESM and .cjs must be valid CJS; no cross-mode fallback.
        if ext_low != ".js":
            errors.append(_extract_node_syntax_error(pr.stderr, pr.stdout, raw_p))
            _mark_probe_fail(node_cache, fp, failed_fps)
            continue

        # For .js files, verify alternate module grammar (ESM vs CJS) before reporting an error.
        try:
            with open(abs_p, "rb") as f:
                raw_bytes = f.read(_MAX_JS_FILE_BYTES + 1)
            if len(raw_bytes) > _MAX_JS_FILE_BYTES:
                continue
        except OSError:
            continue

        text_content = raw_bytes.decode("utf-8", errors="replace")
        if _has_flow_pragma(text_content):
            if node_cache is not None and fp is not None and not (isinstance(failed_fps, set) and fp in failed_fps):
                node_cache[fp] = True
            continue

        orig_stderr = pr.stderr or ""
        orig_stdout = pr.stdout or ""
        pkg_type = _nearest_package_type(abs_p, work_dir, pkg_type_cache)

        if pkg_type == "module":
            fallback_exts = (".cjs",)
        elif pkg_type == "commonjs":
            fallback_exts = (".mjs",)
        elif _CJS_MODE_ERR_RE.search(orig_stderr):
            fallback_exts = (".cjs", ".mjs")
        else:
            fallback_exts = (".mjs", ".cjs")

        passed_alt = False
        timed_out_alt = False
        alt_results = {}
        for alt_ext in fallback_exts:
            rem_alt = deadline - time.monotonic()
            if rem_alt < 0.8:
                timed_out_alt = True
                break
            try:
                pr_alt = _check_js_with_temp_ext(
                    node_bin,
                    raw_bytes,
                    alt_ext,
                    cwd=cwd,
                    timeout=min(6.0, max(0.8, rem_alt)),
                    runner=exec_fn,
                )
            except subprocess.TimeoutExpired:
                timed_out_alt = True
                break
            except (OSError, subprocess.SubprocessError):
                continue
            if pr_alt.returncode == 0:
                passed_alt = True
                break
            alt_results[alt_ext] = pr_alt

        if passed_alt:
            if node_cache is not None and fp is not None and not (isinstance(failed_fps, set) and fp in failed_fps):
                node_cache[fp] = True
            continue

        if timed_out_alt:
            _mark_probe_fail(node_cache, fp, failed_fps)
            break

        # Choose the highest-signal error message (if ESM syntax failed in CJS mode, report the .mjs parse error).
        chosen_stderr, chosen_stdout = orig_stderr, orig_stdout
        if ".mjs" in alt_results and (
            _ESM_MODE_ERR_RE.search(orig_stderr)
            or _ESM_SYNTAX_HINT_RE.search(text_content[:_ESM_SYNTAX_HINT_MAX_CHARS])
        ):
            mjs_pr = alt_results[".mjs"]
            if mjs_pr.stderr or mjs_pr.stdout:
                chosen_stderr, chosen_stdout = mjs_pr.stderr or "", mjs_pr.stdout or ""
        elif ".cjs" in alt_results and _CJS_MODE_ERR_RE.search(orig_stderr):
            cjs_pr = alt_results[".cjs"]
            if cjs_pr.stderr or cjs_pr.stdout:
                chosen_stderr, chosen_stdout = cjs_pr.stderr or "", cjs_pr.stdout or ""

        detail_msg = _extract_node_syntax_error(chosen_stderr, chosen_stdout, raw_p)
        if _looks_like_jsx_in_js(text_content, detail_msg):
            if node_cache is not None and fp is not None and not (isinstance(failed_fps, set) and fp in failed_fps):
                node_cache[fp] = True
            continue

        errors.append(detail_msg)
        _mark_probe_fail(node_cache, fp, failed_fps)

    return errors


def _format_config_rel_path(raw_p, abs_p, work_dir):
    """Format a workspace-relative path for config probe errors without leaking absolute home paths."""
    if work_dir and os.path.isdir(work_dir):
        try:
            rel_p = os.path.relpath(os.path.realpath(abs_p), os.path.realpath(work_dir))
            if rel_p and not rel_p.startswith("..") and not os.path.isabs(rel_p):
                return rel_p.replace("\\", "/")
        except ValueError:
            pass
    cleaned = str(raw_p or os.path.basename(abs_p)).replace("\\", "/")
    if os.path.isabs(cleaned):
        return os.path.basename(abs_p)
    return cleaned


def probe_config_syntax_files(
    config_files,
    work_dir,
    probe_cache=None,
    failed_fps=None,
    cache_stats=None,
):
    """
    Fast, fingerprint-cached syntax probe for .toml (stdlib tomllib on Python 3.11+)
    and .yml/.yaml (opportunistic PyYAML yaml.compose_all with SafeLoader when installed).
    Degrades cleanly with a no-op skip when tomllib or PyYAML is unavailable.
    """
    entries = _normalize_file_entries(config_files, work_dir, _CONFIG_SYNTAX_EXTS)
    if not entries:
        return []

    try:
        import tomllib  # Python 3.11+
    except ImportError:
        tomllib = None

    try:
        import importlib
        yaml = importlib.import_module("yaml")  # Optional PyYAML
    except ImportError:
        yaml = None

    config_cache = _probe_cache_bucket(probe_cache, "config_syntax")
    errors = []

    for raw_p, abs_p, ext_low, fp in entries[:_MAX_CONFIG_FILES_DEFAULT]:
        if fp is not None and fp[2] > _MAX_CONFIG_FILE_BYTES:
            if isinstance(cache_stats, dict):
                cache_stats.setdefault("skipped_oversized", []).append(_format_config_rel_path(raw_p, abs_p, work_dir))
            continue
        if ext_low == ".toml" and tomllib is None:
            continue
        if ext_low in (".yml", ".yaml") and yaml is None:
            continue

        is_failed = isinstance(failed_fps, set) and fp in failed_fps
        if config_cache is not None and fp is not None and config_cache.get(fp) is True and not is_failed:
            _bump_cache_stat(cache_stats, "hits")
            continue
        _bump_cache_stat(cache_stats, "misses")

        try:
            with open(abs_p, "r", encoding="utf-8") as f:
                content = f.read()
        except (OSError, UnicodeDecodeError) as exc:
            disp = _format_config_rel_path(raw_p, abs_p, work_dir)
            err_msg = (exc.strerror or type(exc).__name__) if isinstance(exc, OSError) else str(exc)
            errors.append(_strip_long_dashes(f"{disp}: {str(err_msg)[:160]}"))
            _mark_probe_fail(config_cache, fp, failed_fps)
            continue

        disp = _format_config_rel_path(raw_p, abs_p, work_dir)
        if ext_low == ".toml":
            try:
                tomllib.loads(content)
            except Exception as exc:
                errors.append(_strip_long_dashes(f"{disp}: {str(exc)[:160]}"))
                _mark_probe_fail(config_cache, fp, failed_fps)
                continue
        else:
            try:
                if hasattr(yaml, "compose_all") and hasattr(yaml, "SafeLoader"):
                    list(yaml.compose_all(content, Loader=yaml.SafeLoader))
                else:
                    list(yaml.safe_load_all(content))
            except Exception as exc:
                mark = getattr(exc, "problem_mark", None)
                problem = getattr(exc, "problem", None) or str(exc)
                if mark is not None and getattr(mark, "line", None) is not None:
                    line_no = int(mark.line) + 1
                    col_no = int(getattr(mark, "column", 0)) + 1
                    detail = f"{disp}:{line_no}:{col_no}: {str(problem)[:140]}"
                else:
                    detail = f"{disp}: {str(problem)[:160]}"
                errors.append(_strip_long_dashes(detail))
                _mark_probe_fail(config_cache, fp, failed_fps)
                continue

        if config_cache is not None and fp is not None and not (isinstance(failed_fps, set) and fp in failed_fps):
            config_cache[fp] = True

    return errors


# ---------------------------------------------------------------------------
# 2. BOUNDED FINGERPRINT-CACHED TYPESCRIPT PROBE (tsc --noEmit <= 20s)
# ---------------------------------------------------------------------------
def _strip_jsonc(raw_text):
    """Strip // and /* */ comments and trailing commas from tsconfig JSONC without altering string literals."""
    s = str(raw_text or "")
    out = []
    i = 0
    n = len(s)
    in_str = False
    escape = False
    while i < n:
        ch = s[i]
        if in_str:
            out.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and s[i + 1] == "/":
            i += 2
            while i < n and s[i] not in ("\r", "\n"):
                i += 1
            continue
        if ch == "/" and i + 1 < n and s[i + 1] == "*":
            i += 2
            while i + 1 < n and not (s[i] == "*" and s[i + 1] == "/"):
                i += 1
            i = min(n, i + 2)
            continue
        out.append(ch)
        i += 1

    cleaned = "".join(out)
    # Remove trailing commas before } or ] outside strings
    res = []
    in_str = False
    escape = False
    m = len(cleaned)
    i = 0
    while i < m:
        ch = cleaned[i]
        if in_str:
            res.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            res.append(ch)
            i += 1
            continue
        if ch == ",":
            j = i + 1
            while j < m and cleaned[j] in " \t\r\n":
                j += 1
            if j < m and cleaned[j] in ("}", "]"):
                i += 1
                continue
        res.append(ch)
        i += 1
    return "".join(res)


def _read_jsonc_safe(path):
    if not path or not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8-sig", errors="replace") as f:
            raw = f.read(131072)
        data = json.loads(_strip_jsonc(raw))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError, ValueError):
        return None


def _find_nearest_tsconfig(abs_ts_path, work_dir):
    """Walk upward from abs_ts_path to work_dir looking for tsconfig.json."""
    real_w = os.path.realpath(work_dir) if (work_dir and os.path.isdir(work_dir)) else ""
    if not real_w:
        return ""
    cur = os.path.dirname(os.path.realpath(abs_ts_path))
    if not _path_within(real_w, cur):
        return ""
    while cur:
        cand = os.path.join(cur, "tsconfig.json")
        if os.path.isfile(cand):
            return os.path.realpath(cand)
        if real_w and os.path.normcase(cur) == os.path.normcase(real_w):
            break
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        if real_w and not _path_within(real_w, parent):
            break
        cur = parent
    if real_w:
        root_cfg = os.path.join(real_w, "tsconfig.json")
        if os.path.isfile(root_cfg):
            return os.path.realpath(root_cfg)
    return ""


def _expand_solution_tsconfigs(tsconfig_path, work_dir):
    """Expand solution-style tsconfig.json ('files': [] + 'references') into concrete referenced configs."""
    data = _read_jsonc_safe(tsconfig_path)
    if not isinstance(data, dict):
        return [tsconfig_path]
    raw_files = data.get("files")
    refs = data.get("references")
    if isinstance(raw_files, list) and len(raw_files) == 0 and isinstance(refs, list) and refs:
        base_dir = os.path.dirname(tsconfig_path)
        real_w = os.path.realpath(work_dir) if (work_dir and os.path.isdir(work_dir)) else os.path.realpath(base_dir)
        resolved = []
        for entry in refs:
            if not isinstance(entry, dict):
                continue
            ref_p = str(entry.get("path") or "").strip()
            if not ref_p:
                continue
            cand = os.path.join(base_dir, ref_p)
            if os.path.isdir(cand):
                cand = os.path.join(cand, "tsconfig.json")
            if os.path.isfile(cand):
                real_c = os.path.realpath(cand)
                if _path_within(real_w, real_c) and real_c not in resolved:
                    resolved.append(real_c)
        if resolved:
            # Prefer app/primary tsconfigs ahead of node-tooling configs
            resolved.sort(key=lambda p: (1 if os.path.basename(p).lower().endswith(".node.json") else 0, p))
            return resolved[:2]
    return [tsconfig_path]


def _resolve_tsc_command(tsconfig_dir, work_dir):
    """
    Locate local or global tsc without ever invoking npx.
    Prefers direct `[node_exe, .../typescript/bin/tsc]` to avoid Windows .cmd shell overhead.
    """
    node_exe = _resolve_stable_node_exe()
    search_dirs = []
    cur = os.path.realpath(tsconfig_dir) if (tsconfig_dir and os.path.isdir(tsconfig_dir)) else ""
    real_w = os.path.realpath(work_dir) if (work_dir and os.path.isdir(work_dir)) else ""
    if cur and not real_w:
        search_dirs.append(cur)
        cur = ""
    while cur:
        if cur not in search_dirs:
            search_dirs.append(cur)
        if real_w and os.path.normcase(cur) == os.path.normcase(real_w):
            break
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        if real_w and not _path_within(real_w, parent):
            break
        cur = parent
    if real_w and real_w not in search_dirs:
        search_dirs.append(real_w)

    for d in search_dirs:
        js_entry = os.path.join(d, "node_modules", "typescript", "bin", "tsc")
        if os.path.isfile(js_entry) and node_exe:
            return [node_exe, js_entry]
        bin_names = ("tsc.cmd", "tsc.exe") if os.name == "nt" else ("tsc",)
        for bname in bin_names:
            bin_cand = os.path.join(d, "node_modules", ".bin", bname)
            if os.path.isfile(bin_cand):
                return [bin_cand]

    global_tsc = shutil.which("tsc")
    if global_tsc and os.path.isfile(global_tsc):
        g_dir = os.path.dirname(os.path.realpath(global_tsc))
        sibling_js = os.path.join(g_dir, "node_modules", "typescript", "bin", "tsc")
        if os.path.isfile(sibling_js) and node_exe:
            return [node_exe, sibling_js]
        return [global_tsc]
    return []


def _has_declared_deps_without_node_modules(tsconfig_dir, work_dir):
    """Return True if package.json declares deps/devDeps but no node_modules exists up to work_dir."""
    real_w = os.path.realpath(work_dir) if (work_dir and os.path.isdir(work_dir)) else ""
    if not real_w:
        return False
    dirs = []
    cur = os.path.realpath(tsconfig_dir) if (tsconfig_dir and os.path.isdir(tsconfig_dir)) else ""
    if cur and not _path_within(real_w, cur):
        return False
    while cur:
        dirs.append(cur)
        if os.path.isdir(os.path.join(cur, "node_modules")):
            return False
        if real_w and os.path.normcase(cur) == os.path.normcase(real_w):
            break
        parent = os.path.dirname(cur)
        if not parent or parent == cur or (real_w and not _path_within(real_w, parent)):
            break
        cur = parent
    if real_w and os.path.isdir(os.path.join(real_w, "node_modules")):
        return False

    for d in dirs:
        pkg_p = os.path.join(d, "package.json")
        if not os.path.isfile(pkg_p):
            continue
        with contextlib.suppress(OSError, json.JSONDecodeError, ValueError):
            with open(pkg_p, "r", encoding="utf-8", errors="ignore") as f:
                pkg = json.load(f)
            if isinstance(pkg, dict):
                deps = pkg.get("dependencies")
                dev_deps = pkg.get("devDependencies")
                if (isinstance(deps, dict) and deps) or (isinstance(dev_deps, dict) and dev_deps):
                    return True
    return False


def _display_rel_path(abs_path, work_dir, fallback_dir=""):
    """Format a workspace-relative POSIX path without leaking external personal directories."""
    real_f = os.path.realpath(abs_path)
    for base in (work_dir, fallback_dir):
        if base and os.path.isdir(base):
            real_b = os.path.realpath(base)
            if _path_within(real_b, real_f):
                return os.path.relpath(real_f, real_b).replace("\\", "/")
    return os.path.basename(real_f)


def _parse_tsc_output(stdout_text, stderr_text, tsconfig_dir, work_dir, touched_real_set):
    """Parse tsc --pretty false output into prioritized error strings, codes, and failed realpaths."""
    combined = (stdout_text or "") + "\n" + (stderr_text or "")
    touched_errs = []
    other_errs = []
    seen = set()
    codes = set()
    failed_reals = set()

    for raw_ln in combined.splitlines():
        ln = raw_ln.strip()
        if not ln:
            continue
        m_file = _TSC_FILE_ERR_RE.match(ln)
        if m_file:
            raw_f = m_file.group("file").strip()
            line_no = m_file.group("line") or m_file.group("line2") or "1"
            col_no = m_file.group("col") or m_file.group("col2") or "1"
            code = m_file.group("code").strip()
            msg = _strip_long_dashes(m_file.group("msg").strip())[:140]
            cand = raw_f if os.path.isabs(raw_f) else os.path.join(tsconfig_dir, raw_f)
            real_f = os.path.realpath(cand)
            norm_f = os.path.normcase(real_f)
            rel_disp = _display_rel_path(real_f, work_dir, tsconfig_dir)
            formatted = f"{rel_disp}:{line_no}:{col_no} {code}: {msg}"
            key = formatted.lower()
            if key not in seen:
                seen.add(key)
                codes.add(code)
                failed_reals.add(norm_f)
                if norm_f in touched_real_set:
                    touched_errs.append(formatted)
                else:
                    other_errs.append(formatted)
            continue

        m_glob = _TSC_GLOBAL_ERR_RE.match(ln)
        if m_glob:
            code = m_glob.group("code").strip()
            msg = _strip_long_dashes(m_glob.group("msg").strip())[:160]
            formatted = f"tsconfig {code}: {msg}"
            key = formatted.lower()
            if key not in seen:
                seen.add(key)
                codes.add(code)
                other_errs.append(formatted)

    return touched_errs + other_errs, codes, failed_reals


def probe_typescript_tsc(
    ts_files,
    work_dir,
    probe_cache=None,
    failed_fps=None,
    cache_stats=None,
    timeout=20,
    *,
    subprocess_runner=None,
):
    """
    Fingerprint-cached, bounded (<=20s), CREATE_NO_WINDOW TypeScript check via `tsc --noEmit`.
    Degrades cleanly to status='skipped' when no TS files, no tsconfig.json, no tsc binary,
    uninstalled dependencies, or timeout occurs.
    """
    exec_fn = subprocess_runner if callable(subprocess_runner) else _run_subprocess_bounded
    empty = {
        "status": "skipped",
        "reason": "no_ts_files",
        "errors": [],
        "error_count": 0,
        "checked_files": 0,
        "tsconfig_path": "",
        "cached": False,
    }
    entries = _normalize_file_entries(ts_files, work_dir, _TS_PROBE_EXTS)
    if not entries:
        return empty

    # Group touched TS files by their nearest concrete tsconfig.json
    projects = {}
    project_order = []
    for raw_p, abs_p, _ext, fp in entries:
        root_cfg = _find_nearest_tsconfig(abs_p, work_dir)
        if not root_cfg:
            continue
        for concrete_cfg in _expand_solution_tsconfigs(root_cfg, work_dir):
            norm_cfg = os.path.normcase(concrete_cfg)
            if norm_cfg not in projects:
                if len(project_order) >= _MAX_TS_CONFIGS:
                    continue
                projects[norm_cfg] = {"tsconfig": concrete_cfg, "entries": []}
                project_order.append(norm_cfg)
            projects[norm_cfg]["entries"].append((raw_p, abs_p, fp))

    if not project_order:
        return {**empty, "reason": "no_tsconfig", "checked_files": len(entries)}

    tsc_cache = _probe_cache_bucket(probe_cache, "tsc")
    bound_total = max(0.2, min(_MAX_TSC_TIMEOUT_S, float(timeout if timeout is not None else _MAX_TSC_TIMEOUT_S)))
    deadline = time.monotonic() + bound_total

    all_errors = []
    any_ran = False
    all_cached = True
    last_skip_reason = ""
    primary_cfg_disp = _display_rel_path(projects[project_order[0]]["tsconfig"], work_dir)

    all_touched_ts_fps = tuple(sorted(fp for _, _, _, fp in entries if fp is not None))
    for norm_cfg in project_order:
        proj = projects[norm_cfg]
        cfg_path = proj["tsconfig"]
        cfg_dir = os.path.dirname(cfg_path)
        proj_entries = proj["entries"]
        proj_fps = tuple(sorted(fp for _, _, fp in proj_entries if fp is not None))
        cfg_fp = _file_fingerprint(cfg_path)
        pkg_fp = _file_fingerprint(os.path.join(cfg_dir, "package.json"))
        # Include all touched TS/TSX/MTS/CTS fingerprints so edits to imported files outside proj_fps invalidate cache.
        cache_key = ("tsc", norm_cfg, cfg_fp, pkg_fp, proj_fps, all_touched_ts_fps)

        has_prior_fail = isinstance(failed_fps, set) and any(fp in failed_fps for fp in proj_fps)
        if tsc_cache is not None and not has_prior_fail and tsc_cache.get(cache_key) is True:
            _bump_cache_stat(cache_stats, "hits")
            any_ran = True
            continue

        _bump_cache_stat(cache_stats, "misses")
        all_cached = False

        tsc_cmd = _resolve_tsc_command(cfg_dir, work_dir)
        if not tsc_cmd:
            last_skip_reason = "tool_not_installed"
            continue

        if _is_windows_batch_cmd(tsc_cmd) and (
            _has_cmd_metachars(cfg_path) or _has_cmd_metachars(tsc_cmd[0])
        ):
            last_skip_reason = "unsafe_cmd_path"
            continue

        rem = deadline - time.monotonic()
        if rem < 0.2:
            last_skip_reason = "probe_timeout"
            continue

        try:
            pr = exec_fn(
                tsc_cmd + ["--noEmit", "--pretty", "false", "-p", cfg_path],
                cwd=cfg_dir,
                timeout=rem,
                text=True,
            )
        except subprocess.TimeoutExpired:
            last_skip_reason = "probe_timeout"
            if isinstance(tsc_cache, dict):
                tsc_cache.pop(cache_key, None)
            continue
        except (FileNotFoundError, PermissionError):
            last_skip_reason = "tool_not_installed"
            continue
        except (OSError, subprocess.SubprocessError):
            last_skip_reason = "probe_failed"
            continue

        if pr.returncode == 0:
            any_ran = True
            if tsc_cache is not None and not has_prior_fail:
                tsc_cache[cache_key] = True
            continue

        touched_reals = {fp[0] for fp in proj_fps if isinstance(fp, tuple) and fp}
        parsed_errs, err_codes, failed_reals = _parse_tsc_output(
            pr.stdout or "",
            pr.stderr or "",
            cfg_dir,
            work_dir,
            touched_reals,
        )

        if not parsed_errs:
            # Non-zero exit without parseable TS diagnostics (e.g. broken binary or environment failure)
            last_skip_reason = "probe_failed"
            continue

        if err_codes and err_codes.issubset(_MISSING_DEPS_TS_CODES) and _has_declared_deps_without_node_modules(cfg_dir, work_dir):
            last_skip_reason = "missing_node_modules"
            continue

        any_ran = True
        all_errors.extend(parsed_errs)
        if isinstance(tsc_cache, dict):
            tsc_cache.pop(cache_key, None)
        if isinstance(failed_fps, set):
            matched_any = False
            for fp in proj_fps:
                if fp[0] in failed_reals:
                    failed_fps.add(fp)
                    matched_any = True
            if not matched_any:
                for fp in proj_fps:
                    failed_fps.add(fp)

    if not any_ran:
        return {
            **empty,
            "reason": last_skip_reason or "probe_failed",
            "checked_files": len(entries),
            "tsconfig_path": primary_cfg_disp,
            "cached": False,
        }

    # Deduplicate errors across projects while preserving order
    deduped = []
    seen_e = set()
    for err in all_errors:
        k = err.lower()
        if k not in seen_e:
            seen_e.add(k)
            deduped.append(err)

    return {
        "status": "issues_found" if deduped else "ok",
        "reason": "",
        "errors": deduped[:_MAX_TSC_ERRORS],
        "error_count": len(deduped),
        "checked_files": len(entries),
        "tsconfig_path": primary_cfg_disp,
        "cached": bool(all_cached and not deduped),
    }


# ---------------------------------------------------------------------------
# 3. PORTABLE PERSONAL-PATH PII LEAK SCANNER (ZERO FALSE POSITIVES)
# ---------------------------------------------------------------------------
def _current_os_username():
    """Return lowercase current OS username only if non-empty and non-generic."""
    cands = []
    with contextlib.suppress(OSError, KeyError, ImportError):
        u = getpass.getuser()
        if u:
            cands.append(u)
    with contextlib.suppress(OSError, ValueError):
        home = os.path.expanduser("~")
        if home and home != "~":
            base = os.path.basename(os.path.normpath(home))
            if base:
                cands.append(base)
    for c in cands:
        low = str(c).strip().lower()
        if len(low) >= 3 and low not in _PLACEHOLDER_USERNAMES and low not in _WEB_HOME_ROUTE_SEGMENTS:
            return low
    return ""


def _find_url_spans(line):
    if "://" not in line:
        return ()
    return tuple((m.start(), m.end()) for m in _URL_SPAN_RE.finditer(line))


def _overlaps_spans(start, end, spans):
    for s_start, s_end in spans:
        if start < s_end and end > s_start:
            return True
    return False


def _is_valid_user_token(user, after_char):
    """Filter out regex fragments, placeholder usernames, and non-user tokens."""
    if not user or len(user) < 2:
        return False
    if not any(ch.isalpha() for ch in user):
        return False
    if after_char not in _VALID_PATH_AFTER_CHARS:
        return False
    low = user.lower()
    if low in _PLACEHOLDER_USERNAMES:
        return False
    # Reject obvious template/placeholder compounds (e.g. your_username, user1, test_account)
    return not low.startswith(("your_", "your-", "example_", "example-", "sample_", "test_", "dummy_", "fake_"))


def _redact_personal_path(prefix, line, match_end, after_char):
    """Build a safe redacted path preview (never echoing the leaked username)."""
    clean_pref = prefix.replace("\\\\", "\\")
    sep = "\\" if ("\\" in clean_pref and "/" not in clean_pref) else "/"
    tail_seg = ""
    if after_char in ("\\", "/"):
        rest = line[match_end:].lstrip("\\/")
        m_seg = re.match(r"([A-Za-z0-9._-]{1,28})", rest)
        if m_seg:
            tail_seg = f"{sep}{m_seg.group(1)}"
    return f"{clean_pref}<redacted>{tail_seg}"


def scan_personal_path_leaks(content, raw_path):
    """
    Scan text content for hardcoded personal user-home paths across Windows, macOS,
    Linux, and WSL while excluding generic placeholders, CI/Docker accounts, HTTP URLs,
    regex definitions, and common web routes.
    Returns redacted, line-numbered finding strings ready for preflight and Fix Gate.
    """
    if not content:
        return []
    clean_path = _strip_long_dashes(str(raw_path or "file").strip()) or "file"
    low_base = os.path.basename(clean_path.replace("\\", "/")).lower()
    if low_base in _PII_SKIP_BASENAMES or low_base.endswith(_PII_SKIP_SUFFIXES):
        return []

    cur_os_user = _current_os_username()
    findings = []
    seen = set()

    for lineno, line in enumerate(str(content).splitlines(), start=1):
        if len(findings) >= _MAX_PII_HITS_PER_FILE:
            break
        low_line = line.lower()
        if "users" not in low_line and "/home/" not in line and "documents and settings" not in low_line:
            continue

        url_spans = _find_url_spans(line)

        def _record(kind, m, _lineno=lineno, _line=line):
            key = (_lineno, kind)
            if key in seen or len(findings) >= _MAX_PII_HITS_PER_FILE:
                return
            seen.add(key)
            redacted = _redact_personal_path(m.group("prefix"), _line, m.end(), m.group("after"))
            findings.append(f"{clean_path}:{_lineno}: personal path leak ({kind}: {redacted})")

        # 1. Windows user home paths (C:\Users\<user>, C:/Users/<user>, file:///C:/Users/<user>)
        for m in _WIN_PERSONAL_PATH_RE.finditer(line):
            if _overlaps_spans(m.start(), m.end(), url_spans):
                continue
            if _is_valid_user_token(m.group("user"), m.group("after")):
                _record("win_user_path", m)

        # 2. WSL mounted Windows user paths (/mnt/c/Users/<user>)
        for m in _WSL_PERSONAL_PATH_RE.finditer(line):
            if _overlaps_spans(m.start(), m.end(), url_spans):
                continue
            if _is_valid_user_token(m.group("user"), m.group("after")):
                _record("wsl_user_path", m)

        # 3. macOS user home paths (case-sensitive /Users/<user>)
        for m in _MACOS_PERSONAL_PATH_RE.finditer(line):
            if _overlaps_spans(m.start(), m.end(), url_spans):
                continue
            if _is_valid_user_token(m.group("user"), m.group("after")):
                _record("macos_user_path", m)

        # 4. Linux user home paths (/home/<user>/...) with strict web-route protection
        for m in _LINUX_PERSONAL_PATH_RE.finditer(line):
            if _overlaps_spans(m.start(), m.end(), url_spans):
                continue
            user = m.group("user")
            after = m.group("after")
            if not _is_valid_user_token(user, after):
                continue
            user_low = user.lower()
            if user_low in _WEB_HOME_ROUTE_SEGMENTS:
                continue
            before_ctx = line[: m.start()]
            if _WEB_ROUTE_CTX_RE.search(before_ctx):
                continue
            has_subpath = after == "/"
            is_file_uri = m.group("prefix").lower().startswith("file://")
            is_cur_user = bool(cur_os_user and user_low == cur_os_user)
            if not (has_subpath or is_file_uri or is_cur_user or _LINUX_FS_CUE_RE.search(line)):
                continue
            _record("linux_user_path", m)

    return findings


# ---------------------------------------------------------------------------
# 4. PRE-JURY FAST MECHANICAL FIX GATE CLASSIFIER
# ---------------------------------------------------------------------------
def _extract_contract_drift_blockers(contract_drift):
    if not isinstance(contract_drift, dict):
        return []
    drift_count = int(contract_drift.get("drift_count") or 0)
    raw_issues = contract_drift.get("issues") or []
    if drift_count <= 0 and not raw_issues:
        return []
    out = []
    for item in raw_issues[:10]:
        if isinstance(item, dict):
            fpath = str(item.get("file") or item.get("path") or item.get("source") or "").strip()
            msg = str(item.get("message") or item.get("detail") or item.get("issue") or "").strip()
            sym = str(item.get("symbol") or "").strip()
            if fpath and msg:
                out.append(f"Cross-module contract drift ({fpath}): {msg}")
            elif msg:
                out.append(f"Cross-module contract drift: {msg}")
            elif fpath and sym:
                out.append(f"Cross-module contract drift ({fpath}): missing symbol '{sym}'")
        elif str(item or "").strip():
            out.append(f"Cross-module contract drift: {str(item).strip()}")
    return out


def _dedupe_clean_blockers(items):
    out = []
    seen = set()
    for raw in items or ():
        s = _strip_long_dashes(str(raw or "").strip())
        if not s:
            continue
        key = s.lower()
        if key not in seen:
            seen.add(key)
            out.append(s)
    return out


def classify_mechanical_preflight_blockers(preflight_result):
    """
    Classify deterministic 0-token preflight findings for the Pre-Jury Fast Mechanical Fix Gate.
    Triggers ONLY on unambiguous mechanical failures (syntax errors, tsc errors, disk long dashes,
    secret leaks, personal path PII leaks, headless web runtime/severe-overflow errors, corrupt
    media errors, or cross-module contract drift). Ignores skipped probes, soft lint notices
    (ruff), and non-mechanical creative/visual checks to guarantee zero false positives.
    """
    if not isinstance(preflight_result, dict) or not preflight_result:
        return {"has_mechanical_blockers": False, "blockers": [], "fix_brief": ""}

    blockers = []
    categories = set()

    # 1. Disk em-dash / en-dash hits
    dashes = preflight_result.get("disk_long_dashes")
    if isinstance(dashes, dict) and (dashes.get("found") or int(dashes.get("total_count") or 0) > 0):
        categories.add("dashes")
        dash_files = dashes.get("files") or []
        if dash_files:
            for df in dash_files[:8]:
                if isinstance(df, dict) and df.get("path"):
                    cnt = int(df.get("count") or 1)
                    noun = "hit" if cnt == 1 else "hits"
                    blockers.append(f"Forbidden long dash on disk: {df['path']} ({cnt} {noun})")
        else:
            cnt = int(dashes.get("total_count") or 1)
            blockers.append(f"Forbidden long dash on disk ({cnt} occurrence(s))")

    # 2. Static checks (JSON, Python, JS, TypeScript, secrets, personal paths; ruff intentionally excluded)
    sc = preflight_result.get("static_checks")
    sc = sc if isinstance(sc, dict) else {}

    for err in (sc.get("json_errors") or [])[:8]:
        if str(err or "").strip():
            categories.add("syntax")
            blockers.append(f"JSON syntax error: {str(err).strip()}")

    for err in (sc.get("py_syntax_errors") or [])[:8]:
        if str(err or "").strip():
            categories.add("syntax")
            blockers.append(f"Python syntax error: {str(err).strip()}")

    for err in (sc.get("js_syntax_errors") or [])[:8]:
        if str(err or "").strip():
            categories.add("syntax")
            blockers.append(f"JavaScript syntax error: {str(err).strip()}")

    for err in (sc.get("config_syntax_errors") or [])[:8]:
        if str(err or "").strip():
            categories.add("syntax")
            blockers.append(f"Config syntax error: {str(err).strip()}")

    ts_raw_errs = list(sc.get("ts_errors") or []) + list(sc.get("tsc_errors") or [])
    for key in ("tsc_probe", "ts_probe", "typescript_probe"):
        tp = preflight_result.get(key)
        if isinstance(tp, dict) and str(tp.get("status") or "").lower() != "skipped":
            ts_raw_errs.extend(tp.get("errors") or [])
    for err in ts_raw_errs[:12]:
        if str(err or "").strip():
            categories.add("typescript")
            blockers.append(f"TypeScript error: {str(err).strip()}")

    for hit in (sc.get("secret_hits") or [])[:8]:
        if str(hit or "").strip():
            categories.add("secrets")
            blockers.append(f"Secret or API key leak: {str(hit).strip()}")

    pii_raw = list(sc.get("personal_path_hits") or []) + list(sc.get("personal_path_leaks") or [])
    for key in ("personal_path_hits", "personal_path_leaks"):
        top_pii = preflight_result.get(key)
        if isinstance(top_pii, list):
            pii_raw.extend(top_pii)
        elif isinstance(top_pii, dict):
            pii_raw.extend(top_pii.get("hits") or top_pii.get("leaks") or [])
    for hit in pii_raw[:8]:
        if str(hit or "").strip():
            categories.add("pii_paths")
            blockers.append(f"Personal path PII leak: {str(hit).strip()}")

    # 3. Headless web probe runtime crashes and severe (>20px) overflow (ignored when skipped)
    wp = preflight_result.get("web_probe")
    if isinstance(wp, dict) and str(wp.get("status") or "").lower() != "skipped":
        for err in (wp.get("page_errors") or [])[:6]:
            if str(err or "").strip():
                categories.add("web")
                blockers.append(f"Web page runtime error: {str(err).strip()}")
        for err in (wp.get("console_errors") or [])[:6]:
            if str(err or "").strip():
                categories.add("web")
                blockers.append(f"Web console error: {str(err).strip()}")
        for ov in (wp.get("severe_overflow_hits") or [])[:6]:
            if str(ov or "").strip():
                categories.add("web")
                blockers.append(f"Web severe horizontal overflow: {str(ov).strip()}")

    # 4. Corrupt / unreadable media errors (ignored when skipped; soft loudness warnings left to Jury)
    mp = preflight_result.get("media_probe")
    if isinstance(mp, dict) and str(mp.get("status") or "").lower() != "skipped":
        for err in (mp.get("errors") or [])[:6]:
            if str(err or "").strip():
                categories.add("media")
                blockers.append(f"Media file probe error: {str(err).strip()}")

    # 5. Cross-module contract drift (when attached by preflight)
    drift_blockers = _extract_contract_drift_blockers(preflight_result.get("contract_drift"))
    if drift_blockers:
        categories.add("contracts")
        blockers.extend(drift_blockers)

    # 6. Animation / low FPS mechanical hits (when present)
    anim_q = preflight_result.get("animation_quality")
    if isinstance(anim_q, dict):
        for hit in (anim_q.get("low_fps_hits") or [])[:6]:
            if str(hit or "").strip():
                categories.add("media")
                blockers.append(f"Animation low-FPS hit: {str(hit).strip()}")

    clean_blockers = _dedupe_clean_blockers(blockers)
    if not clean_blockers:
        return {"has_mechanical_blockers": False, "blockers": [], "fix_brief": ""}

    shown = clean_blockers[:20]
    lines = [
        "Pre-Jury Fast Mechanical Fix Gate (Resolve Every Deterministic Blocker Before Jury)",
        "",
        "Mechanical Blockers Detected",
    ]
    for idx, item in enumerate(shown, start=1):
        lines.append(f"{idx}. {item}")
    if len(clean_blockers) > len(shown):
        lines.append(f"(+{len(clean_blockers) - len(shown)} more blocker(s) omitted for brevity)")

    rules = []
    if "dashes" in categories:
        rules.append("Replace every em-dash and en-dash on disk with ':', ',', '.', or short hyphen '-'.")
    if "syntax" in categories:
        rules.append("Fix every JSON, Python, and JavaScript syntax error and re-verify cleanly.")
    if "typescript" in categories:
        rules.append("Fix every TypeScript compiler error so `tsc --noEmit` exits with code 0.")
    if "secrets" in categories:
        rules.append("Remove hardcoded secrets or API keys and load them via environment variables.")
    if "pii_paths" in categories:
        rules.append("Replace hardcoded user-home paths with portable '~', os.path.expanduser('~'), os.homedir(), or relative paths.")
    if "web" in categories:
        rules.append("Eliminate headless browser console/page errors and severe horizontal overflow.")
    if "media" in categories:
        rules.append("Regenerate or repair corrupt/unreadable media deliverables so ffprobe succeeds.")
    if "contracts" in categories:
        rules.append("Align broken cross-module imports and exported symbols with the shared contracts.")

    lines.append("")
    lines.append("Surgical Fix Instructions")
    for r in rules:
        lines.append(f"- {r}")
    lines.append("- Change ONLY what is required to clear these mechanical blockers; do not redesign working logic.")

    return {
        "has_mechanical_blockers": True,
        "blockers": clean_blockers,
        "fix_brief": _strip_long_dashes("\n".join(lines)),
    }
