"""Per-agent toolkit and launch proof for FoxSwarm (standard library only).

1. Match every installed skill and MCP server against each track, so each sub-agent
   starts with the skills that raise the quality of ITS assignment. Names requested by
   the launcher or the Director are always kept: there is no ceiling on them.
2. Require evidence that a runnable app, site or game really starts before approval.
"""

import hashlib
import json
import math
import os
import re
import shutil
import unicodedata

HEAD_BYTES = 6000
AUTO_SKILLS = 6
AUTO_TOOLS = 6
EXTRA_SKILLS = 14
_SELF = frozenset({"foxswarm", "max-quality-arena"})

_STOP = frozenset(
    "a an and are as at be by can do does for from has have how in into is it its of on or that the their them then "
    "this to up use used using user users want wants was when where which will with without you your any all only not "
    "no new also one two via per etc more most must should each other than like make makes made ask asks asked skill "
    "skills task tasks work works working real full project projects file files code create creating build building "
    "add adding write writing read reading run running exact strict strictly every zero never always complete clean "
    "au aux avec ce ces cette dans de des du elle en est et il la le les leur mais mon ma mes ne nous on ou par pas "
    "plus pour que qui sa se ses son sur ta te tes ton tout tous tres un une vos votre je tu fais faire cree creer "
    "ajoute ajouter mets mettre veux projet fichier fichiers outil outils guide best practice practices".split()
)

# Words that appear in many product names: they confirm a match but must not create one.
_WEAK = frozenset("api app cli dev web live data text page tool agent ai google github model render full startup".split())

# Everyday words (English and French) mapped to the vocabulary skills use to describe themselves.
_CONCEPTS = (
    (r"word|docx|rapport|cover letter|lettre de motivation|cahier des charges", "docx word document"),
    (r"excel|xlsx|tableur|spreadsheet|workbook|classeur|budget", "xlsx excel spreadsheet"),
    (r"powerpoint|pptx|diaporama|slides?|pitch deck|keynote|soutenance", "pptx slides presentation deck"),
    (r"pdf", "pdf"),
    (r"voix|voice ?over|voix off|bruitages?|sfx|sound effects?|sound design|musiques?|music|audio|sons?", "audio sound music voice"),
    (r"videos?|mp4|mov|montage|stinger|reel|teaser|film", "video motion"),
    (r"transitions?|animations?|animer|animated?|micro interactions?", "animation motion transition"),
    (r"logos?|icones?|icons?|favicon|branding|identite visuelle", "logo icon brand"),
    (r"images?|illustrations?|affiches?|posters?|visuels?|thumbnails?|miniatures?", "image prompt visual"),
    (r"site web|sites?|landing page|page d'accueil|web ?page|homepage|vitrine", "website landing page frontend design"),
    (r"interfaces?|ui|ux|ecrans?|screens?|dashboard|tableau de bord", "interface ui design"),
    (r"expo|react native|application mobile|app mobile|mobile app|iphone|ios|android", "expo react native mobile"),
    (r"extensions? (?:chrome|navigateur)|chrome extension|browser extension|manifest v3", "chrome browser extension"),
    (r"jeux?|game|gameplay", "game"),
    (r"bugs?|crash(?:es)?|plante|erreurs?|errors?|stack trace|root cause|ne s'ouvre pas|debug(?:ging)?", "debugging bug error systematic"),
    (r"tests?|testing|regression|pytest|vitest|jest", "test testing"),
    (r"securite|security|vulnerabilit\w+|owasp", "security audit"),
    (r"lent|lente|slow|optimi[sz]\w*|performances?|latency", "performance optimization"),
    (r"base de donnees|database|sql|postgres|requetes? sql|query", "database sql postgres"),
    (r"traduction|redaction|redige[rz]?|article|copywriting|texte", "writing text"),
    (r"etudes?|recherche|research|compare[rz]?|benchmark|sources", "research internet sources reddit"),
    (r"tele(?:vision)?|tv|webos|tizen", "tv webos"),
    (r"3d|glb|gltf|blender|maquette|modelis\w+", "3d model blender"),
    (r"personnages?|characters?|mascottes?", "character"),
    (r"accessibilit\w+|a11y|wcag", "accessibility"),
    (r"couleurs?|colors?|palette", "colors"),
    (r"typographies?|typography|polices?|fonts?", "typography"),
    (r"scraping|automatis\w+|automation", "automation"),
)
_CONCEPT_RX = tuple((re.compile(r"(?<![a-z0-9])(?:" + rx + r")(?![a-z0-9])"), words) for rx, words in _CONCEPTS)

# Skills written for one stack only help when that stack is really present.
_STACK_GATES = (
    ("godot", ("godot", "gdscript", "tscn")),
    ("expo", ("expo", "react native", "eas", "mobile", "ios", "android", "iphone")),
    ("eas", ("expo", "eas", "react native")),
    ("react-native", ("expo", "react native", "mobile", "tv")),
    ("react-native-tv", ("tv", "tvos", "television")),
    ("migration", ("migration", "migrate", "migrer")),
    ("web-to-native", ("website", "web app", "port", "migrate", "nextjs", "vite")),
    ("python", ("python", "pytest", "django", "fastapi")),
    ("remotion", ("remotion", "video", "film", "motion", "mp4", "mov", "stinger")),
    ("gsap", ("gsap", "scrolltrigger", "website", "landing", "scroll")),
    ("manimce", ("manim", "math", "equation")),
    ("motion-canvas", ("motion canvas", "diagram", "vector", "explainer")),
    ("threejs", ("three", "webgl", "webgpu", "r3f", "3d")),
    ("vercel", ("vercel", "next", "nextjs")),
    ("supabase", ("supabase", "postgres", "sql")),
    ("unity", ("unity",)),
    ("webos", ("webos", "lg", "tv")),
    ("ios", ("ios", "iphone", "expo", "react native", "swift", "apple")),
    ("slack", ("slack",)),
    ("gemini", ("gemini", "llm", "google ai")),
    ("genie", ("genie",)),
    ("ui-research", ("ui", "ux", "interface", "screen", "design", "website", "app")),
    ("saas-pitch-deck", ("pitch", "deck", "slides", "presentation", "pptx")),
    ("n8n", ("n8n",)),
)


