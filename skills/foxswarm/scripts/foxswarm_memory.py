"""
Pure-stdlib stack-aware memory token extraction and multi-signal lesson ranking
with near-duplicate suppression for FoxSwarm.

Standalone sibling module under `skills/foxswarm/scripts/` (zero third-party
dependencies, zero imports from `foxswarm_core.py`, works regardless of CWD).

Exports:
- extract_task_stack_tokens(raw_task, active_studios=None, files_touched=None) -> set[str]
- rank_memory_lessons(memory_blocks, raw_task, active_studios=None, files_touched=None, top_k=5) -> list[dict]
- format_ranked_memory_lessons(ranked_blocks, max_chars=5500) -> str
"""

from __future__ import annotations

import datetime
import difflib
import math
import os
import re
import unicodedata
from collections import Counter

__all__ = [
    "extract_task_stack_tokens",
    "format_ranked_memory_lessons",
    "rank_memory_lessons",
]

# ---------------------------------------------------------------------------
# SCORING WEIGHTS & TUNABLE DEFAULTS
# ---------------------------------------------------------------------------
_W_TF_OVERLAP = 0.48
_W_STUDIO_AFFINITY = 0.24
_W_RECENCY = 0.16
_W_RECURRENCE = 0.12
_PERMANENT_BOOST = 1.00

_RECENCY_HALF_LIFE_DAYS = 45.0
_DEFAULT_DEDUP_THRESHOLD = 0.68
_RECURRENCE_THRESHOLD = 0.62
_BM25_K1 = 1.2
_BM25_B = 0.5
_BM25_SATURATION_SCALE = 6.0

# ---------------------------------------------------------------------------
# STOPWORDS & STACK-AWARE TOKENIZATION VOCABULARIES
# ---------------------------------------------------------------------------
_STOPWORDS = frozenset({
    # English grammatical & low-signal filler words
    "about", "above", "after", "again", "against", "all", "also", "always",
    "and", "any", "are", "aren", "around", "because", "been", "before",
    "being", "below", "between", "both", "but", "can", "cannot", "could",
    "did", "didn", "does", "doesn", "doing", "done", "down", "during",
    "each", "else", "etc", "even", "ever", "every", "few", "for", "from",
    "further", "get", "gets", "got", "had", "has", "have", "having", "her",
    "here", "hers", "herself", "him", "himself", "his", "how", "into",
    "isn", "its", "itself", "just", "keep", "less", "let", "like", "made",
    "make", "many", "may", "might", "more", "most", "much", "must", "need",
    "needs", "never", "new", "none", "nor", "not", "now", "null", "off",
    "often", "old", "once", "one", "only", "onto", "other", "our", "ours",
    "out", "over", "own", "per", "really", "same", "see", "shall", "she",
    "should", "since", "some", "still", "such", "take", "than", "that",
    "the", "their", "theirs", "them", "themselves", "then", "there", "these",
    "they", "this", "those", "through", "too", "true", "false", "two",
    "under", "until", "upon", "use", "used", "using", "very", "via", "want",
    "wants", "was", "wasn", "way", "well", "were", "weren", "what", "when",
    "where", "whether", "which", "while", "who", "whom", "whose", "why",
    "will", "with", "within", "without", "won", "would", "yes", "yet",
    "you", "your", "yours",
    # French grammatical & low-signal filler words (accent-folded)
    "afin", "ainsi", "alors", "apres", "assez", "aucun", "aucune", "aussi",
    "autre", "autres", "aux", "avant", "avec", "avoir", "bien", "car",
    "ceci", "cela", "celle", "celles", "celui", "ces", "cet", "cette",
    "ceux", "chaque", "chez", "comme", "contre", "dans", "deja", "depuis",
    "des", "doit", "doivent", "donc", "dont", "elle", "elles", "encore",
    "entre", "est", "etait", "etant", "ete", "etre", "faire", "fait",
    "faut", "ici", "ils", "jamais", "jusque", "les", "leur", "leurs",
    "lors", "lui", "mais", "mal", "meme", "memes", "mes", "moins", "mon",
    "non", "nos", "notre", "nous", "oui", "par", "parce", "pas", "pendant",
    "peut", "peuvent", "plus", "plusieurs", "pour", "puis", "quand", "que",
    "quel", "quelle", "quelles", "quelque", "quelques", "quels", "qui",
    "quoi", "rien", "sans", "ses", "soit", "son", "sont", "sous", "sur",
    "tes", "ton", "toujours", "tous", "tout", "toute", "toutes", "tres",
    "une", "unes", "uns", "vers", "vos", "votre", "vous",
})

_SHORT_TECH_TOKENS = frozenset({
    "2d", "3d", "4k", "ai", "ar", "cd", "ci", "db", "gd", "gl", "go", "io",
    "ip", "js", "kv", "ml", "nt", "os", "py", "qa", "rs", "s3", "tf", "ts",
    "ui", "ux", "vr", "ws", "xr",
})

_IGNORED_PATH_SEGMENTS = frozenset({
    "app", "bin", "build", "desktop", "dist", "documents", "downloads",
    "gemini", "home", "lib", "libs", "node_modules", "obj", "out",
    "pkg", "pkgs", "project", "projects", "repo", "repos", "root",
    "scratch", "src", "target", "temp", "tmp", "user", "users",
    "var", "vendor", "work", "workspace", "workspaces",
})

