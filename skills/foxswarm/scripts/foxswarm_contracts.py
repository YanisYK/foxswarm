"""Pure-stdlib <1s cross-module import/export contract drift checker for FoxSwarm.

Checks local relative JS/MJS/CJS/JSX/TS/TSX/MTS/CTS and Python imports across
touched workspace files to catch missing targets and missing exported symbols
before Lead Integration and Stage 3 preflight.
"""

from __future__ import annotations

import ast
import bisect
import json
import os
import re
import sys
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import NamedTuple

JS_SOURCE_EXTS = frozenset(
    {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"}
)
TS_SOURCE_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts"})
JS_RESOLVE_EXTS = (
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".d.ts",
    ".json",
)
JS_EXT_REMAP: dict[str, tuple[str, ...]] = {
    ".js": (".ts", ".tsx", ".d.ts", ".jsx"),
    ".jsx": (".tsx", ".ts", ".d.ts"),
    ".mjs": (".mts", ".d.mts"),
    ".cjs": (".cts", ".d.cts"),
}
NON_CODE_ASSET_EXTS = frozenset(
    {
        ".css",
        ".scss",
        ".sass",
        ".less",
        ".styl",
        ".svg",
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".avif",
        ".ico",
        ".bmp",
        ".woff",
        ".woff2",
        ".ttf",
        ".otf",
        ".eot",
        ".mp4",
        ".webm",
        ".mp3",
        ".wav",
        ".ogg",
        ".wasm",
        ".html",
        ".htm",
        ".txt",
        ".md",
        ".mdx",
        ".yaml",
        ".yml",
        ".toml",
        ".xml",
        ".graphql",
        ".gql",
        ".glsl",
        ".vert",
        ".frag",
        ".csv",
    }
)
IGNORED_DIR_PARTS = frozenset(
    {
        "node_modules",
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        "dist",
        "build",
        ".next",
        ".nuxt",
        "coverage",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        "site-packages",
    }
)
PY_MODULE_DUNDERS = frozenset(
    {
        "__name__",
        "__file__",
        "__doc__",
        "__package__",
        "__spec__",
        "__loader__",
        "__path__",
        "__all__",
        "__builtins__",
        "__cached__",
        "__annotations__",
        "__dict__",
    }
)
PY_COMPILED_EXTS = (".pyd", ".so", ".pyi")
PY_STDLIB_NAMES: frozenset[str] = frozenset(
    getattr(sys, "stdlib_module_names", frozenset())
) | frozenset(sys.builtin_module_names)

MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_REEXPORT_DEPTH = 16
MAX_NESTING_DEPTH = 64
MAX_DISPLAY_ISSUES = 30

_JS_IDENT = r"[A-Za-z_$][\w$]*"
_JS_BRACE_LIST = r"\{[^{};()\[\]]*\}"
_JS_NS_CLAUSE = rf"\*\s*as\s+{_JS_IDENT}"
_JS_IMPORT_CLAUSE = (
    rf"(?:{_JS_NS_CLAUSE}"
    rf"|{_JS_BRACE_LIST}"
    rf"|{_JS_IDENT}(?:\s*,\s*(?:{_JS_BRACE_LIST}|{_JS_NS_CLAUSE}))?)"
)

_JS_IMPORT_FROM_RE = re.compile(
    rf"(?<![.\w$])import(?:\s+(type)\s*|\s*)(?P<clause>{_JS_IMPORT_CLAUSE})"
    rf'(?:\s+|(?<=\}}))from(?:\s+|(?="))"__STR_(?P<spec>\d+)__"'
)
_JS_SIDE_EFFECT_IMPORT_RE = re.compile(r'(?<![.\w$])import\s*"__STR_(?P<spec>\d+)__"' )
_JS_DYNAMIC_IMPORT_RE = re.compile(
    r'(?<![.\w$])import\s*\(\s*"__STR_(?P<spec>\d+)__"\s*(?:,|\))'
)
_JS_REQUIRE_RE = re.compile(r'(?<![.\w$])require\s*\(\s*"__STR_(?P<spec>\d+)__"\s*\)')
_JS_EXPORT_LIST_RE = re.compile(
    rf"(?<![.\w$])export(?:\s+(type)\s*|\s*)(?P<braces>{_JS_BRACE_LIST})"
    rf'(?:\s*from\s*"__STR_(?P<spec>\d+)__")?'
)
_JS_EXPORT_STAR_RE = re.compile(
    rf"(?<![.\w$])export(?:\s+(type)\s*|\s*)\*"
    rf'(?:\s*as\s+(?P<alias>{_JS_IDENT}|"__STR_\d+__"))?'
    rf'\s*from\s*"__STR_(?P<spec>\d+)__"'
)
_JS_EXPORT_DEFAULT_RE = re.compile(
    r"(?<![.\w$])export\s+(?:declare\s+)?default\b"
)
_JS_EXPORT_DECL_RE = re.compile(
    rf"(?<![.\w$])export\s+(?:declare\s+)?"
    rf"(?:(?:async\s+)?function(?:\s*\*\s*|\s+)"
    rf"|(?:abstract\s+class|class|interface|type|"
    rf"(?:const\s+)?enum|namespace|module)\s+)(?P<name>{_JS_IDENT})"
)
_JS_EXPORT_VAR_RE = re.compile(
    r"(?<![.\w$])export\s+(?:declare\s+)?(?:const|let|var)\b(?!\s+enum\b)"
)
_JS_EXPORT_EQ_RE = re.compile(r"(?<![.\w$])export\s*=")
_JS_CJS_MODULE_EXPORTS_RE = re.compile(
    r"(?<![.\w$])module\s*\.\s*exports\s*=(?!=)"
)
_JS_CJS_PROP_EXPORT_RE = re.compile(
    rf"(?<![.\w$])(?:module\s*\.\s*)?exports\s*\.\s*(?P<name>{_JS_IDENT})\s*=(?!=)"
)
_JS_CJS_BRACKET_STR_RE = re.compile(
    r'(?<![.\w$])(?:module\s*\.\s*)?exports\s*\[\s*"__STR_(?P<idx>\d+)__"\s*\]\s*=(?!=)'
)
_JS_CJS_BRACKET_DYN_RE = re.compile(
    r'(?<![.\w$])(?:module\s*\.\s*)?exports\s*\[\s*(?!"__STR_\d+__"\s*\])'
)
_JS_CJS_OBJECT_ASSIGN_RE = re.compile(
    r"(?<![.\w$])Object\s*\.\s*(?:assign|defineProperties)\s*\(\s*(?:module\s*\.\s*)?exports\b"
)
_JS_CJS_DEFINE_PROP_RE = re.compile(
    r'(?<![.\w$])Object\s*\.\s*defineProperty\s*\(\s*(?:module\s*\.\s*)?exports\s*,'
    r'\s*"__STR_(?P<idx>\d+)__"'
)
_JS_STR_TOKEN_RE = re.compile(r'^"__STR_(\d+)__"$')
_JS_REGEX_PRECEDING_WORDS = frozenset(
    {
        "return",
        "case",
        "throw",
        "in",
        "of",
        "typeof",
        "void",
        "delete",
        "new",
        "yield",
        "await",
        "else",
        "do",
    }
)
_JS_REGEX_PRECEDING_CHARS = frozenset("=(,[!&|?:;{~^+-*%")
_JS_REGEX_PAREN_KEYWORDS = frozenset({"if", "while", "for", "with"})
_JS_STATEMENT_STARTERS = frozenset(
    {
        "export",
        "import",
        "const",
        "let",
        "var",
        "function",
        "async",
        "class",
        "abstract",
        "interface",
        "type",
        "enum",
        "declare",
        "return",
        "if",
        "for",
        "while",
        "switch",
        "try",
        "throw",
    }
)


class ImportRef(NamedTuple):
    """Single static import edge extracted from a source file."""

    specifier: str
    symbol: str
    is_default: bool
    is_type_only: bool
    is_namespace: bool
    is_side_effect: bool
    line: int


class ModuleExports(NamedTuple):
    """Resolved export surface of a local JS/TS or Python module."""

    named: frozenset[str]
    has_default: bool
    has_wildcard_unknown: bool
    is_ts: bool = False


class _RawJsExports(NamedTuple):
    """Unresolved local export surface before following star re-exports."""

    named: frozenset[str]
    has_default: bool
    has_wildcard_unknown: bool
    star_reexports: tuple[str, ...]
    named_reexports: tuple[tuple[str, str, str, bool], ...]
    is_ts: bool


class ContractIssue(NamedTuple):
    """Structured cross-module contract drift finding."""

    kind: str
    language: str
    source: str
    target: str
    specifier: str
    symbol: str
    line: int
    message: str

    def to_dict(self) -> dict[str, object]:
        return {
            "kind": self.kind,
            "language": self.language,
            "source": self.source,
            "target": self.target,
            "specifier": self.specifier,
            "symbol": self.symbol,
            "line": self.line,
            "message": self.message,
        }


class _SourceIndex:
    """Fast O(log N) line-number and top-level brace-depth index."""

    __slots__ = ("_brace_depth", "_brace_pos", "_newlines")

    def __init__(self, masked: str) -> None:
        self._newlines = [i for i, ch in enumerate(masked) if ch == "\n"]
        self._brace_pos: list[int] = []
        self._brace_depth: list[int] = []
        depth = 0
        for i, ch in enumerate(masked):
            if ch == "{":
                depth += 1
                self._brace_pos.append(i)
                self._brace_depth.append(depth)
            elif ch == "}":
                depth = max(0, depth - 1)
                self._brace_pos.append(i)
                self._brace_depth.append(depth)

    def line_of(self, pos: int) -> int:
        return bisect.bisect_left(self._newlines, pos) + 1

    def depth_before(self, pos: int) -> int:
        idx = bisect.bisect_left(self._brace_pos, pos) - 1
        return self._brace_depth[idx] if idx >= 0 else 0


# ---------------------------------------------------------------------------
# Path validation & bounded file IO
# ---------------------------------------------------------------------------


def _is_within_root(path: Path, root: Path) -> bool:
    """Return True if resolved path stays strictly inside resolved root."""
    try:
        return path.resolve().is_relative_to(root)
    except (OSError, ValueError):
        return False


def _has_ignored_part(rel_path: Path) -> bool:
    return any(part in IGNORED_DIR_PARTS for part in rel_path.parts)


def _rel_posix(path: Path, root: Path) -> str:
    try:
        return path.resolve().relative_to(root).as_posix()
    except (OSError, ValueError):
        return path.as_posix()


def _read_text_bounded(path: Path) -> str | None:
    """Read UTF-8 text from a bounded-size file safely."""
    try:
        if path.stat().st_size > MAX_FILE_BYTES:
            return None
        return path.read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        return None


def _is_supported_file(path: Path) -> bool:
    ext = path.suffix.lower()
    return ext == ".py" or ext in JS_SOURCE_EXTS


def _normalize_touched_files(
    work_root: Path,
    files_touched: Iterable[str | Path] | None,
) -> list[Path]:
    """Resolve, validate containment, filter supported extensions, and dedupe."""
    if not files_touched:
        return []
    seen: set[Path] = set()
    result: list[Path] = []
    for raw in files_touched:
        if not raw:
            continue
        raw_str = os.fspath(raw) if isinstance(raw, (str, os.PathLike)) else str(raw)
        if os.sep == "/" and "\\" in raw_str and not os.path.exists(raw_str):
            raw_str = raw_str.replace("\\", "/")
        candidate = Path(raw_str)
        if not candidate.is_absolute():
            candidate = work_root / candidate
        if not _is_within_root(candidate, work_root):
            continue
        try:
            resolved = candidate.resolve()
            rel = resolved.relative_to(work_root)
        except (OSError, ValueError):
            continue
        if _has_ignored_part(rel) or not resolved.is_file():
            continue
        if not _is_supported_file(resolved) or resolved in seen:
            continue
        seen.add(resolved)
        result.append(resolved)
    result.sort(key=lambda p: _rel_posix(p, work_root))
    return result


# ---------------------------------------------------------------------------
# JS/TS lexical sanitizer (comments, templates, regexes, string table)
# ---------------------------------------------------------------------------


def _iter_out_chars_rev(out: list[str]) -> Iterator[str]:
    """Yield characters from sanitized output chunks in reverse order."""
    for chunk in reversed(out):
        yield from reversed(chunk)


def _read_prev_ident(it: Iterator[str], first_ch: str) -> tuple[str, str]:
    """Collect a reverse identifier starting with first_ch; returns (word, char_before)."""
    chars = [first_ch]
    prev_ch = ""
    for ch in it:
        if ch.isalnum() or ch in "_$":
            chars.append(ch)
        else:
            prev_ch = ch
            break
    return "".join(reversed(chars)), prev_ch


def _paren_preceded_by_control_keyword(it: Iterator[str]) -> bool:
    """Return True if a closing ')' balances to '(' preceded by if/while/for/with."""
    depth = 1
    for ch in it:
        if ch == ")":
            depth += 1
        elif ch == "(":
            depth -= 1
            if depth == 0:
                break
    if depth != 0:
        return False
    first_before = ""
    for ch in it:
        if not ch.isspace():
            first_before = ch
            break
    if not first_before or not (first_before.isalnum() or first_before in "_$"):
        return False
    word, prev_ch = _read_prev_ident(it, first_before)
    return prev_ch != "." and word in _JS_REGEX_PAREN_KEYWORDS


def _prev_token_allows_regex(out: list[str]) -> bool:
    """Heuristic check whether a '/' at current output position starts a regex."""
    it = _iter_out_chars_rev(out)
    last_ch = ""
    for ch in it:
        if not ch.isspace():
            last_ch = ch
            break
    if not last_ch:
        return True
    if last_ch == "<":
        return False
    if last_ch == ">":
        return next(it, "") == "="
    if last_ch == ")":
        return _paren_preceded_by_control_keyword(it)
    if last_ch in ("+", "-"):
        return next(it, "") != last_ch
    if last_ch in _JS_REGEX_PRECEDING_CHARS:
        return True
    if last_ch.isalnum() or last_ch in "_$":
        word, prev_ch = _read_prev_ident(it, last_ch)
        return prev_ch != "." and word in _JS_REGEX_PRECEDING_WORDS
    return False


def _consume_regex_literal(source: str, start: int) -> int | None:
    """Consume a JS regex literal /.../flags on a single line if valid."""
    i = start + 1
    n = len(source)
    in_class = False
    while i < n:
        ch = source[i]
        if ch == "\n":
            return None
        if ch == "\\":
            i += 2
            continue
        if ch == "[":
            in_class = True
        elif ch == "]":
            in_class = False
        elif ch == "/" and not in_class:
            i += 1
            while i < n and source[i].isalpha():
                i += 1
            return i
        i += 1
    return None


def _consume_template_expr(
    source: str, start: int, max_depth: int = MAX_NESTING_DEPTH
) -> tuple[int, int]:
    """Consume balanced ${...} expression inside a JS template literal."""
    i = start
    n = len(source)
    depth = 1
    newlines = 0
    while i < n and depth > 0:
        ch = source[i]
        if ch == "\n":
            newlines += 1
            i += 1
        elif ch == "{":
            depth += 1
            i += 1
        elif ch == "}":
            depth -= 1
            i += 1
        elif ch == "`":
            if max_depth > 0:
                i, nl = _consume_template_literal(source, i, max_depth - 1)
                newlines += nl
            else:
                i += 1
        elif ch in ("'", '"'):
            i, nl = _consume_quoted_raw(source, i, ch)
            newlines += nl
        elif ch == "/" and i + 1 < n and source[i + 1] == "/":
            nl_idx = source.find("\n", i + 2)
            i = n if nl_idx == -1 else nl_idx
        elif ch == "/" and i + 1 < n and source[i + 1] == "*":
            end_idx = source.find("*/", i + 2)
            if end_idx == -1:
                return n, newlines + source[i:].count("\n")
            newlines += source[i : end_idx + 2].count("\n")
            i = end_idx + 2
        else:
            i += 1
    return i, newlines


def _consume_template_literal(
    source: str, start: int, max_depth: int = MAX_NESTING_DEPTH
) -> tuple[int, int]:
    """Consume a JS template literal starting at backtick, preserving newlines."""
    i = start + 1
    n = len(source)
    newlines = 0
    while i < n:
        ch = source[i]
        if ch == "\\":
            if i + 1 < n and source[i + 1] == "\n":
                newlines += 1
            i += 2
        elif ch == "`":
            return i + 1, newlines
        elif ch == "\n":
            newlines += 1
            i += 1
        elif ch == "$" and i + 1 < n and source[i + 1] == "{":
            if max_depth > 0:
                i, nl = _consume_template_expr(source, i + 2, max_depth - 1)
                newlines += nl
            else:
                i += 2
        else:
            i += 1
    return n, newlines


def _consume_quoted_raw(source: str, start: int, quote: str) -> tuple[int, int]:
    """Consume a single- or double-quoted JS string; returns (end, newlines)."""
    i = start + 1
    n = len(source)
    newlines = 0
    while i < n:
        ch = source[i]
        if ch == "\\":
            if i + 1 < n and source[i + 1] == "\n":
                newlines += 1
            i += 2
            continue
        if ch == quote:
            return i + 1, newlines
        if ch == "\n":
            return start + 1, 0
        i += 1
    return start + 1, 0


def _unescape_js_string(raw_inner: str) -> str:
    if "\\" not in raw_inner:
        return raw_inner
    return re.sub(
        r"\\(\r?\n|.)",
        lambda m: "" if "\n" in m.group(1) else m.group(1),
        raw_inner,
    )


def _sanitize_js_source(source: str) -> tuple[str, list[str]]:
    """Strip comments/templates/regexes and mask quoted strings into a table."""
    out: list[str] = []
    str_table: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            nl_idx = source.find("\n", i + 2)
            out.append(" ")
            i = n if nl_idx == -1 else nl_idx
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end_idx = source.find("*/", i + 2)
            if end_idx == -1:
                out.append("\n" * source[i:].count("\n"))
                break
            nl_count = source[i : end_idx + 2].count("\n")
            out.append("\n" * nl_count if nl_count else " ")
            i = end_idx + 2
            continue
        if ch == "`":
            end_idx, nl_count = _consume_template_literal(source, i)
            out.append('""' + ("\n" * nl_count))
            i = end_idx
            continue
        if ch in ("'", '"'):
            end_idx, nl_count = _consume_quoted_raw(source, i, ch)
            if end_idx > i + 1:
                inner = _unescape_js_string(source[i + 1 : end_idx - 1])
                idx = len(str_table)
                str_table.append(inner)
                out.append(f'"__STR_{idx}__"' + ("\n" * nl_count))
                i = end_idx
                continue
            out.append(ch)
            i += 1
            continue
        if ch == "/" and _prev_token_allows_regex(out):
            end_idx = _consume_regex_literal(source, i)
            if end_idx is not None:
                out.append(" /__RE__/ ")
                i = end_idx
                continue
        out.append(ch)
        i += 1
    return "".join(out), str_table


def _resolve_str_token(token: str, str_table: list[str]) -> str | None:
    match = _JS_STR_TOKEN_RE.match(token.strip())
    if not match:
        return None
    idx = int(match.group(1))
    return str_table[idx] if 0 <= idx < len(str_table) else None


def _resolve_ident_or_str(token: str, str_table: list[str]) -> str:
    resolved = _resolve_str_token(token, str_table)
    return resolved if resolved is not None else token.strip()


# ---------------------------------------------------------------------------
# JS/TS delimiter & destructuring helpers
# ---------------------------------------------------------------------------


def _find_matching_delim(
    text: str, open_pos: int, open_ch: str, close_ch: str
) -> int:
    depth = 0
    for i in range(open_pos, len(text)):
        ch = text[i]
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
    return -1


def _find_matching_open_backward(
    text: str, close_pos: int, open_ch: str, close_ch: str
) -> int:
    depth = 0
    for i in range(close_pos, -1, -1):
        ch = text[i]
        if ch == close_ch:
            depth += 1
        elif ch == open_ch:
            depth -= 1
            if depth == 0:
                return i
    return -1


def _split_top_level(text: str, sep: str = ",") -> list[str]:
    parts: list[str] = []
    start = 0
    d_brace = 0
    d_brack = 0
    d_paren = 0
    for i, ch in enumerate(text):
        if ch == "{":
            d_brace += 1
        elif ch == "}":
            d_brace = max(0, d_brace - 1)
        elif ch == "[":
            d_brack += 1
        elif ch == "]":
            d_brack = max(0, d_brack - 1)
        elif ch == "(":
            d_paren += 1
        elif ch == ")":
            d_paren = max(0, d_paren - 1)
        elif ch == sep and d_brace == 0 and d_brack == 0 and d_paren == 0:
            parts.append(text[start:i])
            start = i + 1
    parts.append(text[start:])
    return parts


def _strip_default_initializer(part: str) -> str:
    """Strip top-level '= defaultExpr' from a destructuring item."""
    d_brace = 0
    d_brack = 0
    d_paren = 0
    for i, ch in enumerate(part):
        if ch == "{":
            d_brace += 1
        elif ch == "}":
            d_brace = max(0, d_brace - 1)
        elif ch == "[":
            d_brack += 1
        elif ch == "]":
            d_brack = max(0, d_brack - 1)
        elif ch == "(":
            d_paren += 1
        elif ch == ")":
            d_paren = max(0, d_paren - 1)
        elif ch == "=" and d_brace == 0 and d_brack == 0 and d_paren == 0:
            return part[:i].strip()
    return part.strip()


def _extract_object_bindings(
    inner: str, max_depth: int = MAX_NESTING_DEPTH
) -> set[str]:
    if max_depth <= 0:
        return set()
    names: set[str] = set()
    for item in _split_top_level(inner):
        lhs = _strip_default_initializer(item)
        if not lhs:
            continue
        if lhs.startswith("..."):
            ident = lhs[3:].strip()
            if re.fullmatch(_JS_IDENT, ident):
                names.add(ident)
            continue
        colon_parts = _split_top_level(lhs, ":")
        if len(colon_parts) >= 2:
            rhs = _strip_default_initializer(":".join(colon_parts[1:]))
            names.update(_extract_destructuring_bindings(rhs, max_depth - 1))
        elif re.fullmatch(_JS_IDENT, lhs):
            names.add(lhs)
    return names


def _extract_destructuring_bindings(
    pattern: str, max_depth: int = MAX_NESTING_DEPTH
) -> set[str]:
    """Extract bound variable names from an object or array destructuring pattern."""
    if max_depth <= 0:
        return set()
    stripped = pattern.strip()
    if stripped.startswith("{") and stripped.endswith("}"):
        return _extract_object_bindings(stripped[1:-1], max_depth - 1)
    if stripped.startswith("[") and stripped.endswith("]"):
        names: set[str] = set()
        for item in _split_top_level(stripped[1:-1]):
            lhs = _strip_default_initializer(item)
            if lhs.startswith("..."):
                lhs = lhs[3:].strip()
            if lhs:
                names.update(_extract_destructuring_bindings(lhs, max_depth - 1))
        return names
    if re.fullmatch(_JS_IDENT, stripped):
        return {stripped}
    return set()


def _extract_cjs_destructured_keys(
    braced_body: str, str_table: list[str]
) -> list[str]:
    """Extract top-level property keys from `const { a, b: c, d = 1 } = require(...)`."""
    keys: list[str] = []
    for item in _split_top_level(braced_body):
        lhs = _strip_default_initializer(item)
        if not lhs or lhs.startswith(("...", "[")):
            continue
        key_raw = _split_top_level(lhs, ":")[0].strip()
        if not key_raw or key_raw.startswith("["):
            continue
        key = _resolve_ident_or_str(key_raw, str_table)
        if key:
            keys.append(key)
    return keys


# ---------------------------------------------------------------------------
# JS/TS specifier resolution
# ---------------------------------------------------------------------------


def _clean_js_specifier(spec: str) -> str:
    return re.split(r"[?#]", spec, maxsplit=1)[0].strip()


def _is_relative_js_specifier(spec: str) -> bool:
    cleaned = _clean_js_specifier(spec)
    return cleaned in (".", "..") or cleaned.startswith(("./", "../"))


def _is_non_code_asset(spec: str) -> bool:
    cleaned = _clean_js_specifier(spec)
    return Path(cleaned).suffix.lower() in NON_CODE_ASSET_EXTS


def _resolve_package_json_entry(pkg_dir: Path, work_root: Path) -> Path | None:
    pkg_json = pkg_dir / "package.json"
    if not pkg_json.is_file() or not _is_within_root(pkg_json, work_root):
        return None
    raw = _read_text_bounded(pkg_json)
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    for field in ("module", "main", "types"):
        entry = data.get(field)
        if not isinstance(entry, str) or not entry.strip():
            continue
        candidate = pkg_dir / entry.strip()
        if _is_within_root(candidate, work_root) and candidate.is_file():
            return candidate.resolve()
    return None


def _resolve_js_dir_entry(dir_path: Path, work_root: Path) -> Path | None:
    for try_ext in JS_RESOLVE_EXTS:
        idx_file = dir_path / f"index{try_ext}"
        if _is_within_root(idx_file, work_root) and idx_file.is_file():
            return idx_file.resolve()
    return _resolve_package_json_entry(dir_path, work_root)


def _try_resolve_js_candidate(
    candidate: Path, work_root: Path, dir_only: bool
) -> Path | None:
    if not _is_within_root(candidate, work_root):
        return None
    if dir_only:
        return _resolve_js_dir_entry(candidate, work_root) if candidate.is_dir() else None
    if candidate.is_file():
        return candidate.resolve()
    ext = candidate.suffix.lower()
    if ext in JS_EXT_REMAP:
        stem = candidate.with_suffix("")
        for alt_ext in JS_EXT_REMAP[ext]:
            alt = Path(f"{stem}{alt_ext}")
            if _is_within_root(alt, work_root) and alt.is_file():
                return alt.resolve()
    if not ext or not candidate.exists():
        for try_ext in JS_RESOLVE_EXTS:
            alt = Path(f"{candidate}{try_ext}")
            if _is_within_root(alt, work_root) and alt.is_file():
                return alt.resolve()
    if candidate.is_dir():
        return _resolve_js_dir_entry(candidate, work_root)
    return None


def _resolve_js_target(
    source_file: Path,
    specifier: str,
    work_root: Path,
) -> tuple[Path | None, bool]:
    """Resolve a relative JS/TS specifier. Returns (path_or_none, escaped_root)."""
    cleaned = _clean_js_specifier(specifier)
    dir_only = cleaned.endswith("/") or cleaned in (".", "..")
    base_candidate = source_file.parent / cleaned
    if not _is_within_root(base_candidate, work_root):
        return None, True
    return _try_resolve_js_candidate(base_candidate, work_root, dir_only), False


# ---------------------------------------------------------------------------
# JS/TS import & export extraction
# ---------------------------------------------------------------------------


def _parse_brace_import_items(
    braces_text: str,
    spec: str,
    stmt_type_only: bool,
    line: int,
    str_table: list[str],
) -> list[ImportRef]:
    refs: list[ImportRef] = []
    inner = braces_text.strip()[1:-1]
    for raw_item in _split_top_level(inner):
        item = raw_item.strip()
        if not item:
            continue
        item_type_only = stmt_type_only
        if re.match(r"^type\s+(?!as\b)", item):
            item_type_only = True
            item = re.sub(r"^type\s+", "", item, count=1).strip()
        parts = re.split(r"\s+as\s+", item, maxsplit=1)
        imported = _resolve_ident_or_str(parts[0], str_table)
        if not imported:
            continue
        is_default = imported == "default"
        refs.append(
            ImportRef(
                specifier=spec,
                symbol="default" if is_default else imported,
                is_default=is_default,
                is_type_only=item_type_only,
                is_namespace=False,
                is_side_effect=False,
                line=line,
            )
        )
    return refs


def _parse_js_import_clause(
    clause: str,
    spec: str,
    stmt_type_only: bool,
    line: int,
    str_table: list[str],
) -> list[ImportRef]:
    text = clause.strip()
    if text.startswith("*"):
        return [ImportRef(spec, "", False, stmt_type_only, True, False, line)]
    if text.startswith("{"):
        return _parse_brace_import_items(text, spec, stmt_type_only, line, str_table)
    if "," in text:
        head, tail = text.split(",", 1)
        refs: list[ImportRef] = []
        if head.strip():
            refs.append(
                ImportRef(spec, "default", True, stmt_type_only, False, False, line)
            )
        refs.extend(
            _parse_js_import_clause(tail, spec, stmt_type_only, line, str_table)
        )
        return refs
    return [ImportRef(spec, "default", True, stmt_type_only, False, False, line)]


def _try_extract_destructured_require_keys(
    masked: str, match_start: int, str_table: list[str]
) -> list[str]:
    pos = match_start - 1
    while pos >= 0 and masked[pos].isspace():
        pos -= 1
    if pos < 0 or masked[pos] != "=" or (pos > 0 and masked[pos - 1] == "="):
        return []
    pos -= 1
    while pos >= 0 and masked[pos].isspace():
        pos -= 1
    if pos < 0 or masked[pos] != "}":
        return []
    open_pos = _find_matching_open_backward(masked, pos, "{", "}")
    if open_pos == -1:
        return []
    prefix = masked[max(0, open_pos - 24) : open_pos]
    if not re.search(r"(?<![.\w$])(?:const|let|var)\s*$", prefix):
        return []
    return _extract_cjs_destructured_keys(masked[open_pos + 1 : pos], str_table)


def _extract_require_refs(
    masked: str, str_table: list[str], src_index: _SourceIndex
) -> list[ImportRef]:
    refs: list[ImportRef] = []
    for match in _JS_REQUIRE_RE.finditer(masked):
        spec = str_table[int(match.group("spec"))]
        if not _is_relative_js_specifier(spec) or _is_non_code_asset(spec):
            continue
        line = src_index.line_of(match.start())
        keys = _try_extract_destructured_require_keys(masked, match.start(), str_table)
        if keys:
            refs.extend(
                ImportRef(spec, key, False, False, False, False, line) for key in keys
            )
        else:
            refs.append(ImportRef(spec, "", False, False, True, False, line))
    return refs


def _extract_js_imports(source: str) -> list[ImportRef]:
    """Extract all relative JS/TS/CJS imports and re-export imports from source."""
    masked, str_table = _sanitize_js_source(source)
    src_index = _SourceIndex(masked)
    refs: list[ImportRef] = []

    for match in _JS_IMPORT_FROM_RE.finditer(masked):
        if src_index.depth_before(match.start()) != 0:
            continue
        spec = str_table[int(match.group("spec"))]
        if not _is_relative_js_specifier(spec) or _is_non_code_asset(spec):
            continue
        refs.extend(
            _parse_js_import_clause(
                match.group("clause"),
                spec,
                bool(match.group(1)),
                src_index.line_of(match.start()),
                str_table,
            )
        )

    for match in _JS_SIDE_EFFECT_IMPORT_RE.finditer(masked):
        if src_index.depth_before(match.start()) != 0:
            continue
        spec = str_table[int(match.group("spec"))]
        if _is_relative_js_specifier(spec) and not _is_non_code_asset(spec):
            refs.append(
                ImportRef(
                    spec, "", False, False, False, True, src_index.line_of(match.start())
                )
            )

    for match in _JS_EXPORT_LIST_RE.finditer(masked):
        if src_index.depth_before(match.start()) != 0 or match.group("spec") is None:
            continue
        spec = str_table[int(match.group("spec"))]
        if not _is_relative_js_specifier(spec) or _is_non_code_asset(spec):
            continue
        refs.extend(
            _parse_brace_import_items(
                match.group("braces"),
                spec,
                bool(match.group(1)),
                src_index.line_of(match.start()),
                str_table,
            )
        )

    for match in _JS_EXPORT_STAR_RE.finditer(masked):
        if src_index.depth_before(match.start()) != 0:
            continue
        spec = str_table[int(match.group("spec"))]
        if _is_relative_js_specifier(spec) and not _is_non_code_asset(spec):
            refs.append(
                ImportRef(
                    spec,
                    "",
                    False,
                    bool(match.group(1)),
                    True,
                    False,
                    src_index.line_of(match.start()),
                )
            )

    for match in _JS_DYNAMIC_IMPORT_RE.finditer(masked):
        spec = str_table[int(match.group("spec"))]
        if _is_relative_js_specifier(spec) and not _is_non_code_asset(spec):
            refs.append(
                ImportRef(
                    spec, "", False, False, True, False, src_index.line_of(match.start())
                )
            )

    refs.extend(_extract_require_refs(masked, str_table, src_index))
    return refs


def _is_ts_generic_start(masked: str, pos: int) -> bool:
    """Return True if '<' at pos can begin a TS generic parameter/argument list."""
    if pos <= 0:
        return False
    prev = masked[pos - 1]
    if prev.isalnum() or prev in "_$":
        return True
    before = masked[:pos].rstrip(" \t\r\n")
    if not before:
        return False
    if before[-1] == "=" and (len(before) < 2 or before[-2] not in ("=", "!", "<", ">")):
        return True
    return bool(re.search(r"(?<![.\w$])async$", before))


def _match_ts_generic_angle_end(masked: str, start: int) -> int:
    """If '<' at start opens a balanced TS generic list before '(' or '=>', return '>' pos."""
    if not _is_ts_generic_start(masked, start):
        return -1
    n = len(masked)
    d_angle = 1
    d_paren = d_brack = d_brace = 0
    j = start + 1
    while j < n and d_angle > 0:
        ch = masked[j]
        if ch == ";":
            return -1
        if ch == "(":
            d_paren += 1
        elif ch == ")":
            if d_paren == 0:
                return -1
            d_paren -= 1
        elif ch == "[":
            d_brack += 1
        elif ch == "]":
            if d_brack == 0:
                return -1
            d_brack -= 1
        elif ch == "{":
            d_brace += 1
        elif ch == "}":
            if d_brace == 0:
                return -1
            d_brace -= 1
        elif ch == "<":
            d_angle += 1
        elif ch == ">":
            if j > start and masked[j - 1] == "=":
                pass
            else:
                d_angle -= 1
                if d_angle == 0:
                    break
        elif ch == "\n" and d_paren == 0 and d_brack == 0 and d_brace == 0:
            rest = masked[j + 1 :].lstrip(" \t")
            word_m = re.match(r"[A-Za-z_$][\w$]*", rest)
            if word_m and word_m.group(0) in _JS_STATEMENT_STARTERS:
                return -1
        j += 1
    if d_angle != 0 or j >= n:
        return -1
    after = masked[j + 1 :].lstrip(" \t\r\n")
    if after.startswith(("(", "=>")):
        return j
    return -1


def _skip_var_initializer(masked: str, pos: int) -> tuple[int, bool]:
    """Advance past a JS/TS variable type annotation & initializer at depth 0."""
    n = len(masked)
    d_paren = d_brack = d_brace = d_angle = 0
    seen_eq = False
    while pos < n:
        ch = masked[pos]
        if ch == "(":
            d_paren += 1
        elif ch == ")":
            d_paren = max(0, d_paren - 1)
        elif ch == "[":
            d_brack += 1
        elif ch == "]":
            d_brack = max(0, d_brack - 1)
        elif ch == "{":
            d_brace += 1
        elif ch == "}":
            d_brace = max(0, d_brace - 1)
        elif not seen_eq and ch == "<":
            d_angle += 1
        elif not seen_eq and ch == ">":
            if pos == 0 or masked[pos - 1] != "=":
                d_angle = max(0, d_angle - 1)
        elif d_paren == 0 and d_brack == 0 and d_brace == 0 and d_angle == 0:
            if seen_eq and ch == "<":
                gen_end = _match_ts_generic_angle_end(masked, pos)
                if gen_end != -1:
                    pos = gen_end + 1
                    continue
            elif ch == "=" and (pos + 1 >= n or masked[pos + 1] not in ("=", ">")):
                seen_eq = True
            elif ch == ";":
                return pos + 1, False
            elif ch == ",":
                return pos + 1, True
            elif ch == "\n":
                rest = masked[pos + 1 :].lstrip(" \t")
                word_m = re.match(r"[A-Za-z_$][\w$]*", rest)
                if word_m and word_m.group(0) in _JS_STATEMENT_STARTERS:
                    return pos + 1, False
        pos += 1
    return n, False


def _extract_var_export_names(masked: str, start_pos: int) -> set[str]:
    """Extract all exported names from `export [declare] (const|let|var) ...`."""
    names: set[str] = set()
    pos = start_pos
    n = len(masked)
    while pos < n:
        while pos < n and masked[pos].isspace():
            pos += 1
        if pos >= n:
            break
        if masked[pos] in ("{", "["):
            close_ch = "}" if masked[pos] == "{" else "]"
            end = _find_matching_delim(masked, pos, masked[pos], close_ch)
            if end == -1:
                break
            names.update(_extract_destructuring_bindings(masked[pos : end + 1]))
            pos = end + 1
        else:
            id_m = re.match(_JS_IDENT, masked[pos:])
            if not id_m:
                break
            names.add(id_m.group(0))
            pos += id_m.end()
        pos, has_more = _skip_var_initializer(masked, pos)
        if not has_more:
            break
    return names


def _extract_cjs_object_literal_keys(
    body: str, str_table: list[str]
) -> tuple[set[str], bool]:
    """Extract keys from `module.exports = { ... }`. Returns (keys, has_unknown)."""
    keys: set[str] = set()
    has_unknown = False
    for raw_item in _split_top_level(body):
        item = raw_item.strip()
        if not item:
            continue
        if item.startswith(("...", "[")):
            has_unknown = True
            continue
        str_m = re.match(r'^"__STR_(\d+)__"\s*(?:\(|:)', item)
        if str_m:
            keys.add(str_table[int(str_m.group(1))])
            continue
        key_m = re.match(
            rf"^(?:(?:async\s+)?(?:\*\s*)?|(?:get|set)\s+)?(?P<k>{_JS_IDENT})\s*(?:\(|:|$)",
            item,
        )
        if key_m:
            keys.add(key_m.group("k"))
        else:
            has_unknown = True
    return keys, has_unknown


def _collect_cjs_exports(
    masked: str, str_table: list[str], named: set[str]
) -> tuple[bool, bool]:
    """Collect CommonJS exports from masked JS source. Returns (has_default, has_unknown)."""
    has_default = False
    has_unknown = False
    for match in _JS_CJS_MODULE_EXPORTS_RE.finditer(masked):
        has_default = True
        pos = match.end()
        while pos < len(masked) and masked[pos].isspace():
            pos += 1
        if re.match(r"exports\s*=(?!=)", masked[pos:]):
            pos += masked[pos:].find("=") + 1
            while pos < len(masked) and masked[pos].isspace():
                pos += 1
        if pos < len(masked) and masked[pos] == "{":
            end = _find_matching_delim(masked, pos, "{", "}")
            if end != -1:
                obj_keys, obj_unknown = _extract_cjs_object_literal_keys(
                    masked[pos + 1 : end], str_table
                )
                named.update(obj_keys)
                has_unknown = has_unknown or obj_unknown
                continue
        has_unknown = True

    for match in _JS_CJS_PROP_EXPORT_RE.finditer(masked):
        named.add(match.group("name"))
        has_default = True
    for match in _JS_CJS_BRACKET_STR_RE.finditer(masked):
        named.add(str_table[int(match.group("idx"))])
        has_default = True
    for match in _JS_CJS_DEFINE_PROP_RE.finditer(masked):
        named.add(str_table[int(match.group("idx"))])
        has_default = True
    if _JS_CJS_BRACKET_DYN_RE.search(masked) or _JS_CJS_OBJECT_ASSIGN_RE.search(masked):
        has_default = True
        has_unknown = True
    return has_default, has_unknown


def _collect_export_list_items(
    match: re.Match[str],
    str_table: list[str],
    named: set[str],
    named_reexports: list[tuple[str, str, str, bool]],
) -> bool:
    """Process one `export [type] { ... } [from '...']` match; returns True if default."""
    has_default = False
    spec_idx = match.group("spec")
    spec = str_table[int(spec_idx)] if spec_idx is not None else None
    stmt_type = bool(match.group(1))
    for raw_item in _split_top_level(match.group("braces")[1:-1]):
        item = raw_item.strip()
        if not item:
            continue
        item_type = stmt_type
        if re.match(r"^type\s+(?!as\b)", item):
            item_type = True
            item = re.sub(r"^type\s+", "", item, count=1).strip()
        parts = re.split(r"\s+as\s+", item, maxsplit=1)
        local_name = _resolve_ident_or_str(parts[0], str_table)
        exported_name = (
            _resolve_ident_or_str(parts[1], str_table)
            if len(parts) == 2
            else local_name
        )
        if not exported_name:
            continue
        if spec is not None:
            named_reexports.append((spec, local_name, exported_name, item_type))
        elif exported_name == "default":
            has_default = True
        else:
            named.add(exported_name)
    return has_default


def _parse_js_raw_exports(source: str, is_ts: bool) -> _RawJsExports:
    """Parse local ESM and CJS exports from a JS/TS file."""
    masked, str_table = _sanitize_js_source(source)
    src_index = _SourceIndex(masked)
    named: set[str] = set()
    has_default = False
    has_unknown = False
    star_reexports: list[str] = []
    named_reexports: list[tuple[str, str, str, bool]] = []

    for match in _JS_EXPORT_DEFAULT_RE.finditer(masked):
        if src_index.depth_before(match.start()) == 0:
            has_default = True
    for match in _JS_EXPORT_EQ_RE.finditer(masked):
        if src_index.depth_before(match.start()) == 0:
            has_default = True
            has_unknown = True
    for match in _JS_EXPORT_DECL_RE.finditer(masked):
        if src_index.depth_before(match.start()) == 0:
            named.add(match.group("name"))
    for match in _JS_EXPORT_VAR_RE.finditer(masked):
        if src_index.depth_before(match.start()) == 0:
            named.update(_extract_var_export_names(masked, match.end()))
    for match in _JS_EXPORT_LIST_RE.finditer(masked):
        if src_index.depth_before(match.start()) == 0 and _collect_export_list_items(
            match, str_table, named, named_reexports
        ):
            has_default = True
    for match in _JS_EXPORT_STAR_RE.finditer(masked):
        if src_index.depth_before(match.start()) != 0:
            continue
        spec = str_table[int(match.group("spec"))]
        alias = match.group("alias")
        if alias:
            named.add(_resolve_ident_or_str(alias, str_table))
        else:
            star_reexports.append(spec)

    cjs_default, cjs_unknown = _collect_cjs_exports(masked, str_table, named)
    return _RawJsExports(
        named=frozenset(named),
        has_default=has_default or cjs_default,
        has_wildcard_unknown=has_unknown or cjs_unknown,
        star_reexports=tuple(star_reexports),
        named_reexports=tuple(named_reexports),
        is_ts=is_ts,
    )


def _is_ts_file(path: Path) -> bool:
    name = path.name.lower()
    return (
        name.endswith((".d.ts", ".d.mts", ".d.cts"))
        or path.suffix.lower() in TS_SOURCE_EXTS
    )


def _is_named_reexport_valid(
    target_file: Path,
    spec: str,
    local_name: str,
    item_type: bool,
    work_root: Path,
    cache: dict[Path, ModuleExports],
    visiting: set[Path],
    depth: int,
) -> tuple[bool, bool]:
    if not _is_relative_js_specifier(spec) or _is_non_code_asset(spec):
        return True, False
    sub_target, escaped = _resolve_js_target(target_file, spec, work_root)
    if escaped or sub_target is None:
        return True, False
    sub_exp, sub_cycle = _resolve_js_exports_inner(
        sub_target, work_root, cache, visiting, depth + 1
    )
    if sub_cycle or sub_exp.has_wildcard_unknown or (item_type and not sub_exp.is_ts):
        return True, sub_cycle
    if local_name == "default":
        return sub_exp.has_default, False
    return local_name in sub_exp.named, False


def _resolve_js_exports_inner(
    target_file: Path,
    work_root: Path,
    cache: dict[Path, ModuleExports],
    visiting: set[Path],
    depth: int = 0,
) -> tuple[ModuleExports, bool]:
    """Resolve JS/TS exports and return (exports, hit_cycle) without poisoning cache."""
    if target_file in cache:
        return cache[target_file], False
    if target_file.suffix.lower() == ".json":
        res = ModuleExports(frozenset(), True, True, False)
        cache[target_file] = res
        return res, False
    if target_file in visiting or depth > MAX_REEXPORT_DEPTH:
        return ModuleExports(frozenset(), False, False, _is_ts_file(target_file)), True

    content = _read_text_bounded(target_file)
    if content is None:
        return ModuleExports(frozenset(), False, True, _is_ts_file(target_file)), False

    visiting.add(target_file)
    try:
        raw = _parse_js_raw_exports(content, _is_ts_file(target_file))
        named = set(raw.named)
        has_default = raw.has_default
        has_unknown = raw.has_wildcard_unknown
        hit_cycle = False

        for spec in raw.star_reexports:
            if not _is_relative_js_specifier(spec):
                has_unknown = True
                continue
            sub_target, escaped = _resolve_js_target(target_file, spec, work_root)
            if escaped or sub_target is None:
                continue
            sub_exp, sub_cycle = _resolve_js_exports_inner(
                sub_target, work_root, cache, visiting, depth + 1
            )
            hit_cycle = hit_cycle or sub_cycle
            named.update(sub_exp.named)
            has_unknown = has_unknown or sub_exp.has_wildcard_unknown

        for spec, local_name, exported_name, item_type in raw.named_reexports:
            valid, sub_cycle = _is_named_reexport_valid(
                target_file, spec, local_name, item_type, work_root, cache, visiting, depth
            )
            hit_cycle = hit_cycle or sub_cycle
            if not valid:
                continue
            if exported_name == "default":
                has_default = True
            else:
                named.add(exported_name)

        result = ModuleExports(frozenset(named), has_default, has_unknown, raw.is_ts)
        if not hit_cycle:
            cache[target_file] = result
        return result, hit_cycle
    finally:
        visiting.discard(target_file)


def _resolve_js_exports(
    target_file: Path,
    work_root: Path,
    cache: dict[Path, ModuleExports],
    visiting: set[Path],
    depth: int = 0,
) -> ModuleExports:
    """Resolve full JS/TS exports of target_file, following star/named re-exports."""
    result, _ = _resolve_js_exports_inner(
        target_file, work_root, cache, visiting, depth
    )
    return result


def _check_js_file(
    source_file: Path,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    content = _read_text_bounded(source_file)
    if content is None:
        return []
    src_rel = _rel_posix(source_file, work_root)
    lang = "ts" if _is_ts_file(source_file) else "js"
    issues: list[ContractIssue] = []
    missing_reported: set[tuple[str, int]] = set()

    for ref in _extract_js_imports(content):
        target, escaped = _resolve_js_target(source_file, ref.specifier, work_root)
        if escaped:
            continue
        if target is None:
            key = (ref.specifier, ref.line)
            if key not in missing_reported:
                missing_reported.add(key)
                issues.append(
                    ContractIssue(
                        kind="missing_target",
                        language=lang,
                        source=src_rel,
                        target=ref.specifier,
                        specifier=ref.specifier,
                        symbol="",
                        line=ref.line,
                        message=(
                            f"Target module not found for relative import '{ref.specifier}'"
                        ),
                    )
                )
            continue

        if ref.is_namespace or ref.is_side_effect:
            continue
        exports = _resolve_js_exports(target, work_root, export_cache, set())
        if exports.has_wildcard_unknown or (ref.is_type_only and not exports.is_ts):
            continue

        target_rel = _rel_posix(target, work_root)
        if ref.is_default and not exports.has_default:
            issues.append(
                ContractIssue(
                    kind="missing_default_export",
                    language=lang,
                    source=src_rel,
                    target=target_rel,
                    specifier=ref.specifier,
                    symbol="default",
                    line=ref.line,
                    message=(
                        f"Missing default export in '{target_rel}' "
                        f"(imported from '{ref.specifier}')"
                    ),
                )
            )
        elif not ref.is_default and ref.symbol and ref.symbol not in exports.named:
            issues.append(
                ContractIssue(
                    kind="missing_export",
                    language=lang,
                    source=src_rel,
                    target=target_rel,
                    specifier=ref.specifier,
                    symbol=ref.symbol,
                    line=ref.line,
                    message=(
                        f"Missing export '{ref.symbol}' in '{target_rel}' "
                        f"(imported from '{ref.specifier}')"
                    ),
                )
            )
    return issues


# ---------------------------------------------------------------------------
# Python AST import & export analyzer
# ---------------------------------------------------------------------------


def _is_import_guard_handler(handler: ast.ExceptHandler) -> bool:
    """Return True if an except handler catches ImportError/ModuleNotFoundError."""
    if handler.type is None:
        return True
    guarded = {"ImportError", "ModuleNotFoundError", "Exception", "BaseException"}
    if isinstance(handler.type, ast.Name):
        return handler.type.id in guarded
    if isinstance(handler.type, ast.Tuple):
        return any(
            isinstance(elt, ast.Name) and elt.id in guarded
            for elt in handler.type.elts
        )
    return False


def _iter_checked_py_imports(
    stmts: list[ast.stmt],
) -> list[ast.ImportFrom | ast.Import]:
    """Collect Python imports, skipping optional try/except ImportError bodies."""
    found: list[ast.ImportFrom | ast.Import] = []
    try_star_cls = getattr(ast, "TryStar", ())
    match_cls = getattr(ast, "Match", ())

    for node in stmts:
        if isinstance(node, (ast.ImportFrom, ast.Import)):
            found.append(node)
        elif isinstance(node, ast.Try) or (
            try_star_cls and isinstance(node, try_star_cls)
        ):
            if not any(_is_import_guard_handler(h) for h in node.handlers):
                found.extend(_iter_checked_py_imports(node.body))
            for handler in node.handlers:
                found.extend(_iter_checked_py_imports(handler.body))
            found.extend(_iter_checked_py_imports(node.orelse))
            found.extend(_iter_checked_py_imports(node.finalbody))
        elif isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.While)):
            found.extend(_iter_checked_py_imports(node.body))
            found.extend(_iter_checked_py_imports(node.orelse))
        elif isinstance(
            node,
            (ast.With, ast.AsyncWith, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef),
        ):
            found.extend(_iter_checked_py_imports(node.body))
        elif match_cls and isinstance(node, match_cls):
            for case in node.cases:
                found.extend(_iter_checked_py_imports(case.body))
    return found