def fold(text):
    """Lowercase, accent-free text."""
    raw = unicodedata.normalize("NFKD", str(text or ""))
    return "".join(c for c in raw if not unicodedata.combining(c)).lower()


def _stem(word):
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 3 and word.endswith("s") and not word.endswith(("ss", "us", "is", "js", "os")):
        return word[:-1]
    return word


def tokenize(text):
    return [
        _stem(w)
        for w in re.findall(r"[a-z0-9]+", fold(text))
        if (len(w) > 2 or w in ("3d", "2d", "ui", "ux", "tv", "ai")) and w not in _STOP
    ]


def expand_concepts(text):
    low = fold(text)
    return " ".join(words for rx, words in _CONCEPT_RX if rx.search(low))


def _names(value):
    """Return a clean ordered list of names from a list or a comma-separated string."""
    if value is None:
        return []
    seq = re.split(r"[,;\n]", value) if isinstance(value, str) else (value if isinstance(value, (list, tuple, set)) else [])
    out = []
    for item in seq:
        raw = item.get("name") or item.get("server") if isinstance(item, dict) else item
        for part in re.split(r"[,;\n]", str(raw or "")):
            name = part.strip().strip("`*\"' ")
            if name and name.lower() not in {n.lower() for n in out}:
                out.append(name)
    return out


normalize_names = _names


def _read_skill_text(path):
    """Return (frontmatter, headings plus opening lines) for one SKILL.md."""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            raw = f.read(HEAD_BYTES)
    except OSError:
        return "", ""
    raw = raw.lstrip("\ufeff")
    front, body = "", raw
    if raw.startswith("---"):
        end = raw.find("\n---", 3)
        if end != -1:
            front, body = raw[3:end], raw[end + 4:]
    heads = " ".join(re.findall(r"^#{1,3}\s+(.+)$", body, re.M))
    return front, f"{heads} {body[:900]}"


def _load_full_descriptions(skills_root):
    """Optional {skill: full description} map, kept when a user shortened the visible ones."""
    path = os.environ.get("FOXSWARM_SKILL_DESCRIPTIONS") or os.path.join(
        str(skills_root or ""), "skills-router", "scripts", "descriptions_completes.json"
    )
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return {str(k).lower(): str(v) for k, v in data.items()} if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _finish_index(docs):
    df = {}
    for doc in docs:
        for tok in doc["weights"]:
            df[tok] = df.get(tok, 0) + 1
    total = max(1, len(docs))
    # Thresholds follow the catalog size: a rare word weighs less when only ten skills are installed.
    return {"docs": docs, "idf": {t: math.log(1.0 + total / n) for t, n in df.items()}, "scale": min(1.0, math.log(1.0 + total) / 5.7)}


def _add(weights, tokens, value):
    for tok in tokens:
        if weights.get(tok, 0.0) < value:
            weights[tok] = value


def build_skill_index(discovered_skills, skills_root=""):
    """Index every discovered skill by name, descriptions, headings and opening lines."""
    full = _load_full_descriptions(skills_root)
    docs = []
    for rec in (discovered_skills or {}).values():
        if not isinstance(rec, dict) or not rec.get("name"):
            continue
        name, folder = str(rec["name"]), str(rec.get("folder") or rec["name"])
        if name.lower() in _SELF or folder.lower() in _SELF:
            continue
        front, body = _read_skill_text(rec.get("path") or "")
        long_desc = full.get(folder.lower()) or full.get(name.lower()) or ""
        weights = {}
        _add(weights, tokenize(body), 0.35)
        _add(weights, tokenize(f"{front} {long_desc}"), 1.0)
        _add(weights, tokenize(rec.get("description") or ""), 1.6)
        _add(weights, tokenize(f"{name} {folder}"), 3.0)
        docs.append({
            "name": name,
            "folder": folder,
            "path": str(rec.get("path") or ""),
            "description": str(rec.get("description") or ""),
            "name_tokens": set(tokenize(f"{name} {folder}")),
            "weights": weights,
            "size": max(1, len(weights)),
        })
    return _finish_index(docs)


def build_tool_index(installed_mcps, studio_blend=None):
    """Index every enabled MCP server by name, tool names and studio usage notes."""
    notes = {}
    for entry in (studio_blend or {}).get("mandatory_mcp_servers") or []:
        if isinstance(entry, dict) and entry.get("server"):
            notes[str(entry["server"]).lower()] = f"{entry.get('when') or ''} {' '.join(entry.get('tools') or [])}"
    docs = []
    for name, rec in (installed_mcps or {}).items():
        if not isinstance(rec, dict):
            continue
        tools = rec.get("tool_map") if isinstance(rec.get("tool_map"), dict) else {}
        note = notes.get(str(name).lower(), "")
        weights = {}
        _add(weights, tokenize(rec.get("about") or ""), 0.6)
        _add(weights, tokenize(" ".join(tools).replace("_", " ")), 1.0)
        _add(weights, tokenize(note), 1.4)
        _add(weights, tokenize(str(name).replace("-", " ")), 3.0)
        docs.append({"name": str(name), "tools": tools, "weights": weights, "size": max(1, len(weights)), "in_studio": bool(note)})
    return _finish_index(docs)