_EXT_STACK_MAP: dict[str, tuple[str, ...]] = {
    ".py": ("python", "py"),
    ".pyi": ("python", "py"),
    ".ts": ("typescript", "ts", "javascript", "node"),
    ".tsx": ("typescript", "tsx", "react", "javascript", "frontend", "ui"),
    ".js": ("javascript", "js"),
    ".jsx": ("javascript", "jsx", "react", "frontend", "ui"),
    ".mjs": ("javascript", "mjs", "esm", "node"),
    ".cjs": ("javascript", "cjs", "node"),
    ".html": ("html", "web", "frontend", "dom"),
    ".htm": ("html", "web", "frontend", "dom"),
    ".css": ("css", "styling", "frontend", "ui"),
    ".scss": ("css", "scss", "styling", "frontend", "ui"),
    ".sass": ("css", "styling", "frontend", "ui"),
    ".less": ("css", "styling", "frontend", "ui"),
    ".vue": ("vue", "frontend", "ui", "javascript"),
    ".svelte": ("svelte", "frontend", "ui", "javascript"),
    ".gd": ("godot", "gdscript", "games"),
    ".gdshader": ("godot", "gdscript", "shader", "games"),
    ".tscn": ("godot", "games"),
    ".tres": ("godot", "games"),
    ".glsl": ("shader", "webgl", "gpu"),
    ".wgsl": ("shader", "webgpu", "gpu"),
    ".hlsl": ("shader", "gpu"),
    ".vert": ("shader", "webgl", "gpu"),
    ".frag": ("shader", "webgl", "gpu"),
    ".blend": ("blender", "3d"),
    ".glb": ("3d", "gltf", "webgl"),
    ".gltf": ("3d", "gltf", "webgl"),
    ".fbx": ("3d", "mesh"),
    ".obj": ("3d", "mesh"),
    ".scad": ("openscad", "3d", "cad"),
    ".stl": ("3d", "cad"),
    ".3mf": ("3d", "cad"),
    ".mp4": ("video", "mp4", "ffmpeg", "media"),
    ".mov": ("video", "ffmpeg", "media"),
    ".webm": ("video", "webm", "ffmpeg", "media"),
    ".mkv": ("video", "ffmpeg", "media"),
    ".wav": ("audio", "ffmpeg", "media"),
    ".mp3": ("audio", "ffmpeg", "media"),
    ".m4a": ("audio", "ffmpeg", "media"),
    ".ogg": ("audio", "media"),
    ".svg": ("svg", "visual", "vector"),
    ".png": ("png", "image", "visual"),
    ".webp": ("webp", "image", "visual"),
    ".jpg": ("image", "visual"),
    ".jpeg": ("image", "visual"),
    ".gif": ("gif", "animation", "visual"),
    ".sql": ("sql", "database"),
    ".json": ("json",),
    ".yml": ("yaml",),
    ".yaml": ("yaml",),
    ".toml": ("toml",),
    ".sh": ("shell", "bash"),
    ".bash": ("shell", "bash"),
    ".ps1": ("powershell", "windows", "shell"),
    ".go": ("go", "golang"),
    ".rs": ("rust", "cargo"),
    ".swift": ("swift", "ios"),
    ".kt": ("kotlin", "android"),
    ".kts": ("kotlin", "android"),
    ".cs": ("csharp", "dotnet"),
    ".c": ("cpp", "native"),
    ".h": ("cpp", "native"),
    ".cpp": ("cpp", "native"),
    ".cc": ("cpp", "native"),
    ".hpp": ("cpp", "native"),
    ".md": ("markdown", "docs"),
    ".mdx": ("markdown", "docs"),
}

_MANIFEST_STACK_MAP: dict[str, tuple[str, ...]] = {
    "package.json": ("node", "npm", "javascript"),
    "package-lock.json": ("node", "npm", "javascript"),
    "pnpm-lock.yaml": ("node", "pnpm", "javascript"),
    "yarn.lock": ("node", "yarn", "javascript"),
    "bun.lock": ("bun", "javascript"),
    "bun.lockb": ("bun", "javascript"),
    "tsconfig.json": ("typescript", "tsc"),
    "pyproject.toml": ("python", "pytest"),
    "requirements.txt": ("python", "pip"),
    "pytest.ini": ("python", "pytest"),
    "project.godot": ("godot", "gdscript", "games"),
    "manifest.json": ("manifest", "extension"),
    "dockerfile": ("docker", "container"),
    "docker-compose.yml": ("docker", "container"),
    "docker-compose.yaml": ("docker", "container"),
    "cargo.toml": ("rust", "cargo"),
    "go.mod": ("go", "golang"),
    "app.json": ("expo", "mobile"),
    "eas.json": ("expo", "eas", "mobile"),
}

_MANIFEST_PREFIX_STACK_MAP: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("next.config.", ("nextjs", "react", "web")),
    ("vite.config.", ("vite", "frontend", "web")),
    ("tailwind.config.", ("tailwind", "css", "ui")),
    ("remotion.config.", ("remotion", "video", "react")),
    ("hyperframes.config.", ("hyperframes", "video")),
    ("eslint.config.", ("eslint", "javascript")),
    ("playwright.config.", ("playwright", "web")),
    ("vitest.config.", ("vitest", "typescript")),
    ("jest.config.", ("jest", "javascript")),
)

_SPECIAL_PHRASE_ALIASES: tuple[tuple[re.Pattern[str], tuple[str, ...]], ...] = (
    (re.compile(r"(?<![a-z0-9])c\+\+(?![a-z0-9])"), ("cpp",)),
    (re.compile(r"(?<![a-z0-9])c#(?![a-z0-9])"), ("csharp",)),
    (re.compile(r"(?<![a-z0-9])next\.?js(?![a-z0-9])"), ("nextjs", "react")),
    (re.compile(r"(?<![a-z0-9])node\.?js(?![a-z0-9])"), ("node", "nodejs", "javascript")),
    (re.compile(r"(?<![a-z0-9])three\.?js(?![a-z0-9])"), ("threejs", "3d", "webgl")),
    (re.compile(r"(?<![a-z0-9])vue\.?js(?![a-z0-9])"), ("vue", "vuejs", "frontend")),
    (re.compile(r"(?<![a-z0-9])nuxt\.?js(?![a-z0-9])"), ("nuxt", "vue", "frontend")),
    (re.compile(r"(?<![a-z0-9])react[\s_-]+native(?![a-z0-9])"), ("react-native", "react", "mobile")),
    (re.compile(r"(?<![a-z0-9])framer[\s_-]+motion(?![a-z0-9])"), ("framer-motion", "animation")),
    (re.compile(r"(?<![a-z0-9])tailwind(?:css)?(?![a-z0-9])"), ("tailwind", "css")),
    (re.compile(r"(?<![a-z0-9])@react-three/fiber(?![a-z0-9])"), ("r3f", "threejs", "3d", "webgl")),
    (re.compile(r"(?<![a-z0-9])r3f(?![a-z0-9])"), ("r3f", "threejs", "3d", "webgl")),
    (re.compile(r"(?<![a-z0-9])(?:em|en)[\s_-]*dash(?:es)?(?![a-z0-9])"), ("long-dash", "dash")),
    (re.compile(r"(?<![a-z0-9])tiret[\s_-]*longs?(?![a-z0-9])"), ("long-dash", "dash")),
    (re.compile(r"(?<![a-z0-9])utf[\s_-]*8(?![a-z0-9])"), ("utf8", "encoding")),
    (re.compile(r"(?<![a-z0-9])create_no_window(?![a-z0-9])"), ("create_no_window", "windows", "subprocess")),
    (re.compile(r"(?<![a-z0-9])node\s+--test(?![a-z0-9])"), ("node", "test")),
)