def _has_py_submodule(pkg_dir: Path, name: str, work_root: Path) -> bool:
    """Return True if pkg_dir contains a submodule, subpackage, or compiled ext."""
    if not pkg_dir.is_dir() or not _is_within_root(pkg_dir, work_root):
        return False
    for ext in (".py", *PY_COMPILED_EXTS):
        cand = pkg_dir / f"{name}{ext}"
        if _is_within_root(cand, work_root) and cand.is_file():
            return True
    sub_dir = pkg_dir / name
    if not (_is_within_root(sub_dir, work_root) and sub_dir.is_dir()):
        return False
    if (sub_dir / "__init__.py").is_file() or (sub_dir / "__init__.pyi").is_file():
        return True
    try:
        return any(
            child.suffix in (".py", *PY_COMPILED_EXTS)
            for child in sub_dir.iterdir()
            if child.is_file()
        )
    except OSError:
        return False


def _resolve_py_dotted_in_base(
    base_dir: Path, dotted: str, work_root: Path
) -> tuple[Path | None, bool]:
    """Resolve dotted module path under base_dir. Returns (path, is_compiled)."""
    parts = [p for p in dotted.split(".") if p]
    if not parts:
        return None, False
    target_base = base_dir.joinpath(*parts)
    if not _is_within_root(target_base, work_root):
        return None, False
    py_file = target_base.with_suffix(".py")
    if _is_within_root(py_file, work_root) and py_file.is_file():
        return py_file.resolve(), False
    for ext in PY_COMPILED_EXTS:
        compiled = target_base.with_suffix(ext)
        if _is_within_root(compiled, work_root) and compiled.is_file():
            return compiled.resolve(), True
    if target_base.is_dir():
        init_py = target_base / "__init__.py"
        if init_py.is_file():
            return init_py.resolve(), False
        init_pyi = target_base / "__init__.pyi"
        if init_pyi.is_file():
            return init_pyi.resolve(), True
        return target_base.resolve(), False
    return None, False