def build_query(track, mission="", stack_text=""):
    """Weighted query: the track speaks first, the mission and the workspace stack give context."""
    track = track if isinstance(track, dict) else {}
    own = " ".join(str(track.get(k) or "") for k in ("name", "strategy", "deliverable_contract"))
    query = {}
    _add(query, tokenize(mission)[:160], 0.35)
    _add(query, tokenize(expand_concepts(mission)), 0.6)
    _add(query, tokenize(stack_text), 0.8)
    _add(query, tokenize(track.get("owned_scope") or ""), 0.6)
    _add(query, tokenize(own), 1.0)
    _add(query, tokenize(expand_concepts(own)), 1.5)
    _add(query, tokenize(track.get("name") or ""), 1.6)
    return query


def _score(doc, query, idf):
    hits = 0
    total = 0.0
    for tok, q_weight in query.items():
        d_weight = doc["weights"].get(tok)
        if d_weight:
            weak = tok in _WEAK
            total += q_weight * d_weight * idf.get(tok, 1.0) * (0.3 if weak else 1.0)
            hits += 1 if d_weight >= 1.0 and not weak else 0
    return total / (1.0 + 0.12 * math.log(doc["size"])), hits


def _stack_allowed(doc, haystack):
    names = {doc["name"].lower(), doc.get("folder", "").lower()}
    for prefix, needles in _STACK_GATES:
        if any(f"-{prefix}-" in f"-{n}-" for n in names) and not any(
            re.search(r"(?<![a-z0-9])" + re.escape(n) + r"(?![a-z0-9])", haystack) for n in needles
        ):
            return False
    return True


def match_skills(index, track, mission="", stack_text="", studio_blend=None, limit=AUTO_SKILLS):
    """Return {"assigned": [...], "extra": [...], "unknown": [...]} for one track.

    Requested names are all kept (no ceiling); automatic matches complete them.
    """
    docs = (index or {}).get("docs") or []
    by_name = {}
    for doc in docs:
        by_name[doc["folder"].lower()] = doc
        by_name[doc["name"].lower()] = doc
    assigned, unknown = [], []
    for name in _names((track or {}).get("skills")):
        doc = by_name.get(name.lower())
        if doc is None:
            unknown.append(name)
        elif doc not in assigned:
            assigned.append(doc)

    blend = studio_blend or {}
    core = {s.lower() for s in blend.get("mandatory_local_skills") or []}
    situational = blend.get("situational_local_skills") or {}
    side = {s.lower() for group in (situational.values() if isinstance(situational, dict) else [situational]) for s in group or []}
    query = build_query(track, mission, stack_text)
    haystack = fold(" ".join([
        " ".join(str(v) for v in (track or {}).values() if isinstance(v, str)), mission, stack_text,
        expand_concepts(f"{mission} {' '.join(str(v) for v in (track or {}).values() if isinstance(v, str))}"),
    ]))
    # The stack says where the work happens, not what it is about: "expo" alone picks no skill.
    stack_words = set(tokenize(stack_text)) | {"react", "native", "expo", "mobile"}
    strong_words = {t for t, w in query.items() if w >= 0.6} - _WEAK - stack_words
    focus = {t for t, w in query.items() if w >= 1.5} - _WEAK - stack_words
    ranked, fitting, backbone = [], [], []
    for doc in docs:
        if doc in assigned or not _stack_allowed(doc, haystack):
            continue
        score, hits = _score(doc, query, index["idf"])
        low = {doc["name"].lower(), doc["folder"].lower()}
        in_core, in_side = bool(low & core), bool(low & side)
        score *= 1.3 if in_core else (1.2 if in_side else 1.0)
        if in_core:
            backbone.append((score, doc))
        if not hits:
            continue
        ranked.append((score, doc))
        # A lone shared word is a coincidence: ask for the subject in the name, the studio, or several hits.
        on_focus = sum(1 for t in focus if doc["weights"].get(t, 0.0) >= 1.6)
        if doc["name_tokens"] & strong_words or ((in_core or in_side) and hits >= 2) or on_focus >= 2 or hits >= 4:
            fitting.append((score, doc))
    for rows in (ranked, fitting, backbone):
        rows.sort(key=lambda pair: (-pair[0], pair[1]["name"]))
    least = 6.0 * (index or {}).get("scale", 1.0)
    floor = max(least, 0.45 * fitting[0][0]) if fitting else 0.0
    room = max(limit, 3 + len(assigned)) - len(assigned)
    picked = [doc for i, (score, doc) in enumerate(fitting) if score >= floor or (i < 3 and score >= max(least, 0.25 * fitting[0][0]))][:room]
    # A track never starts empty-handed: the craft skills of its studio complete a thin match.
    for _, doc in backbone:
        if len(assigned) + len(picked) >= 3:
            break
        if doc not in picked:
            picked.append(doc)
    hint_floor = max(0.66 * least, 0.2 * ranked[0][0]) if ranked else 0.0
    extra = [doc for score, doc in ranked if score >= hint_floor and doc not in picked][:EXTRA_SKILLS]
    return {"assigned": assigned + picked, "extra": extra, "unknown": unknown}