_TOKEN_CANONICAL_EXPANSIONS: dict[str, tuple[str, ...]] = {
    "typescript": ("ts",),
    "tsc": ("typescript", "ts"),
    "tsx": ("typescript", "react"),
    "jsx": ("javascript", "react"),
    "javascript": ("js",),
    "mjs": ("javascript", "node", "esm"),
    "cjs": ("javascript", "node"),
    "python": ("py",),
    "pytest": ("python",),
    "ruff": ("python", "lint"),
    "playwright": ("headless", "browser"),
    "chromium": ("browser", "headless"),
    "ffmpeg": ("media",),
    "ffprobe": ("ffmpeg", "media"),
    "ebur128": ("ffmpeg", "lufs", "audio"),
    "lufs": ("audio", "ffmpeg"),
    "remotion": ("video", "react"),
    "hyperframes": ("video",),
    "blender": ("3d",),
    "godot": ("gdscript", "games"),
    "gdscript": ("godot", "games"),
    "openscad": ("3d", "cad"),
    "supabase": ("postgres", "sql"),
    "postgresql": ("postgres", "sql"),
    "postgres": ("sql",),
    "sqlite": ("sql",),
    "gsap": ("animation",),
    "elevenlabs": ("audio",),
    "powershell": ("windows", "shell"),
    "win32": ("windows",),
    "worktree": ("git",),
    "wcag": ("a11y", "accessibility"),
    "a11y": ("accessibility",),
}

_STUDIO_STACK_ANCHORS: dict[str, tuple[str, ...]] = {
    "apps_web_ui": ("apps_web_ui", "web", "ui", "frontend"),
    "video_motion": ("video_motion", "video", "motion"),
    "3d_webgl": ("3d_webgl", "3d", "webgl"),
    "games": ("games", "game"),
    "ai_visuals_brand": ("ai_visuals_brand", "visuals", "brand"),
    "code_strategy": ("code_strategy", "code", "strategy"),
    "documents_research": ("documents_research", "documents", "research"),
}

_HOME_PREFIX_RE = re.compile(r"^(?:[a-z]:)?[/\\]+(?:users|home)[/\\]+[^/\\]+[/\\]*", re.IGNORECASE)
_INLINE_HOME_PATH_RE = re.compile(
    r"(?:[A-Za-z]:[/\\]+(?:Users|home)[/\\]+[^/\\\s\"'`]+|/(?:Users|home)/[^/\s\"'`]+)",
    re.IGNORECASE,
)
_DRIVE_PREFIX_RE = re.compile(r"^[a-z]:[/\\]+", re.IGNORECASE)
_EPOCH_NAIVE = datetime.datetime(1970, 1, 1)
_INLINE_FILE_RE = re.compile(
    r"(?<![A-Za-z0-9_])([A-Za-z0-9_./\\-]+\.(?:py|pyi|ts|tsx|js|jsx|mjs|cjs|html|htm|css|scss|"
    r"vue|svelte|gd|gdshader|tscn|tres|glsl|wgsl|blend|glb|gltf|scad|stl|3mf|mp4|mov|webm|"
    r"wav|mp3|svg|png|webp|gif|sql|json|yml|yaml|toml|sh|ps1|go|rs|swift|kt|cs|cpp|md))\b",
    re.IGNORECASE,
)
_CAMEL_SPLIT_RE = re.compile(r"([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])")
_RAW_WORD_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9]|[A-Za-z0-9]+")
_PURE_DIGITS_RE = re.compile(r"^\d+$")

_MEMORY_HEADER_RE = re.compile(
    r"^##\s+\[(?P<stamp>[^\]]+)\]\s*(?:\[studios:(?P<studios>[^\]]+)\]\s*)?(?P<title>.*)$"
)

_ISO_TZ_RE = re.compile(r"([+-])(\d{2}):?(\d{2})$")
_STAMP_FORMATS = (
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%d %H:%M",
    "%Y-%m-%dT%H:%M:%S",
    "%Y-%m-%dT%H:%M",
    "%Y-%m-%d",
    "%Y/%m/%d %H:%M:%S",
    "%Y/%m/%d %H:%M",
    "%Y/%m/%d",
    "%Y%m%d_%H%M%S",
)


# ---------------------------------------------------------------------------
# TEXT NORMALIZATION & TOKEN EXTRACTION HELPERS
# ---------------------------------------------------------------------------
def _strip_accents_preserve_case(text: object) -> str:
    if text is None:
        return ""
    raw = str(text).replace("\u2014", "-").replace("\u2013", "-")
    decomposed = unicodedata.normalize("NFKD", raw)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _normalize_text(text: object) -> str:
    return _strip_accents_preserve_case(text).lower()


def _split_camel_case(token: str) -> list[str]:
    if not token:
        return []
    spaced = _CAMEL_SPLIT_RE.sub(r"\1\3 \2\4", token)
    return [part for part in spaced.split() if part]