def _collect_target_names(target: ast.expr, names: set[str]) -> None:
    if isinstance(target, ast.Name):
        names.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            _collect_target_names(elt, names)
    elif isinstance(target, ast.Starred):
        _collect_target_names(target.value, names)


def _extract_string_list_elements(expr: ast.expr) -> set[str]:
    if not isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
        return set()
    return {
        elt.value
        for elt in expr.elts
        if isinstance(elt, ast.Constant) and isinstance(elt.value, str)
    }


def _detect_py_dynamic_mutation(node: ast.AST) -> bool:
    """Detect globals()[...] / globals().update(...) / dynamic code execution at module scope."""
    for sub in ast.walk(node):
        if isinstance(sub, ast.Call):
            if isinstance(sub.func, ast.Name) and sub.func.id in ("exec", "setattr"):
                return True
            if (
                isinstance(sub.func, ast.Attribute)
                and sub.func.attr == "update"
                and isinstance(sub.func.value, ast.Call)
                and isinstance(sub.func.value.func, ast.Name)
                and sub.func.value.func.id == "globals"
            ):
                return True
        elif (
            isinstance(sub, ast.Subscript)
            and isinstance(sub.value, ast.Call)
            and isinstance(sub.value.func, ast.Name)
            and sub.value.func.id == "globals"
        ):
            return True
    return False