def match_tools(index, track, mission="", stack_text="", limit=AUTO_TOOLS):
    """Return the enabled MCP servers (with their best tools) that fit one track."""
    docs = (index or {}).get("docs") or []
    by_name = {d["name"].lower(): d for d in docs}
    wanted = [by_name[n.lower()] for n in _names((track or {}).get("tools")) if n.lower() in by_name]
    query = build_query(track, mission, stack_text)
    ranked = []
    for doc in docs:
        if doc in wanted:
            continue
        score, hits = _score(doc, query, index["idf"])
        if hits:
            ranked.append((score * (1.4 if doc["in_studio"] else 1.0), doc))
    ranked.sort(key=lambda pair: (-pair[0], pair[1]["name"]))
    floor = max(2.5 * min(1.0, (index or {}).get("scale", 1.0) * 1.8), 0.4 * ranked[0][0]) if ranked else 0.0
    chosen = wanted + [doc for score, doc in ranked if score >= floor][: max(0, max(limit, 2 + len(wanted)) - len(wanted))]
    out = []
    for doc in chosen:
        scored = []
        for raw, exposed in doc["tools"].items():
            toks = set(tokenize(raw.replace("_", " ")))
            scored.append((sum(query.get(t, 0.0) for t in toks), exposed))
        scored.sort(key=lambda pair: -pair[0])
        out.append({"server": doc["name"], "tools": [name for value, name in scored[:4] if value > 0.0]})
    return out


def assign_toolkits(angles, skill_index, tool_index, mission="", stack_text="", studio_blend=None):
    """Match skills and tools for every track, in order."""
    kits = []
    for angle in angles or []:
        kit = match_skills(skill_index, angle, mission, stack_text, studio_blend)
        kit["tools"] = match_tools(tool_index, angle, mission, stack_text)
        kits.append(kit)
    return kits


def merge_toolkits(kits, limit=None):
    """Union of several track toolkits, most shared skills first (for the Lead, Jury and Improver)."""
    count, order, tools = {}, [], {}
    for kit in kits or []:
        for doc in kit.get("assigned") or []:
            if doc["name"] not in count:
                order.append(doc)
            count[doc["name"]] = count.get(doc["name"], 0) + 1
        for tool in kit.get("tools") or []:
            tools.setdefault(tool["server"], tool)
    order.sort(key=lambda d: -count[d["name"]])
    extra = []
    for kit in kits or []:
        for doc in kit.get("extra") or []:
            if doc["name"] not in count and doc not in extra:
                extra.append(doc)
    return {"assigned": order[:limit] if limit else order, "extra": extra[:EXTRA_SKILLS], "tools": list(tools.values()), "unknown": []}


def _skill_names(docs, root):
    """Compact list: bare names under the shared root, full path for skills living elsewhere."""
    base = os.path.normcase(os.path.normpath(root)) if root else ""
    out = []
    for doc in docs:
        parent = os.path.normcase(os.path.normpath(os.path.dirname(os.path.dirname(doc["path"])))) if doc["path"] else ""
        shared = parent == base and os.path.basename(doc["path"]) == "SKILL.md"
        out.append(doc["folder"] if (not doc["path"] or shared) else f"{doc['name']} ({doc['path']})")
    return out


def format_toolkit_block(kit, skills_root="", catalog_path="", role="build"):
    """Render the toolkit lines injected in one agent brief ('' when nothing is installed)."""
    kit = kit or {}
    names = _skill_names(kit.get("assigned") or [], skills_root)
    extra = _skill_names(kit.get("extra") or [], skills_root)
    tools = [f"{t['server']} ({', '.join(t['tools'])})" if t.get("tools") else t["server"] for t in kit.get("tools") or []]
    if not names and not extra and not tools:
        return ""
    where = f" (each at {os.path.join(skills_root, '<name>', 'SKILL.md')})" if skills_root and (names or extra) else ""
    lead = {
        "build": "Read these skills in full BEFORE building, in one batched read_file, then apply them (skip one only if it is clearly off topic)",
        "lead": "Read the skills that govern what you integrate, fix or re-render, then apply them",
        "judge": "Skills the builders were told to apply; open the ones that define the craft you are judging",
    }[role]
    lines = ["Your Toolkit (installed on this machine, matched to this work)"]
    if names:
        lines.append(f"- {lead}{where}: {', '.join(names)}")
    if extra and role != "judge":
        lines.append(f"- Also relevant: {', '.join(extra)}")
    if tools and role != "judge":
        lines.append(f"- MCP tools to prefer over improvising: {'; '.join(tools)}")
    if role != "judge":
        catalog = f" Full catalog: {catalog_path}" if catalog_path else ""
        lines.append(f"- No ceiling: use any other installed skill or tool that raises the result.{catalog} List what you really used in `skills_applied`.")
    return "\n".join(lines)


def build_catalog(angles, kits, skill_index, tool_index):
    """Full catalog written to the run folder: every installed skill and tool, plus each assignment."""
    lines = ["# FoxSwarm toolkit catalog", "", "## Assigned per track", ""]
    for angle, kit in zip(angles or [], kits or []):
        lines.append(f"- {angle.get('name')}: skills {', '.join(d['name'] for d in kit['assigned']) or '(none)'}; tools {', '.join(t['server'] for t in kit['tools']) or '(none)'}")
    lines += ["", "## Every installed skill", ""]
    lines += [f"- {d['name']}: {d['description'][:160]} ({d['path']})" for d in sorted((skill_index or {}).get("docs") or [], key=lambda d: d["name"].lower())]
    lines += ["", "## Every enabled MCP server", ""]
    lines += [f"- {d['name']}: {', '.join(d['tools'].values())[:600]}" for d in sorted((tool_index or {}).get("docs") or [], key=lambda d: d["name"].lower())]
    return "\n".join(lines).replace("\u2014", "-").replace("\u2013", "-") + "\n"