def _is_valid_token(tok: str) -> bool:
    if not tok or tok in _STOPWORDS:
        return False
    if _PURE_DIGITS_RE.match(tok):
        return False
    if len(tok) == 1:
        return False
    if len(tok) == 2:
        return tok in _SHORT_TECH_TOKENS
    return len(tok) <= 64


def _coerce_str_sequence(values: object, *, split_commas: bool = False) -> list[str]:
    if values is None:
        return []
    if isinstance(values, (str, os.PathLike)):
        text = os.fspath(values).strip()
        if not text:
            return []
        if split_commas:
            return [part.strip() for part in text.split(",") if part.strip()]
        return [text]
    if isinstance(values, (list, tuple, set, frozenset)):
        out: list[str] = []
        for item in values:
            if item is None:
                continue
            s = os.fspath(item).strip() if isinstance(item, os.PathLike) else str(item).strip()
            if not s:
                continue
            if split_commas and "," in s:
                out.extend(part.strip() for part in s.split(",") if part.strip())
            else:
                out.append(s)
        return out
    return []


def _extract_tokens_from_path(raw_path: str) -> list[str]:
    if not raw_path:
        return []
    cleaned = str(raw_path).strip().strip("`'\"()[]<>,;:")
    if not cleaned:
        return []
    cleaned = _HOME_PREFIX_RE.sub("", cleaned)
    cleaned = _DRIVE_PREFIX_RE.sub("", cleaned)
    slash_path = cleaned.replace("\\", "/").strip("/")
    if not slash_path:
        return []

    tokens: list[str] = []
    lower_path = slash_path.lower()
    if ".github/workflows/" in lower_path:
        tokens.extend(("ci", "github", "workflow"))

    segments = [seg for seg in slash_path.split("/") if seg and seg not in (".", "..")]
    if not segments:
        return tokens

    filename = segments[-1]
    fname_lower = filename.lower()
    if fname_lower in _MANIFEST_STACK_MAP:
        tokens.extend(_MANIFEST_STACK_MAP[fname_lower])
    for prefix, mapped in _MANIFEST_PREFIX_STACK_MAP:
        if fname_lower.startswith(prefix):
            tokens.extend(mapped)

    stem, ext = os.path.splitext(filename)
    ext_lower = ext.lower()
    if ext_lower in _EXT_STACK_MAP:
        tokens.extend(_EXT_STACK_MAP[ext_lower])

    # Extract meaningful directory tokens (skipping generic root boilerplate)
    for seg in segments[:-1]:
        seg_norm = _normalize_text(seg).strip("._-")
        if not seg_norm or seg_norm in _IGNORED_PATH_SEGMENTS:
            continue
        for sub in _tokenize_identifier(seg):
            if sub not in _IGNORED_PATH_SEGMENTS and _is_valid_token(sub):
                tokens.append(sub)

    # Extract file stem tokens (e.g. foxswarm_memory.py -> foxswarm_memory, foxswarm, memory)
    if stem:
        # Handle multi-dot names like backend_core.test.mjs
        for dot_part in stem.split("."):
            if not dot_part:
                continue
            for sub in _tokenize_identifier(dot_part):
                if _is_valid_token(sub):
                    tokens.append(sub)

    return tokens


def _tokenize_identifier(raw_word: str, *, include_compound: bool = True) -> list[str]:
    """Split snake_case, kebab-case, dot-separated, and camelCase identifiers deterministically."""
    if not raw_word:
        return []
    out: list[str] = []
    if include_compound:
        folded_raw = _normalize_text(raw_word).strip("._-")
        # Keep compact snake/kebab compounds (e.g. foxswarm_core, react-native)
        if (
            folded_raw
            and ("_" in folded_raw or "-" in folded_raw)
            and "." not in folded_raw
            and 3 <= len(folded_raw) <= 48
            and folded_raw.count("_") + folded_raw.count("-") <= 3
            and re.fullmatch(r"[a-z0-9][a-z0-9_-]*[a-z0-9]", folded_raw)
        ):
            out.append(folded_raw)

    for chunk in re.split(r"[._/-]+", raw_word):
        if not chunk:
            continue
        camel_parts = _split_camel_case(chunk)
        if include_compound and len(camel_parts) > 1:
            whole = _normalize_text(chunk)
            if 4 <= len(whole) <= 48 and whole.isalnum():
                out.append(whole)
        for part in camel_parts:
            norm_p = _normalize_text(part)
            if norm_p:
                out.append(norm_p)
    return out


def _extract_text_token_counts(
    text: str,
    *,
    expand_aliases: bool = True,
    include_compound: bool = True,
) -> Counter[str]:
    """Extract normalized term frequencies from free text with stack-aware phrase handling."""
    counts: Counter[str] = Counter()
    if not text:
        return counts
    folded_str = _strip_accents_preserve_case(_INLINE_HOME_PATH_RE.sub(" ", str(text)))
    norm_str = folded_str.lower()

    # 1. Special multi-character or symbol-bearing stack phrases (C++, Next.js, Node.js, etc.)
    if expand_aliases:
        for pat, mapped_tokens in _SPECIAL_PHRASE_ALIASES:
            hits = len(pat.findall(norm_str))
            if hits:
                for tok in mapped_tokens:
                    if _is_valid_token(tok):
                        counts[tok] += hits

    # 2. Inline file paths or filenames inside text (e.g. "app/page.tsx", "foxswarm_core.py")
    if expand_aliases:
        for match in _INLINE_FILE_RE.finditer(folded_str):
            for tok in _extract_tokens_from_path(match.group(1)):
                if _is_valid_token(tok):
                    counts[tok] += 1

    # 3. General word & identifier tokenization (preserves CamelCase + French/Unicode words)
    for match in _RAW_WORD_RE.finditer(folded_str):
        raw_word = match.group(0)
        pieces = _tokenize_identifier(raw_word, include_compound=include_compound)
        seen_in_word: set[str] = set()
        for piece in pieces:
            if not _is_valid_token(piece) or piece in seen_in_word:
                continue
            seen_in_word.add(piece)
            counts[piece] += 1
            if expand_aliases and piece in _TOKEN_CANONICAL_EXPANSIONS:
                for alias in _TOKEN_CANONICAL_EXPANSIONS[piece]:
                    if _is_valid_token(alias) and alias not in seen_in_word:
                        seen_in_word.add(alias)
                        counts[alias] += 1

    return counts