def _walk_py_compound_stmt(
    node: ast.stmt,
    named: set[str],
    all_names: set[str],
    star_imports: list[tuple[int, str | None]],
) -> bool:
    """Walk compound control-flow blocks at module scope for exported bindings."""
    has_unknown = False
    try_star_cls = getattr(ast, "TryStar", ())
    match_cls = getattr(ast, "Match", ())

    if isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.While)):
        if isinstance(node, (ast.For, ast.AsyncFor)):
            _collect_target_names(node.target, named)
        has_unknown = _walk_py_module_stmts(node.body, named, all_names, star_imports)
        return _walk_py_module_stmts(node.orelse, named, all_names, star_imports) or has_unknown

    if isinstance(node, ast.Try) or (try_star_cls and isinstance(node, try_star_cls)):
        for branch in (node.body, node.orelse, node.finalbody):
            has_unknown = (
                _walk_py_module_stmts(branch, named, all_names, star_imports)
                or has_unknown
            )
        for handler in node.handlers:
            if handler.name:
                named.add(handler.name)
            has_unknown = (
                _walk_py_module_stmts(handler.body, named, all_names, star_imports)
                or has_unknown
            )
        return has_unknown

    if isinstance(node, (ast.With, ast.AsyncWith)):
        for item in node.items:
            if item.optional_vars is not None:
                _collect_target_names(item.optional_vars, named)
        return _walk_py_module_stmts(node.body, named, all_names, star_imports)

    if match_cls and isinstance(node, match_cls):
        for case in node.cases:
            has_unknown = (
                _walk_py_module_stmts(case.body, named, all_names, star_imports)
                or has_unknown
            )
    return has_unknown