# ---------------------------------------------------------------------------
# LAUNCH PROOF: AN APP IS NOT DONE UNTIL IT HAS BEEN SEEN STARTING
# ---------------------------------------------------------------------------
_APP_EXTS = frozenset(
    ".html .css .scss .sass .less .js .mjs .cjs .jsx .ts .tsx .mts .vue .svelte .astro .json .swift .kt "
    ".gd .tscn .tres .gdshader .godot .cs .glsl .wgsl .glb .gltf".split()
)
_TEST_PATH_RE = re.compile(r"(?:^|/)(?:tests?|__tests__|e2e|docs)/|\.(?:test|spec)\.[a-z]+$", re.I)
_LAUNCH_STEPS = {
    "expo": "bundle iOS AND Android with `npx expo export` into a temporary folder (exit 0), then open the app (web version or emulator) and save a screenshot; if neither can open it, write opened=false: bundling alone never validates the app",
    "web": "start or build the site, open it in a headless browser, check zero page error, and save a screenshot",
    "electron": "start the app offscreen, check zero startup error, and save a screenshot",
    "godot": "run the project headless for a few seconds (exit 0, zero script error) and save a frame",
    "extension": "load the unpacked extension in a headless browser, check zero error, and save a screenshot",
}


def _read_package(folder):
    try:
        with open(os.path.join(folder, "package.json"), "r", encoding="utf-8", errors="ignore") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _runnable_kind(folder):
    """Return the kind of runnable app rooted exactly at folder, or ''."""
    has = lambda name: os.path.isfile(os.path.join(folder, name))  # noqa: E731
    if has("project.godot"):
        return "godot"
    pkg = _read_package(folder)
    deps = {str(k).lower() for sec in ("dependencies", "devDependencies") for k in (pkg.get(sec) or {})}
    scripts = pkg.get("scripts") if isinstance(pkg.get("scripts"), dict) else {}
    if "expo" in deps:
        return "expo"
    if "electron" in deps:
        return "electron"
    if has("manifest.json"):
        try:
            with open(os.path.join(folder, "manifest.json"), "r", encoding="utf-8", errors="ignore") as f:
                if "manifest_version" in json.load(f):
                    return "extension"
        except (OSError, ValueError, TypeError):
            pass
    if deps & {"next", "vite", "react-dom", "vue", "svelte", "astro", "nuxt", "@angular/core"} and scripts.keys() & {"dev", "start", "build", "preview"}:
        return "web"
    return "web" if has("index.html") else ""


_BACKEND_DIRS = frozenset({"server", "backend", "scripts", "migrations", "prisma", "supabase", "db", "database", "tools"})
_BACKEND_EXTS = frozenset({".js", ".mjs", ".cjs", ".ts", ".mts", ".json"})
_API_ROUTE_RE = re.compile(r"^(?:src/)?(?:app|pages)/api/", re.I)
_GENERATED_DIRS = frozenset({"node_modules", "dist", "build", "out", "coverage", "__pycache__", "venv"})


def _rel_path(path, base):
    """Path relative to base with forward slashes, or '' when it lies outside base."""
    try:
        rel = os.path.relpath(path, base).replace("\\", "/")
    except ValueError:
        return ""
    return "" if rel == ".." or rel.startswith("../") else rel


def _expand_folder(folder):
    """Every source file under a listed folder, without generated or hidden folders."""
    found = []
    for current, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if d.lower() not in _GENERATED_DIRS and not d.startswith(".")]
        found.extend(os.path.join(current, name) for name in files)
    return found


def _is_backend_only(path, root, kind):
    """True for a server-side script of a packaged web or Expo app that its launch commands never run."""
    if kind not in ("web", "expo") or os.path.splitext(path)[1].lower() not in _BACKEND_EXTS:
        return False
    pkg = _read_package(root)
    if not pkg:
        return False
    rel = _rel_path(path, root)
    top = rel.split("/")[0].lower() if "/" in rel else ""
    if not (top in _BACKEND_DIRS or _API_ROUTE_RE.match(rel)):
        return False
    scripts = pkg.get("scripts") if isinstance(pkg.get("scripts"), dict) else {}
    launch = " ".join(str(scripts.get(k) or "") for k in ("dev", "start", "build", "preview")).lower()
    return not (top in _BACKEND_DIRS and re.search(rf"(?<![\w-]){re.escape(top)}[/\\]", launch))


def _owning_app(start, base):
    """Walk up from start to the nearest runnable app: (kind, root) or None."""
    home = os.path.normcase(os.path.expanduser("~"))
    folder = start
    for _ in range(8):
        if not folder or os.path.normcase(folder) == home:
            return None
        kind = _runnable_kind(folder)
        if kind:
            return kind, folder
        parent = os.path.dirname(folder)
        if parent == folder or os.path.normcase(folder) == os.path.normcase(base) or os.path.exists(os.path.join(folder, ".git")):
            return None
        folder = parent
    return None


def find_runnable_targets(work_dir, files_touched=None):
    """Find every runnable app that owns a changed file (or the workspace itself).

    Returns a list of {"kind", "root", "files", "base"}. Tests, docs and backend scripts need no launch.
    """
    base = os.path.abspath(work_dir) if work_dir else ""
    active = []
    for raw in files_touched or []:
        text = str(raw or "").strip()
        if not text:
            continue
        full = os.path.abspath(text if os.path.isabs(text) else os.path.join(base, text))
        planned_folder = text.replace("\\", "/").endswith("/") and not os.path.isdir(full)
        for path in _expand_folder(full) if os.path.isdir(full) else [full]:
            # Only folders inside the workspace count: a parent called docs/ exempts nothing.
            rel = _rel_path(path, base) if base else ""
            rel = (rel or path.replace("\\", "/")) + ("/" if planned_folder else "")
            if not _TEST_PATH_RE.search(rel) and (planned_folder or os.path.splitext(path)[1].lower() in _APP_EXTS):
                active.append(os.path.join(path, "") if planned_folder else path)
    if files_touched is None:
        app = _owning_app(base, base)
        return [{"kind": app[0], "root": app[1], "files": [], "base": base}] if app else []
    targets, owners = {}, {}
    for path in active:
        start = os.path.dirname(path)
        if start not in owners:
            owners[start] = _owning_app(start, base)
        if not owners[start]:
            continue
        kind, root = owners[start]
        if _is_backend_only(path, root, kind):
            continue
        target = targets.setdefault(os.path.normcase(root), {"kind": kind, "root": root, "files": [], "base": base})
        target["files"].append(path)
    return list(targets.values())