def _extract_studio_tokens(active_studios: object) -> set[str]:
    tokens: set[str] = set()
    for raw_studio in _coerce_str_sequence(active_studios, split_commas=True):
        sid = _normalize_text(raw_studio).strip()
        if not sid or sid in ("general", "global"):
            continue
        if sid in _STUDIO_STACK_ANCHORS:
            tokens.update(_STUDIO_STACK_ANCHORS[sid])
        else:
            if _is_valid_token(sid):
                tokens.add(sid)
            for piece in _tokenize_identifier(sid):
                if _is_valid_token(piece):
                    tokens.add(piece)
    return tokens


# ---------------------------------------------------------------------------
# PUBLIC API 1: STACK-AWARE TOKEN EXTRACTION
# ---------------------------------------------------------------------------
def extract_task_stack_tokens(
    raw_task: object,
    active_studios: object = None,
    files_touched: object = None,
) -> set[str]:
    """
    Extract a normalized, stack-aware set of informative tokens from the task
    description, active studio IDs, and touched workspace file paths.
    """
    tokens: set[str] = set()

    if raw_task:
        text_counts = _extract_text_token_counts(str(raw_task), expand_aliases=True)
        tokens.update(text_counts.keys())

    for raw_path in _coerce_str_sequence(files_touched, split_commas=False):
        for tok in _extract_tokens_from_path(raw_path):
            if _is_valid_token(tok):
                tokens.add(tok)

    tokens.update(_extract_studio_tokens(active_studios))
    return tokens