def _walk_py_module_stmts(
    stmts: list[ast.stmt],
    named: set[str],
    all_names: set[str],
    star_imports: list[tuple[int, str | None]],
) -> bool:
    """Collect module-level Python bindings. Returns True if dynamic/unknown exports."""
    has_unknown = False
    type_alias_cls = getattr(ast, "TypeAlias", ())

    for node in stmts:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            named.add(node.name)
            has_unknown = has_unknown or (node.name == "__getattr__")
        elif isinstance(node, ast.ClassDef):
            named.add(node.name)
        elif type_alias_cls and isinstance(node, type_alias_cls):
            if isinstance(node.name, ast.Name):
                named.add(node.name.id)
        elif isinstance(node, ast.Assign):
            for tgt in node.targets:
                _collect_target_names(tgt, named)
                if isinstance(tgt, ast.Name) and tgt.id == "__all__":
                    all_names.update(_extract_string_list_elements(node.value))
            has_unknown = has_unknown or _detect_py_dynamic_mutation(node)
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
            _collect_target_names(node.target, named)
            if (
                isinstance(node.target, ast.Name)
                and node.target.id == "__all__"
                and node.value is not None
            ):
                all_names.update(_extract_string_list_elements(node.value))
        elif isinstance(node, ast.Import):
            for alias in node.names:
                named.add(alias.asname or alias.name.split(".", 1)[0])
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name == "*":
                    star_imports.append((node.level, node.module))
                else:
                    named.add(alias.asname or alias.name)
        elif isinstance(node, ast.Expr):
            has_unknown = has_unknown or _detect_py_dynamic_mutation(node.value)
            for sub in ast.walk(node.value):
                if isinstance(sub, ast.NamedExpr):
                    named.add(sub.target.id)
        else:
            has_unknown = (
                _walk_py_compound_stmt(node, named, all_names, star_imports)
                or has_unknown
            )
    return has_unknown