def find_runnable_target(work_dir, files_touched=None):
    """First runnable app that owns the changed files, or None."""
    return next(iter(find_runnable_targets(work_dir, files_touched)), None)


_SCREENSHOT_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"})
_ARCHIVE_MANIFEST_NAME = "launch_proof_archive.json"
_BACKSTAGE_DIR_NAMES = frozenset({"before_after", "round_visuals"})


def launch_proof_rule(proof_path, kind=""):
    """Instruction for the agent that owns final verification (only the known kind when there is one)."""
    steps = _LAUNCH_STEPS.get(kind) or "; ".join(f"{name}: {how}" for name, how in _LAUNCH_STEPS.items())
    proof_dir = os.path.dirname(str(proof_path or ""))
    shot_target = os.path.join(proof_dir, "launch_proof.png") if proof_dir else "runs/<run_id>/launch_proof.png"
    return (
        "LAUNCH PROOF: if the changed files belong to a runnable app, site, game or extension, really start it AFTER your last edit "
        f"({steps}), silently and with a bounded timeout. "
        f"Save the launch proof screenshot directly inside the run directory ({shot_target}, outside the Git project tree so pre-finish cleanup or rollback never deletes it). "
        f"Then write {proof_path} as JSON: "
        '{"kind", "command", "exit_code", "opened", "screenshot", "errors": [], "limits"} '
        "(pointing `screenshot` to that run-directory file, e.g. `launch_proof.png` or its full path in the run directory). "
        'When you changed several apps, start each one, save a screenshot per app inside the run directory, and write {"proofs": [one object per app, each with its own "root" folder]}. '
        "`opened` is true only if you saw it run; `limits` states in one plain sentence what could not be tested (for example no real phone). "
        "Without it the Jury score is capped at 80/100."
    )


def _is_within_dir(path, base_dir):
    """True when realpath(path) lies inside or equals realpath(base_dir)."""
    if not path or not base_dir:
        return False
    try:
        real_base = os.path.realpath(base_dir)
        real_path = os.path.realpath(path)
        return os.path.commonpath([real_base, real_path]) == real_base
    except (OSError, ValueError):
        return False


def _is_valid_screenshot_file(path):
    """True when path is an existing non-empty image file."""
    if not path or os.path.splitext(path)[1].lower() not in _SCREENSHOT_EXTS:
        return False
    try:
        return os.path.isfile(path) and os.path.getsize(path) > 0
    except OSError:
        return False


def _safe_join_existing_file(base_dir, rel_path, require_image=False):
    """Safely resolve a relative path under base_dir (blocking '..' segments/escape) if it exists as a file."""
    if not base_dir or not rel_path or os.path.isabs(rel_path):
        return ""
    norm_rel = str(rel_path).replace("\\", "/")
    if ".." in norm_rel.split("/"):
        return ""
    cand = os.path.join(base_dir, norm_rel.replace("/", os.sep))
    if not _is_within_dir(cand, base_dir):
        return ""
    real_cand = os.path.realpath(cand)
    if require_image:
        return real_cand if _is_valid_screenshot_file(real_cand) else ""
    try:
        return real_cand if (os.path.isfile(real_cand) and os.path.getsize(real_cand) > 0) else ""
    except OSError:
        return ""


def _resolve_relative_in_run_dir(run_dir, rel_shot):
    """Safely resolve rel_shot inside run_dir, also handling a 'runs/<run_id>/...' prefix."""
    if not run_dir or not rel_shot or os.path.isabs(rel_shot):
        return ""
    raw_norm = str(rel_shot).replace("\\", "/")
    if ".." in raw_norm.split("/"):
        return ""
    hit = _safe_join_existing_file(run_dir, raw_norm, require_image=True)
    if hit:
        return hit
    norm = re.sub(r"^(?:\./)+", "", raw_norm)
    run_name = os.path.basename(os.path.normpath(run_dir))
    runs_parent = os.path.basename(os.path.dirname(os.path.normpath(run_dir)))
    for prefix in (f"{runs_parent}/{run_name}/", f"{run_name}/"):
        if run_name and norm.lower().startswith(prefix.lower()):
            trimmed = norm[len(prefix):]
            if trimmed:
                hit = _safe_join_existing_file(run_dir, trimmed, require_image=True)
                if hit:
                    return hit
    return ""


def _archive_key(target):
    root = (target or {}).get("root") or ""
    return os.path.normcase(os.path.realpath(root)) if root else ""


def _archive_filename(target, src_path, single=True):
    ext = os.path.splitext(src_path or "")[1].lower()
    if ext not in _SCREENSHOT_EXTS:
        ext = ".png"
    if single:
        return f"launch_proof_screenshot{ext}"
    root = (target or {}).get("root") or "app"
    slug = re.sub(r"[^a-z0-9_-]+", "_", os.path.basename(os.path.normpath(root)).lower()).strip("_") or "app"
    digest = hashlib.sha256(_archive_key(target).encode("utf-8", errors="ignore")).hexdigest()[:6]
    return f"launch_proof_screenshot_{slug[:24]}_{digest}{ext}"