# ---------------------------------------------------------------------------
# MEMORY BLOCK NORMALIZATION, TIMESTAMP PARSING & SIMILARITY
# ---------------------------------------------------------------------------
def _parse_memory_timestamp(raw_stamp: object) -> datetime.datetime | None:
    """Parse common FoxSwarm and ISO timestamp strings into naive UTC datetimes."""
    if isinstance(raw_stamp, datetime.datetime):
        dt = raw_stamp
        if dt.tzinfo is not None:
            dt = dt.astimezone(datetime.timezone.utc).replace(tzinfo=None)
        return dt
    if isinstance(raw_stamp, datetime.date):
        return datetime.datetime(raw_stamp.year, raw_stamp.month, raw_stamp.day)

    s = str(raw_stamp or "").strip()
    if not s:
        return None

    # Handle ISO-8601 strings (including trailing Z, fractional seconds, or offsets)
    iso_cand = s
    if iso_cand.endswith(("Z", "z")):
        iso_cand = iso_cand[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(iso_cand)
        if dt.tzinfo is not None:
            dt = dt.astimezone(datetime.timezone.utc).replace(tzinfo=None)
        return dt
    except ValueError:
        pass

    # Strip fractional seconds / timezone suffix for strptime fallback
    trimmed = re.sub(r"\.\d+", "", s)
    tz_match = _ISO_TZ_RE.search(trimmed)
    tz_offset_min = 0
    if tz_match:
        sign = 1 if tz_match.group(1) == "+" else -1
        tz_offset_min = sign * (int(tz_match.group(2)) * 60 + int(tz_match.group(3)))
        trimmed = trimmed[: tz_match.start()].strip()
    elif trimmed.endswith(("Z", "z")):
        trimmed = trimmed[:-1].strip()

    for fmt in _STAMP_FORMATS:
        try:
            dt = datetime.datetime.strptime(trimmed, fmt)
            if tz_offset_min:
                dt = dt - datetime.timedelta(minutes=tz_offset_min)
            return dt
        except ValueError:
            continue
    return None


def _coerce_memory_blocks(memory_blocks: object) -> list[dict]:
    """Accept parsed block dicts (or raw markdown string fallback) cleanly."""
    if not memory_blocks:
        return []
    if isinstance(memory_blocks, str):
        raw_str = memory_blocks.strip()
        if not raw_str:
            return []
        parts = re.split(r"(?m)^(?=##\s+)", raw_str)
        parsed: list[dict] = []
        for part in parts:
            chunk = part.strip()
            if not chunk.startswith("## "):
                continue
            first_line = chunk.splitlines()[0].strip()
            m = _MEMORY_HEADER_RE.match(first_line)
            if m:
                stamp = m.group("stamp").strip()
                raw_st = m.group("studios")
                studios = [x.strip() for x in raw_st.split(",") if x.strip()] if raw_st else ["global"]
                title = m.group("title").strip()
            else:
                stamp, studios, title = "", ["global"], first_line[3:].strip()
            parsed.append({
                "stamp": stamp,
                "studios": studios,
                "title": title,
                "is_permanent": "regles permanentes de base" in _normalize_text(title),
                "raw": chunk,
            })
        return parsed

    if not isinstance(memory_blocks, (list, tuple)):
        try:
            seq = list(memory_blocks)  # type: ignore[arg-type]
        except TypeError:
            return []
    else:
        seq = list(memory_blocks)

    out: list[dict] = []
    for item in seq:
        if isinstance(item, dict):
            if not item:
                continue
            out.append(item)
        elif isinstance(item, str) and item.strip():
            txt = item.strip()
            first_line = txt.splitlines()[0].strip()
            out.append({
                "stamp": "",
                "studios": ["global"],
                "title": first_line[3:].strip() if first_line.startswith("## ") else first_line[:90],
                "is_permanent": "regles permanentes de base" in _normalize_text(first_line),
                "raw": txt,
            })
    return out


def _extract_block_fields(block: dict) -> dict:
    """Extract normalized metadata, title, and body from a memory block dict."""
    raw = str(block.get("raw") or "").strip()
    stamp = str(block.get("stamp") or block.get("timestamp") or block.get("date") or "").strip()
    title = str(block.get("title") or "").strip()
    studios = [
        _normalize_text(s).strip()
        for s in _coerce_str_sequence(block.get("studios"), split_commas=True)
        if _normalize_text(s).strip()
    ]

    body_lines: list[str] = []
    if raw:
        lines = raw.splitlines()
        first = lines[0].strip() if lines else ""
        if first.startswith("## "):
            m = _MEMORY_HEADER_RE.match(first)
            if m:
                if not stamp:
                    stamp = m.group("stamp").strip()
                if not studios and m.group("studios"):
                    studios = [
                        _normalize_text(s).strip()
                        for s in m.group("studios").split(",")
                        if _normalize_text(s).strip()
                    ]
                if not title:
                    title = m.group("title").strip()
            elif not title:
                title = first[3:].strip()
            body_lines = [ln.strip() for ln in lines[1:] if ln.strip()]
        else:
            body_lines = [ln.strip() for ln in lines if ln.strip()]

    if not body_lines:
        lessons_val = block.get("lessons")
        if isinstance(lessons_val, (list, tuple)):
            body_lines = [str(x).strip() for x in lessons_val if str(x or "").strip()]
        else:
            for alt_key in ("body", "content", "text", "summary"):
                alt_val = str(block.get(alt_key) or "").strip()
                if alt_val:
                    body_lines = [ln.strip() for ln in alt_val.splitlines() if ln.strip()]
                    break

    if not studios:
        studios = ["global"]

    is_permanent = bool(block.get("is_permanent")) or (
        "regles permanentes de base" in _normalize_text(title)
    )
    body_text = "\n".join(body_lines)
    dedup_source = body_text if body_text else title

    return {
        "stamp": stamp,
        "dt": _parse_memory_timestamp(stamp),
        "studios": studios,
        "title": title,
        "body": body_text,
        "dedup_source": dedup_source,
        "is_permanent": is_permanent,
    }


def _normalize_for_dedup(text: str) -> str:
    norm = _normalize_text(text)
    norm = re.sub(r"(?m)^\s*[-*\u2022]\s+", "", norm)
    norm = re.sub(r"[^a-z0-9\s]+", " ", norm)
    return re.sub(r"\s+", " ", norm).strip()


def _compute_block_similarity(
    norm_a: str,
    toks_a: frozenset[str],
    norm_b: str,
    toks_b: frozenset[str],
) -> float:
    """Deterministic near-duplicate similarity in [0.0, 1.0] combining Dice overlap + sequence ratio."""
    if not norm_a or not norm_b:
        return 0.0
    if norm_a == norm_b:
        return 1.0
    if not toks_a or not toks_b:
        return difflib.SequenceMatcher(None, norm_a, norm_b).ratio()

    inter = len(toks_a & toks_b)
    if inter == 0:
        return 0.0

    dice = (2.0 * inter) / (len(toks_a) + len(toks_b))
    if min(len(toks_a), len(toks_b)) <= 2:
        seq = difflib.SequenceMatcher(None, norm_a, norm_b).ratio()
        return max(dice * 0.5, seq)

    if dice >= 0.40:
        seq = difflib.SequenceMatcher(None, norm_a, norm_b).ratio()
        return max(dice, 0.65 * dice + 0.35 * seq)
    return dice


def _compute_studio_affinity(block_studios: list[str], active_list: list[str]) -> float:
    """Compute studio affinity in [0.0, 1.0]: exact primary > secondary > global > general > mismatch."""
    b_set = set(block_studios)
    if not active_list:
        if "global" in b_set:
            return 0.50
        if "general" in b_set:
            return 0.35
        return 0.25

    a_set = set(active_list)
    common = a_set & b_set
    if common:
        primary_hit = active_list[0] in b_set
        base = 0.85 if primary_hit else 0.70
        coverage_bonus = 0.15 * (len(common) / len(a_set))
        return min(1.0, base + coverage_bonus)
    if "global" in b_set:
        return 0.45
    if "general" in b_set:
        return 0.30
    return 0.0


def _compute_recency_score(
    block_dt: datetime.datetime | None,
    ref_dt: datetime.datetime | None,
    orig_idx: int,
    total_count: int,
    half_life_days: float = _RECENCY_HALF_LIFE_DAYS,
) -> float:
    """Compute exponential recency decay in [0.0, 1.0] with chronological index fallback."""
    if block_dt is not None and ref_dt is not None:
        age_days = max(0.0, (ref_dt - block_dt).total_seconds() / 86400.0)
        return math.pow(0.5, age_days / max(1.0, float(half_life_days)))

    pos_ratio = 1.0 if total_count <= 1 else (orig_idx / float(total_count - 1))
    if ref_dt is None:
        return 0.35 + 0.65 * pos_ratio
    return 0.25 + 0.25 * pos_ratio


# ---------------------------------------------------------------------------
# PUBLIC API 2: MULTI-SIGNAL RANKING + NEAR-DUPLICATE SUPPRESSION
# ---------------------------------------------------------------------------
def rank_memory_lessons(
    memory_blocks: object,
    raw_task: object,
    active_studios: object = None,
    files_touched: object = None,
    top_k: int = 5,
    *,
    reference_time: object = None,
    dedup_threshold: float = _DEFAULT_DEDUP_THRESHOLD,
    prioritize_permanent: bool = True,
) -> list[dict]:
    """
    Rank historical FoxSwarm memory blocks using 4 deterministic signals:
    1. Stack-aware TF/IDF + overlap lexical relevance
    2. Studio affinity (primary > secondary > global > general > disjoint)
    3. Exponential recency decay (clock-independent unless reference_time is given)
    4. Corpus recurrence boost (lessons repeated across runs rank higher)

    Applies greedy near-duplicate suppression so the top `top_k` slots surface
    distinct, high-signal lessons without wasting context budget on repeats.
    """
    blocks = _coerce_memory_blocks(memory_blocks)
    if not blocks:
        return []

    try:
        limit = int(top_k) if top_k is not None else 5
    except (TypeError, ValueError):
        limit = 5
    if limit <= 0:
        return []

    try:
        eff_dedup = max(0.25, min(1.0, float(dedup_threshold)))
    except (TypeError, ValueError):
        eff_dedup = _DEFAULT_DEDUP_THRESHOLD
    recurrence_thresh = min(eff_dedup, _RECURRENCE_THRESHOLD)

    active_list = [
        _normalize_text(s).strip()
        for s in _coerce_str_sequence(active_studios, split_commas=True)
        if _normalize_text(s).strip()
    ]
    # Deduplicate active_list preserving primary-first order
    dedup_active: list[str] = []
    seen_st: set[str] = set()
    for st in active_list:
        if st not in seen_st:
            seen_st.add(st)
            dedup_active.append(st)
    active_list = dedup_active

    # Separate direct task/file stack tokens (high weight) from studio-inferred anchors
    direct_tokens = extract_task_stack_tokens(raw_task, active_studios=None, files_touched=files_touched)
    studio_tokens = _extract_studio_tokens(active_list)
    all_query_tokens = direct_tokens | studio_tokens
    studio_only_tokens = studio_tokens - direct_tokens
    query_weights: dict[str, float] = {}
    for tok in direct_tokens:
        query_weights[tok] = 1.0
    studio_tok_weight = 1.0 if not direct_tokens else 0.55
    for tok in studio_only_tokens:
        query_weights[tok] = studio_tok_weight

    # Pre-extract block metadata, weighted term frequencies, and dedup signatures
    prepared: list[dict] = []
    doc_freq: Counter[str] = Counter()
    dedup_inv_index: dict[str, list[int]] = {}
    exact_dedup_buckets: dict[str, list[int]] = {}
    parsed_dts: list[datetime.datetime] = []

    for idx, block in enumerate(blocks):
        fields = _extract_block_fields(block)
        title_tf = _extract_text_token_counts(fields["title"], expand_aliases=True)
        body_tf = _extract_text_token_counts(fields["body"], expand_aliases=True)
        weighted_tf: dict[str, float] = {}
        for tok, cnt in body_tf.items():
            weighted_tf[tok] = float(cnt)
        for tok, cnt in title_tf.items():
            weighted_tf[tok] = weighted_tf.get(tok, 0.0) + 1.5 * float(cnt)

        doc_tokens = frozenset(weighted_tf.keys())
        for tok in doc_tokens:
            doc_freq[tok] += 1

        dedup_norm = _normalize_for_dedup(fields["dedup_source"])
        dedup_toks = frozenset(
            _extract_text_token_counts(
                fields["dedup_source"],
                expand_aliases=False,
                include_compound=False,
            ).keys()
        )

        if fields["dt"] is not None:
            parsed_dts.append(fields["dt"])

        entry = {
            "orig_idx": idx,
            "block": block,
            "fields": fields,
            "weighted_tf": weighted_tf,
            "doc_tokens": doc_tokens,
            "doc_len": sum(weighted_tf.values()),
            "dedup_norm": dedup_norm,
            "dedup_toks": dedup_toks,
        }
        prepared.append(entry)

        if dedup_norm:
            exact_dedup_buckets.setdefault(dedup_norm, []).append(idx)
        for dt_tok in dedup_toks:
            dedup_inv_index.setdefault(dt_tok, []).append(idx)

    n_docs = len(prepared)
    avg_dl = (sum(e["doc_len"] for e in prepared) / n_docs) if n_docs else 1.0
    if avg_dl <= 0.0:
        avg_dl = 1.0

    # Determine deterministic reference timestamp for recency decay
    ref_dt = _parse_memory_timestamp(reference_time) if reference_time is not None else None
    if ref_dt is None and parsed_dts:
        ref_dt = max(parsed_dts)

    # Pre-compute pairwise recurrence counts via inverted index (fast even on large logs)
    sim_cache: dict[tuple[int, int], float] = {}

    def _pair_sim(i: int, j: int) -> float:
        if i == j:
            return 1.0
        key = (i, j) if i < j else (j, i)
        cached = sim_cache.get(key)
        if cached is not None:
            return cached
        ei, ej = prepared[i], prepared[j]
        val = _compute_block_similarity(
            ei["dedup_norm"],
            ei["dedup_toks"],
            ej["dedup_norm"],
            ej["dedup_toks"],
        )
        sim_cache[key] = val
        return val

    recurrence_counts: list[int] = [1] * n_docs
    for i, entry in enumerate(prepared):
        candidates: set[int] = set()
        if entry["dedup_norm"]:
            candidates.update(exact_dedup_buckets.get(entry["dedup_norm"], ()))
        for tok in entry["dedup_toks"]:
            candidates.update(dedup_inv_index.get(tok, ()))
        candidates.discard(i)

        count = 1
        for j in candidates:
            if _pair_sim(i, j) >= recurrence_thresh:
                count += 1
        recurrence_counts[i] = count

    # Score every block across all 4 signals (+ permanent priority if enabled)
    scored_entries: list[dict] = []
    for i, entry in enumerate(prepared):
        fields = entry["fields"]
        doc_tokens = entry["doc_tokens"]
        weighted_tf = entry["weighted_tf"]
        doc_len = entry["doc_len"]

        # 1. Deterministic TF/IDF + overlap score in [0.0, 1.0]
        matched = sorted(all_query_tokens & doc_tokens)
        if matched and all_query_tokens:
            bm25_raw = 0.0
            len_norm = 1.0 - _BM25_B + _BM25_B * (doc_len / avg_dl)
            for tok in matched:
                tf = weighted_tf[tok]
                df = doc_freq.get(tok, 1)
                idf = 1.0 + math.log((n_docs + 1.0) / (df + 1.0))
                tf_sat = (tf * (_BM25_K1 + 1.0)) / (tf + _BM25_K1 * len_norm)
                bm25_raw += query_weights.get(tok, 1.0) * idf * tf_sat
            bm25_norm = bm25_raw / (bm25_raw + _BM25_SATURATION_SCALE)
            overlap_denom = max(1, min(len(all_query_tokens), len(doc_tokens)))
            overlap_coeff = len(matched) / float(overlap_denom)
            tf_overlap = min(1.0, 0.70 * bm25_norm + 0.30 * overlap_coeff)
        else:
            tf_overlap = 0.0

        # 2. Studio affinity in [0.0, 1.0]
        studio_affinity = _compute_studio_affinity(fields["studios"], active_list)

        # 3. Recency decay in [0.0, 1.0]
        recency = _compute_recency_score(
            fields["dt"],
            ref_dt,
            entry["orig_idx"],
            n_docs,
        )

        # 4. Recurrence score in [0.0, 1.0]
        rec_count = recurrence_counts[i]
        recurrence = 0.0 if rec_count <= 1 else (1.0 - math.pow(0.5, rec_count - 1))

        # 5. Permanent base-rules protection
        perm_boost = _PERMANENT_BOOST if (prioritize_permanent and fields["is_permanent"]) else 0.0

        total_score = (
            _W_TF_OVERLAP * tf_overlap
            + _W_STUDIO_AFFINITY * studio_affinity
            + _W_RECENCY * recency
            + _W_RECURRENCE * recurrence
            + perm_boost
        )

        ts_sort = (
            (fields["dt"] - _EPOCH_NAIVE).total_seconds()
            if fields["dt"] is not None
            else float("-inf")
        )
        sort_key = (
            round(total_score, 9),
            round(tf_overlap, 9),
            round(studio_affinity, 9),
            round(recency, 9),
            rec_count,
            ts_sort,
            entry["orig_idx"],
            _normalize_text(fields["title"]),
        )

        scored_entries.append({
            "idx": i,
            "entry": entry,
            "sort_key": sort_key,
            "total_score": total_score,
            "matched": matched,
            "rec_count": rec_count,
            "breakdown": {
                "tf_overlap": round(tf_overlap, 4),
                "studio_affinity": round(studio_affinity, 4),
                "recency": round(recency, 4),
                "recurrence": round(recurrence, 4),
                "permanent_boost": round(perm_boost, 4),
            },
        })

    scored_entries.sort(key=lambda item: item["sort_key"], reverse=True)

    # Greedy near-duplicate suppression keeping highest-ranked representative
    selected_indices: list[int] = []
    results: list[dict] = []
    for item in scored_entries:
        if len(results) >= limit:
            break
        cand_idx = item["idx"]
        is_near_dup = any(_pair_sim(cand_idx, kept_idx) >= eff_dedup for kept_idx in selected_indices)
        if is_near_dup:
            continue
        selected_indices.append(cand_idx)

        result_dict = dict(item["entry"]["block"])
        result_dict["score"] = round(item["total_score"], 4)
        result_dict["matched_tokens"] = item["matched"]
        result_dict["recurrence_count"] = item["rec_count"]
        result_dict["score_breakdown"] = item["breakdown"]
        results.append(result_dict)

    return results


# ---------------------------------------------------------------------------
# OPTIONAL RENDERING HELPER FOR CALLERS (e.g., load_memory_lessons)
# ---------------------------------------------------------------------------
def format_ranked_memory_lessons(ranked_blocks: object, max_chars: int = 5500) -> str:
    """Join ranked memory blocks cleanly within max_chars without cutting mid-block unless forced."""
    if not ranked_blocks or not isinstance(ranked_blocks, (list, tuple)):
        return ""
    try:
        cap = max(0, int(max_chars))
    except (TypeError, ValueError):
        cap = 5500
    if cap <= 0:
        return ""

    selected: list[str] = []
    used = 0
    for block in ranked_blocks:
        if not isinstance(block, dict):
            continue
        text = str(block.get("raw") or "").strip()
        if not text:
            title = str(block.get("title") or "").strip()
            body = str(block.get("body") or block.get("text") or "").strip()
            text = f"## {title}\n{body}".strip() if title else body
        if not text:
            continue
        sep = 2 if selected else 0
        if used + sep + len(text) > cap:
            if not selected:
                trimmed = text[:cap]
                selected.append(trimmed)
                used = len(trimmed)
                break
            continue
        selected.append(text)
        used += sep + len(text)
    return "\n\n".join(selected)


def format_compact_memory_bullets(ranked_blocks: object, max_chars: int = 1200, max_bullets: int = 6) -> str:
    """Render bullet-only compact lessons (dropping 90-char raw headers) within max_chars."""
    if not ranked_blocks or not isinstance(ranked_blocks, (list, tuple)):
        return ""
    try:
        cap = max(0, int(max_chars))
    except (TypeError, ValueError):
        cap = 1200
    if cap <= 0:
        return ""
    bullets: list[str] = []
    seen: set[str] = set()
    used = 0
    for block in ranked_blocks:
        raw = str(block.get("raw") or "") if isinstance(block, dict) else str(block or "")
        for line in raw.splitlines():
            s = line.strip()
            if not s.startswith(("- ", "* ")):
                continue
            item = "- " + " ".join(s[2:].strip().split())
            key = item.lower()
            if key in seen or len(item) < 5:
                continue
            sep = 1 if bullets else 0
            remain = cap - used - sep
            if remain < 18 or len(bullets) >= max(1, int(max_bullets)):
                return "\n".join(bullets)
            if len(item) > remain:
                cut = item[: max(0, remain - 3)]
                pos = max(cut.rfind(". "), cut.rfind("; "), cut.rfind(" "))
                item = (cut[:pos].rstrip(".,; ") if pos >= max(12, remain // 2) else cut.rstrip()) + "..."
            bullets.append(item)
            seen.add(key)
            used += sep + len(item)
    return "\n".join(bullets)