def _resolve_py_star_target(
    file_path: Path, level: int, module: str | None, work_root: Path
) -> Path | None:
    if level > 0:
        base = file_path.parent
        for _ in range(level - 1):
            base = base.parent
        if not _is_within_root(base, work_root):
            return None
        if module:
            target, is_compiled = _resolve_py_dotted_in_base(base, module, work_root)
            return None if is_compiled else target
        init_py = base / "__init__.py"
        return init_py.resolve() if init_py.is_file() else None
    if not module or module.split(".", 1)[0] in PY_STDLIB_NAMES:
        return None
    for base in (file_path.parent, work_root, work_root / "src"):
        if not base.is_dir():
            continue
        target, is_compiled = _resolve_py_dotted_in_base(base, module, work_root)
        if target is not None:
            return None if is_compiled else target
    return None


def _resolve_py_exports_inner(
    file_path: Path,
    work_root: Path,
    cache: dict[Path, ModuleExports],
    visiting: set[Path],
    depth: int = 0,
) -> tuple[ModuleExports, bool]:
    """Resolve local Python exports and return (exports, hit_cycle) without poisoning cache."""
    if file_path in cache:
        return cache[file_path], False
    if file_path.is_dir():
        res = ModuleExports(frozenset(), True, False, False)
        cache[file_path] = res
        return res, False
    if file_path in visiting or depth > MAX_REEXPORT_DEPTH:
        return ModuleExports(frozenset(), True, False, False), True

    content = _read_text_bounded(file_path)
    if content is None:
        return ModuleExports(frozenset(), True, True, False), False

    try:
        tree = ast.parse(content, filename=str(file_path))
    except (SyntaxError, ValueError):
        res = ModuleExports(frozenset(), True, True, False)
        cache[file_path] = res
        return res, False

    visiting.add(file_path)
    try:
        named: set[str] = set()
        all_names: set[str] = set()
        star_imports: list[tuple[int, str | None]] = []
        has_unknown = _walk_py_module_stmts(tree.body, named, all_names, star_imports)
        named.update(all_names)
        hit_cycle = False

        pyi_path = file_path.with_suffix(".pyi")
        if (
            pyi_path != file_path
            and pyi_path.is_file()
            and _is_within_root(pyi_path, work_root)
        ):
            pyi_exp, pyi_cycle = _resolve_py_exports_inner(
                pyi_path, work_root, cache, visiting, depth + 1
            )
            hit_cycle = hit_cycle or pyi_cycle
            named.update(pyi_exp.named)
            has_unknown = has_unknown or pyi_exp.has_wildcard_unknown

        for level, module in star_imports:
            sub_target = _resolve_py_star_target(file_path, level, module, work_root)
            if sub_target is None or not sub_target.is_file():
                has_unknown = True
                continue
            sub_exp, sub_cycle = _resolve_py_exports_inner(
                sub_target, work_root, cache, visiting, depth + 1
            )
            hit_cycle = hit_cycle or sub_cycle
            named.update(sub_exp.named)
            has_unknown = has_unknown or sub_exp.has_wildcard_unknown

        res = ModuleExports(frozenset(named), True, has_unknown, False)
        if not hit_cycle:
            cache[file_path] = res
        return res, hit_cycle
    finally:
        visiting.discard(file_path)