def _read_archive_manifest(run_dir):
    if not run_dir:
        return {}
    path = os.path.join(run_dir, _ARCHIVE_MANIFEST_NAME)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_archive_manifest(run_dir, manifest):
    if not run_dir or not os.path.isdir(run_dir):
        return
    path = os.path.join(run_dir, _ARCHIVE_MANIFEST_NAME)
    tmp_path = f"{path}.tmp.{os.getpid()}"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(manifest, f, indent=2, sort_keys=True)
        os.replace(tmp_path, path)
    except OSError:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass


def _mirror_launch_screenshot(run_dir, src_path, target, raw_shot, proof_time, single=True):
    """Copy a verified launch screenshot into run_dir without touching launch_proof.json."""
    if not run_dir or not os.path.isdir(run_dir) or not _is_valid_screenshot_file(src_path):
        return src_path
    dest_name = _archive_filename(target, src_path, single=single)
    dest_path = os.path.join(run_dir, dest_name)
    try:
        if os.path.normcase(os.path.realpath(src_path)) != os.path.normcase(os.path.realpath(dest_path)):
            tmp_path = f"{dest_path}.tmp.{os.getpid()}"
            shutil.copy2(src_path, tmp_path)
            os.replace(tmp_path, dest_path)
        manifest = _read_archive_manifest(run_dir)
        manifest[_archive_key(target)] = {
            "shot": str(raw_shot or ""),
            "archived_name": dest_name,
            "proof_mtime": float(proof_time),
        }
        _write_archive_manifest(run_dir, manifest)
        return os.path.realpath(dest_path)
    except OSError:
        return src_path


def _is_backstage_run_file(path, run_dir):
    rel = _rel_path(os.path.realpath(path), os.path.realpath(run_dir))
    if not rel:
        return False
    return bool({p.lower() for p in rel.split("/")[:-1]} & _BACKSTAGE_DIR_NAMES)


def _find_surviving_rendered_screenshot(run_dir, raw_shot, rendered_artifacts, newest_code_mtime=0.0, single=True):
    """Locate a fresh surviving screenshot inside run_dir from rendered_artifacts after project cleanup."""
    if not run_dir or not os.path.isdir(run_dir) or not rendered_artifacts:
        return ""
    shot_base = os.path.basename(str(raw_shot or "").replace("\\", "/")).lower()
    shot_stem = os.path.splitext(shot_base)[0]
    fresh_candidates = []
    seen = set()
    for raw_art in rendered_artifacts:
        text = str(raw_art or "").strip()
        if not text:
            continue
        if os.path.isabs(text):
            if not _is_within_dir(text, run_dir):
                continue
            resolved = os.path.realpath(text)
            if not _is_valid_screenshot_file(resolved):
                continue
        else:
            resolved = _resolve_relative_in_run_dir(run_dir, text)
            if not resolved:
                continue
        key = os.path.normcase(resolved)
        if key in seen or _is_backstage_run_file(resolved, run_dir):
            continue
        seen.add(key)
        try:
            mtime = os.path.getmtime(resolved)
        except OSError:
            continue
        if newest_code_mtime > 0.0 and (mtime + 2.0) < newest_code_mtime:
            continue
        fresh_candidates.append((mtime, resolved))
    if not fresh_candidates:
        return ""
    if shot_base:
        exact = [item for item in fresh_candidates if os.path.basename(item[1]).lower() == shot_base]
        if exact:
            exact.sort(key=lambda item: (-item[0], item[1]))
            return exact[0][1]
    if not single:
        return ""
    matched = []
    for mtime, cand in fresh_candidates:
        name_low = os.path.basename(cand).lower()
        stem_low = os.path.splitext(name_low)[0]
        if len(shot_stem) >= 3 and len(stem_low) >= 3 and (shot_stem in stem_low or stem_low in shot_stem):
            rank = 3
        elif "launch" in name_low or "proof" in name_low:
            rank = 2
        else:
            continue
        matched.append((rank, mtime, cand))
    if not matched:
        return ""
    matched.sort(key=lambda item: (-item[0], -item[1], item[2]))
    return matched[0][2]


def _resolve_launch_screenshot(
    proof_path,
    target,
    raw_shot,
    proof_time,
    single=True,
    rendered_artifacts=None,
    newest_code_mtime=0.0,
    archive=True,
):
    """Resolve and optionally archive a launch screenshot across run_dir, target root, archive, and rendered_artifacts."""
    run_dir = os.path.dirname(os.path.abspath(proof_path)) if proof_path else ""
    direct = ""
    if os.path.isabs(raw_shot):
        real_abs = os.path.realpath(raw_shot)
        if _is_valid_screenshot_file(real_abs):
            direct = real_abs
    else:
        direct = _resolve_relative_in_run_dir(run_dir, raw_shot)
        if not direct:
            direct = _safe_join_existing_file(target["root"], raw_shot, require_image=True)
        if not direct and target.get("base") and target["base"] != target["root"]:
            direct = _safe_join_existing_file(target["base"], raw_shot, require_image=True)
    if direct:
        if archive and run_dir and not _is_within_dir(direct, run_dir):
            return _mirror_launch_screenshot(run_dir, direct, target, raw_shot, proof_time, single=single)
        return direct
    if run_dir:
        entry = _read_archive_manifest(run_dir).get(_archive_key(target))
        try:
            entry_mtime = float(entry.get("proof_mtime", -1.0)) if isinstance(entry, dict) else -1.0
        except (TypeError, ValueError):
            entry_mtime = -1.0
        if (
            isinstance(entry, dict)
            and entry.get("shot") == raw_shot
            and abs(entry_mtime - float(proof_time)) <= 1.0
        ):
            archived = _safe_join_existing_file(run_dir, str(entry.get("archived_name") or ""), require_image=True)
            if archived:
                return archived
        surviving = _find_surviving_rendered_screenshot(
            run_dir,
            raw_shot,
            rendered_artifacts,
            newest_code_mtime=newest_code_mtime,
            single=single,
        )
        if surviving:
            if archive:
                return _mirror_launch_screenshot(run_dir, surviving, target, raw_shot, proof_time, single=single)
            return surviving
    return ""