def _resolve_py_exports(
    file_path: Path,
    work_root: Path,
    cache: dict[Path, ModuleExports],
    visiting: set[Path],
    depth: int = 0,
) -> ModuleExports:
    """Resolve exported symbols of a local Python file via ast."""
    res, _ = _resolve_py_exports_inner(file_path, work_root, cache, visiting, depth)
    return res


def _py_local_search_bases(source_file: Path, work_root: Path) -> list[Path]:
    bases: list[Path] = []
    for cand in (source_file.parent, work_root, work_root / "src"):
        if cand.is_dir() and _is_within_root(cand, work_root):
            resolved = cand.resolve()
            if resolved not in bases:
                bases.append(resolved)
    return bases


def _check_py_imported_symbols(
    names: list[ast.alias],
    target: Path,
    src_rel: str,
    specifier: str,
    line: int,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    pkg_dir = (
        target
        if target.is_dir()
        else (target.parent if target.name == "__init__.py" else None)
    )
    exports = _resolve_py_exports(target, work_root, export_cache, set())
    if exports.has_wildcard_unknown:
        return []
    target_rel = _rel_posix(target, work_root)
    issues: list[ContractIssue] = []
    for alias in names:
        sym = alias.name
        if sym == "*" or sym in PY_MODULE_DUNDERS or sym in exports.named:
            continue
        if pkg_dir is not None and _has_py_submodule(pkg_dir, sym, work_root):
            continue
        issues.append(
            ContractIssue(
                kind="missing_export",
                language="python",
                source=src_rel,
                target=target_rel,
                specifier=specifier,
                symbol=sym,
                line=line,
                message=f"Missing symbol '{sym}' in '{target_rel}' (from '{specifier}')",
            )
        )
    return issues


def _check_py_dot_only_import(
    node: ast.ImportFrom,
    base_dir: Path,
    src_rel: str,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    dots = "." * node.level
    init_py = base_dir / "__init__.py"
    init_exports = (
        _resolve_py_exports(init_py.resolve(), work_root, export_cache, set())
        if init_py.is_file()
        else None
    )
    issues: list[ContractIssue] = []
    for alias in node.names:
        sym = alias.name
        if sym == "*" or sym in PY_MODULE_DUNDERS:
            continue
        if _has_py_submodule(base_dir, sym, work_root):
            continue
        if init_exports is not None:
            if init_exports.has_wildcard_unknown or sym in init_exports.named:
                continue
            target_rel = _rel_posix(init_py, work_root)
            issues.append(
                ContractIssue(
                    kind="missing_export",
                    language="python",
                    source=src_rel,
                    target=target_rel,
                    specifier=dots,
                    symbol=sym,
                    line=node.lineno,
                    message=(
                        f"Missing symbol or submodule '{sym}' in '{target_rel}' "
                        f"(from '{dots}')"
                    ),
                )
            )
        else:
            issues.append(
                ContractIssue(
                    kind="missing_target",
                    language="python",
                    source=src_rel,
                    target=f"{dots}{sym}",
                    specifier=dots,
                    symbol=sym,
                    line=node.lineno,
                    message=f"Relative module '{dots}{sym}' not found from '{src_rel}'",
                )
            )
    return issues


def _check_py_relative_import(
    node: ast.ImportFrom,
    source_file: Path,
    src_rel: str,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    base_dir = source_file.parent
    for _ in range(node.level - 1):
        base_dir = base_dir.parent
    if not _is_within_root(base_dir, work_root):
        return []
    if node.module is None:
        return _check_py_dot_only_import(
            node, base_dir, src_rel, work_root, export_cache
        )

    specifier = f"{'.' * node.level}{node.module}"
    target, is_compiled = _resolve_py_dotted_in_base(base_dir, node.module, work_root)
    if target is None:
        return [
            ContractIssue(
                kind="missing_target",
                language="python",
                source=src_rel,
                target=specifier,
                specifier=specifier,
                symbol="",
                line=node.lineno,
                message=f"Target Python module not found for relative import '{specifier}'",
            )
        ]
    if is_compiled:
        return []
    return _check_py_imported_symbols(
        node.names, target, src_rel, specifier, node.lineno, work_root, export_cache
    )


def _check_py_local_absolute_import(
    node: ast.ImportFrom,
    source_file: Path,
    src_rel: str,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    if not node.module:
        return []
    root_name = node.module.split(".", 1)[0]
    if root_name in PY_STDLIB_NAMES:
        return []

    resolved_target: Path | None = None
    is_compiled = False
    matched_root_base: Path | None = None
    for base in _py_local_search_bases(source_file, work_root):
        if not _has_py_submodule(base, root_name, work_root):
            continue
        matched_root_base = base
        resolved_target, is_compiled = _resolve_py_dotted_in_base(
            base, node.module, work_root
        )
        if resolved_target is not None:
            break

    if matched_root_base is None:
        return []
    if resolved_target is None:
        root_pkg_init = matched_root_base / root_name / "__init__.py"
        if not root_pkg_init.is_file():
            return []
        root_exp = _resolve_py_exports(
            root_pkg_init.resolve(), work_root, export_cache, set()
        )
        if root_exp.has_wildcard_unknown:
            return []
        return [
            ContractIssue(
                kind="missing_target",
                language="python",
                source=src_rel,
                target=node.module,
                specifier=node.module,
                symbol="",
                line=node.lineno,
                message=f"Local Python module '{node.module}' not found in workspace",
            )
        ]

    # Skip bare PEP 420 namespace directories for level=0 to avoid external collisions.
    if is_compiled or resolved_target.is_dir():
        return []
    return _check_py_imported_symbols(
        node.names,
        resolved_target,
        src_rel,
        node.module,
        node.lineno,
        work_root,
        export_cache,
    )


def _check_py_plain_import(
    node: ast.Import,
    source_file: Path,
    src_rel: str,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    issues: list[ContractIssue] = []
    for alias in node.names:
        if "." not in alias.name:
            continue
        root_name = alias.name.split(".", 1)[0]
        if root_name in PY_STDLIB_NAMES:
            continue
        for base in _py_local_search_bases(source_file, work_root):
            root_init = base / root_name / "__init__.py"
            if not root_init.is_file():
                continue
            target, _ = _resolve_py_dotted_in_base(base, alias.name, work_root)
            if target is not None:
                break
            root_exp = _resolve_py_exports(
                root_init.resolve(), work_root, export_cache, set()
            )
            if not root_exp.has_wildcard_unknown:
                issues.append(
                    ContractIssue(
                        kind="missing_target",
                        language="python",
                        source=src_rel,
                        target=alias.name,
                        specifier=alias.name,
                        symbol="",
                        line=node.lineno,
                        message=(
                            f"Local Python submodule '{alias.name}' "
                            f"not found in workspace"
                        ),
                    )
                )
            break
    return issues


def _check_python_file(
    source_file: Path,
    work_root: Path,
    export_cache: dict[Path, ModuleExports],
) -> list[ContractIssue]:
    content = _read_text_bounded(source_file)
    if content is None:
        return []
    try:
        tree = ast.parse(content, filename=str(source_file))
    except (SyntaxError, ValueError):
        return []

    src_rel = _rel_posix(source_file, work_root)
    issues: list[ContractIssue] = []
    for node in _iter_checked_py_imports(tree.body):
        if isinstance(node, ast.ImportFrom):
            if node.level > 0:
                issues.extend(
                    _check_py_relative_import(
                        node, source_file, src_rel, work_root, export_cache
                    )
                )
            else:
                issues.extend(
                    _check_py_local_absolute_import(
                        node, source_file, src_rel, work_root, export_cache
                    )
                )
        else:
            issues.extend(
                _check_py_plain_import(
                    node, source_file, src_rel, work_root, export_cache
                )
            )
    return issues


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def format_contract_drift_block(report: dict[str, object] | None) -> str:
    """Format a contract drift report as concise markdown for Lead Integrator/preflight."""
    if not report or not isinstance(report, dict):
        return ""
    raw_issues = report.get("issues")
    if not isinstance(raw_issues, list) or not raw_issues:
        return ""
    checked = int(report.get("checked_files", 0) or 0)
    drift_count = len(raw_issues)
    issue_word = "issue" if drift_count == 1 else "issues"
    file_word = "file" if checked == 1 else "files"
    lines = [
        (
            f"Cross-Module Contract Drift "
            f"({drift_count} {issue_word} across {checked} checked {file_word})"
        ),
        "Fix these cross-module import/export mismatches before final integration:",
    ]
    for item in raw_issues[:MAX_DISPLAY_ISSUES]:
        if not isinstance(item, dict):
            continue
        source = str(item.get("source", "?"))
        line = int(item.get("line", 0) or 0)
        target = str(item.get("target", "?"))
        kind = str(item.get("kind", "drift"))
        symbol = str(item.get("symbol", ""))
        specifier = str(item.get("specifier", ""))
        loc = f"`{source}:{line}`" if line > 0 else f"`{source}`"
        if kind == "missing_target":
            detail = f"target module not found (`{specifier or target}`)"
        elif kind == "missing_default_export":
            detail = f"missing default export in `{target}` (from `{specifier}`)"
        elif symbol:
            detail = f"missing export `{symbol}` in `{target}` (from `{specifier}`)"
        else:
            detail = str(item.get("message", "contract drift"))
        lines.append(f"- {loc} -> `{target}`: {detail}")
    remaining = drift_count - MAX_DISPLAY_ISSUES
    if remaining > 0:
        lines.append(f"- ... and {remaining} more contract drift issue(s) omitted.")
    return "\n".join(lines)


def check_cross_module_contracts(
    work_dir: str | Path,
    files_touched: Iterable[str | Path] | None,
) -> dict[str, object]:
    """Check cross-module JS/TS and Python import/export contracts across touched files."""
    empty_report: dict[str, object] = {
        "checked_files": 0,
        "drift_count": 0,
        "issues": [],
        "summary_md": "Cross-module contracts: 0 supported files checked.",
    }
    if not work_dir:
        return empty_report
    try:
        work_root = Path(work_dir).resolve()
    except (OSError, ValueError):
        return empty_report
    if not work_root.is_dir():
        return empty_report

    touched = _normalize_touched_files(work_root, files_touched)
    js_export_cache: dict[Path, ModuleExports] = {}
    py_export_cache: dict[Path, ModuleExports] = {}
    raw_issues: list[ContractIssue] = []

    for file_path in touched:
        if file_path.suffix.lower() == ".py":
            raw_issues.extend(_check_python_file(file_path, work_root, py_export_cache))
        else:
            raw_issues.extend(_check_js_file(file_path, work_root, js_export_cache))

    seen_keys: set[tuple[str, int, str, str, str]] = set()
    unique_issues: list[ContractIssue] = []
    for issue in sorted(
        raw_issues,
        key=lambda x: (x.source, x.line, x.target, x.symbol, x.kind),
    ):
        dedupe_key = (issue.source, issue.line, issue.target, issue.symbol, issue.kind)
        if dedupe_key not in seen_keys:
            seen_keys.add(dedupe_key)
            unique_issues.append(issue)

    issue_dicts = [issue.to_dict() for issue in unique_issues]
    checked_count = len(touched)
    drift_count = len(issue_dicts)
    report: dict[str, object] = {
        "checked_files": checked_count,
        "drift_count": drift_count,
        "issues": issue_dicts,
        "summary_md": "",
    }
    if drift_count > 0:
        report["summary_md"] = format_contract_drift_block(report)
    elif checked_count == 0:
        report["summary_md"] = "Cross-module contracts: 0 supported files checked."
    else:
        file_word = "file" if checked_count == 1 else "files"
        report["summary_md"] = (
            f"Cross-module contracts: 0 drift issues across {checked_count} checked {file_word}."
        )
    return report