def _select_proof(data, target, single):
    """Pick the proof that belongs to this app; a proof without root is only clear when one app changed."""
    entries = data if isinstance(data, list) else data.get("proofs") if isinstance(data, dict) and "proofs" in data else [data]
    entries = [e for e in entries if isinstance(e, dict)] if isinstance(entries, list) else []
    same = lambda p: os.path.normcase(os.path.realpath(p))  # noqa: E731
    for entry in entries:
        root = str(entry.get("root") or "").strip()
        if root and same(os.path.join(target.get("base") or target["root"], root)) == same(target["root"]):
            return entry
    return entries[0] if single and len(entries) == 1 and not str(entries[0].get("root") or "").strip() else None


def archive_launch_proof_screenshots(proof_path, targets, rendered_artifacts=None):
    """Mirror any valid launch proof screenshots into run_dir before cleanup or rollback can delete them."""
    if not proof_path or not targets or not os.path.isfile(proof_path):
        return []
    result = check_launch_proofs(proof_path, targets, rendered_artifacts=rendered_artifacts)
    apps = result.get("apps") if isinstance(result, dict) and isinstance(result.get("apps"), list) else [result]
    return [r["screenshot"] for r in apps if isinstance(r, dict) and r.get("ok") and r.get("screenshot")]


def check_launch_proofs(proof_path, targets, rendered_artifacts=None):
    """Every changed app needs its own valid proof; the first failure decides."""
    results = [
        check_launch_proof(proof_path, t, single=len(targets) == 1, rendered_artifacts=rendered_artifacts)
        for t in targets or []
    ]
    if len(results) < 2:
        return results[0] if results else check_launch_proof(proof_path, None)
    failed = [r for r in results if not r["ok"]]
    out = dict(failed[0] if failed else results[0])
    out["apps"] = results
    if failed:
        out["reason"] = "; ".join(f"{os.path.basename(r['root'])}: {r['reason']}" for r in failed)
    return out


def check_launch_proof(proof_path, target, single=True, rendered_artifacts=None):
    """Validate the launch proof file against the runnable target (no token cost)."""
    if not target:
        return {"required": False, "ok": True, "reason": "", "limits": "", "kind": ""}
    out = {"required": True, "ok": False, "reason": "", "limits": "", "kind": target["kind"], "root": target["root"]}
    try:
        proof_time = os.path.getmtime(proof_path)
        with open(proof_path, "r", encoding="utf-8-sig") as f:
            proof = json.load(f)
    except OSError:
        out["reason"] = f"nobody proved that this {target['kind']} app starts"
        return out
    except ValueError:
        out["reason"] = "the launch proof file is not valid JSON"
        return out
    proof = _select_proof(proof, target, single)
    if proof is None:
        out["reason"] = f"no launch proof names this {target['kind']} app"
        return out
    out["limits"] = str(proof.get("limits") or "").strip()[:240]
    out["command"] = str(proof.get("command") or "").strip()[:240]
    out["opened"] = proof.get("opened") is True
    errors = [str(e).strip() for e in proof.get("errors") or [] if str(e).strip()] if isinstance(proof.get("errors"), list) else [str(proof.get("errors"))]
    newest = 0.0
    for path in target.get("files") or []:
        try:
            newest = max(newest, os.path.getmtime(path))
        except OSError:
            continue
    shot = str(proof.get("screenshot") or "").strip()
    resolved_shot = ""
    if not out["command"]:
        out["reason"] = "the launch proof names no command"
    elif proof.get("exit_code") != 0 or isinstance(proof.get("exit_code"), bool):
        out["reason"] = f"the app did not start cleanly (exit code {proof.get('exit_code')})"
    elif errors:
        out["reason"] = f"the app reported an error at startup: {errors[0][:160]}"
    elif shot and not (
        resolved_shot := _resolve_launch_screenshot(
            proof_path,
            target,
            shot,
            proof_time,
            single=single,
            rendered_artifacts=rendered_artifacts,
            newest_code_mtime=newest,
            archive=(newest <= proof_time and out["opened"]),
        )
    ):
        out["reason"] = "the launch screenshot does not exist on disk"
    elif newest > proof_time:
        out["reason"] = "the code changed after the launch proof, so it must be started again"
    elif not out["opened"]:
        out["reason"] = "the app builds but nobody saw it open"
        if target["kind"] == "expo":
            out["reason"] += ", so it must be tested on a phone"
    else:
        out["ok"] = True
        if resolved_shot:
            out["screenshot"] = resolved_shot
        if target["kind"] == "expo" and not out["limits"]:
            out["limits"] = "a real phone."
    return out


def format_launch_line(result):
    """One line for the Jury and the final report."""
    if not (result or {}).get("required"):
        return ""
    if not result["ok"]:
        return f"Launch proof: MISSING ({result['reason']})."
    if result.get("apps"):
        return " ".join(format_launch_line(r) for r in result["apps"])
    limits = f" Not tested: {result['limits']}" if result.get("limits") else ""
    return f"Launch proof: {result['kind']} seen running with `{result['command']}`.{limits}"
