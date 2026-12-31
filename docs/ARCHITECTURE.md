# FoxSwarm Architecture

FoxSwarm is a native Antigravity plugin that combines an adaptive multi-agent orchestration engine with a read-only, real-time monitoring UI across two native host surfaces: the Right Side Aux Pane (`Sidecar`) and the Full-Screen Left Sidebar (`MCP App`).

The architecture enforces a strict separation between the **write-side orchestration plane** (Python workflow engine executing inside Antigravity `run_workflow`) and the **read-only observation plane** (Node.js shared engine powering both the HTTP sidecar and stdio MCP App).

---

## System Topology

```mermaid
flowchart TD
  subgraph Host["Antigravity Host"]
    Chat["Main Conversation"]
    AuxPane["Right Aux Pane (Sidecar WebView)"]
    GlobalApp["Left Sidebar Global View (MCP App Iframe)"]
    Brain["~/.gemini/antigravity/brain/{convId}/transcript.jsonl"]
    Meta["annotations/*.pbtxt + conversation_summaries.db"]
  end

  subgraph WritePlane["Orchestration Plane (Python stdlib)"]
    Skill["skills/foxswarm/SKILL.md"]
    WF["scripts/foxswarm_workflow.py"]
    Core["scripts/foxswarm_core.py"]
    ExtMods["8 Runtime Sibling Modules (fastpath, pipeline, probes_ext, contracts, memory, visual_diff, harness_guards, lesson_attribution)"]
    Studios["studios/studio_profiles.json"]
    GitSafe["Isolated GIT_INDEX_FILE + Non-Git Backups"]
  end

  subgraph RunStore["Portable Run State (~/.gemini/foxswarm/)"]
    Runs["runs/{run_id}/ (live_events.jsonl, arena_state.json, brief.md, tracks/)"]
    Latest["runs/latest_run.json"]
    Mem["memory/ (lessons_learned.md, lessons_events.jsonl, lessons_store.json)"]
  end

  subgraph ReadPlane["Read-Only Observation Plane (Node.js ESM)"]
    Backend["shared/backend_core.mjs"]
    Sidecar["sidecars/foxswarm/main.mjs (HTTP / sidecar_sdk)"]
    McpSrv["mcp/foxswarm_app_server.mjs (MCP stdio)"]
    Bundle["ui/foxswarm.html (Offline MCP App Bundle)"]
  end

  Chat -->|"run_workflow"| WF
  Skill -.->|"dispatch contract"| Chat
  WF --> Core
  WF --> ExtMods
  Core --> ExtMods
  Core --> Studios
  Core --> GitSafe
  WF -->|"append JSONL + atomic checkpoints"| Runs
  WF -->|"atomic pointer"| Latest
  WF -->|"domain lessons"| Mem

  Runs -->|"read-only (statKey cached)"| Backend
  Latest -->|"read-only"| Backend
  Brain -->|"read-only (head/tail bounded)"| Backend
  Meta -->|"read-only (pbtxt + node:sqlite)"| Backend

  Backend --> Sidecar
  Backend --> McpSrv
  Sidecar -->|"SSE /api/stream, ETag GET, 206 Range & /api/jury-note"| AuxPane
  McpSrv -->|"ui://foxswarm/app.html + callServerTool"| GlobalApp
  Bundle -.->|"served by"| McpSrv
```

---

## Repository Component Map

| Path | Runtime / Stack | Role |
| --- | --- | --- |
| `plugin.json` | Antigravity manifest | Registers plugin identity (`foxswarm`, v1.4.0), icon (`assets/logo.svg`), and suggested prompts. |
| `mcp_config.json` | Antigravity MCP config | Registers the stdio MCP App server (`node ${PLUGIN_ROOT}/mcp/foxswarm_app_server.mjs`). |
| `package.json` | Node.js `>=22.5.0` ESM (`"type": "module"`) | Declares `engines.node >=22.5.0` and only two runtime dependencies: `@modelcontextprotocol/sdk` and `@modelcontextprotocol/ext-apps`. |
| `skills/foxswarm/SKILL.md` | Agent skill prompt | Defines `/foxswarm` activation, Systematic Jury Rule with adaptive sizing (Focused 1-Specialist + 2-Judge vs 2 to 50+ builders), Turn-1 launch plan, and Focused/Multi-Track Fast-Start defaults. |
| `skills/foxswarm/scripts/foxswarm_workflow.py` | Python 3 stdlib (`run_workflow`) | Async pipeline (Stage 0 to Stage 3), Focused 1-Specialist bypass, `SharedTranscriptPoller` O(1) watchdog execution, Stage 3 incremental preflight cache with rollback invalidation, `final_render_ready`, live Jury notes injection, Jury/Improver rounds, rollback, and final telemetry output. |
| `skills/foxswarm/scripts/foxswarm_core.py` | Python 3 stdlib (zero third-party deps) | Pure-Python core library: `resolve_execution_mode()` (including `"focused"`), `is_request_already_sharpened()` (aliased as `is_brief_already_sharpened()`), studio detection, ecosystem auto-discovery, RAM wave sizing, 0-token incremental preflight probes (fingerprinted by `(realpath, mtime_ns, size)` + local HTML asset deps), `scan_agent_transcripts_batch`, Jury note helpers (`load_jury_notes`, `mark_jury_notes_status`, `format_jury_notes_block`), Git checkpoints, non-Git backups, and memory persistence. |
| `skills/foxswarm/scripts/foxswarm_fastpath.py` | Python 3 stdlib | Zero-side-effect fast-path resolver: `can_use_workspace_share()` pre-checks Git worktree eligibility and `resolve_direct_disjoint_write()` validates direct disjoint disk-write safety before Stage 2 launch. |
| `skills/foxswarm/scripts/foxswarm_pipeline.py` | Python 3 stdlib (`asyncio`) | Pipelined Stage 2 wave executor (`run_wave_with_pipelined_groups()`) overlapping early 8-10 Group Synthesis with slower wave workers while preserving deterministic `wave_angles` ordering and safe exception/cancellation handling. |
| `skills/foxswarm/scripts/foxswarm_probes_ext.py` | Python 3 stdlib + bounded subprocess | Extended 0-token preflight probes: cached JS/MJS/CJS syntax (`probe_js_syntax_files`), bounded TypeScript typecheck (`probe_typescript_tsc`), cross-platform personal path leak scanner (`scan_personal_path_leaks`), and mechanical blocker triage (`classify_mechanical_preflight_blockers`). |
| `skills/foxswarm/scripts/foxswarm_contracts.py` | Python 3 stdlib (`ast` + `re`) | Sub-second cross-module import/export contract drift checker (`check_cross_module_contracts`, `format_contract_drift_block`) across JS/MJS/CJS/TS/TSX and Python with zero false positives on external packages or `import type`. |
| `skills/foxswarm/scripts/foxswarm_memory.py` | Python 3 stdlib | Stack-aware persistent memory token extraction (`extract_task_stack_tokens`) and deterministic relevance ranking (`rank_memory_lessons`) over `lessons_learned.md` with stable tie-breaking and empty-memory fallback. |
| `skills/foxswarm/scripts/foxswarm_visual_diff.py` | Python 3 stdlib (+ optional `PIL`) | Strictly backstage Round 1 vs Round 2+ visual snapshotting and before/after diff sheet builder (`snapshot_round_visuals`, `build_backstage_before_after_sheets`, `format_backstage_diff_block`) under `<run_dir>/tracks/round_visuals/` and `<run_dir>/tracks/before_after/` for Jury judges only (never mutates `rendered_artifacts` or UI state). |
| `skills/foxswarm/scripts/foxswarm_harness_guards.py` | Python 3 stdlib | Zero-dependency runtime guards behind `FOXSWARM_HARNESS_GUARDS`: verdict-leakage tripwire, default-on blind candidate IDs (`FOXSWARM_BLIND_IDS=1`, rollback `0`), `RunLedger`, `compute_run_identity` (`SHA-256[:16]`), `promote_gate`, diversity collapse check, `parse_optional_score`, cross-platform `atomic_lockfile`, and `scrub_personal_paths`. |
| `skills/foxswarm/scripts/foxswarm_lesson_attribution.py` | Python 3 stdlib | Additive lesson lifecycle sidecar (`lessons_events.jsonl` + rebuildable `lessons_store.json`) behind `LESSON_ATTRIBUTION_MODE=auto\|off\|shadow\|enforce` (default `auto`: cold-start `shadow`, graduates to `enforce` at `>= 5` outcome events or `>= 1` quarantined lesson) with 10% deterministic holdout lift, Beta-LCB decay, quarantine-before-probation lifecycle, Jaccard dedup, polarity conflict suppression, and `--as-of` replay. |
| `skills/foxswarm/scripts/foxswarm_toolkit.py` | Python 3 stdlib | Per-track skill and MCP matching over everything installed (`build_skill_index`, `assign_toolkits`, `format_toolkit_block`, `build_catalog` writing `runs/<run_id>/toolkit.md`) and the 0-token launch proof (`find_runnable_target`, `check_launch_proof`) for Expo, web, Electron, Godot, and browser extension targets. |
| `skills/foxswarm/scripts/foxswarm_eval_fixtures.py` | Python 3 stdlib (test-only) | Deterministic 0-token evaluation fixture runner verifying gates `E1` to `E7` with zero host state reads. |
| `skills/foxswarm/studios/studio_profiles.json` | JSON (`schema_version: "5.5"`) | Declarative registry of 9 domain studio profiles with detection keywords, workspace signals, skills/MCP mappings, quality gates, rubrics, and anti-patterns. |
| `shared/backend_core.mjs` | Node.js `>=22.5` ESM + built-in `node:sqlite` | Run indexer, incremental transcript parser with solo-turn mascot fidelity, `computeSnapshotDelta`/`applySnapshotDelta` delta engine, visual-only `final_render` + `jury_chat_open` + `jury_notes` resolver, conversation-scoped snapshot builder, continuous multi-run merger, Jury pillar aggregator, and safe artifact reader. |
| `sidecars/foxswarm/main.mjs` & `sidecar.json` | Node.js ESM + `sidecar_sdk` | RAM-preloaded Sidecar HTTP server powering the Aux Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), Shared SSE Watcher Hub, `/api/run?sinceEtag=` delta serving, HTTP `206` Range video streaming, CSRF-protected `/api/jury-note`, and `--standalone` HTTP server for local QA. |
| `mcp/foxswarm_app_server.mjs` | Node.js ESM + MCP SDK | Stdio MCP server exposing `open_foxswarm` (global sidebar entrypoint), `ui://foxswarm/app.html`, and 7 app-only tools (5 read/prefs + 2 scoped Jury note tools). |
| `ui/shell.html`, `ui/app.js`, `ui/graph.js`, `ui/styles.css` | Vanilla JS / CSS / SVG | 4-tab live monitor (`Overview`, `Members`, `Graph`, `Jury`), unified Option C Dynamic Island (Needs-you & Final render ready), smooth in-place 366ms Jury score bar patching, visual-only Final Render viewer, scoped Jury feedback chat, and dual `Steps`/`Network` SVG graph engine. |
| `ui/bridge_entry.mjs` & `ui/build_ui.mjs` | Bun bundler + `@modelcontextprotocol/ext-apps` | Dual-transport runtime bridge (`window.ArenaBridge`) with transparent per-run incremental delta cache/merge and build script producing the single-file offline `ui/foxswarm.html` bundle under a 4 MiB ceiling. |

---

## 1. Adaptive Skill and Orchestration Engine

### Entrypoint and Zero-Dependency Core Loading

When a user triggers `/foxswarm`, the host orchestrator emits an uncollapsed launch plan with a direct `[Open FoxSwarm](sidecar://foxswarm/foxswarm/)` link and calls `run_workflow` in the same assistant turn (`t=0s`) pointing to `skills/foxswarm/scripts/foxswarm_workflow.py`.

`foxswarm_workflow.py` dynamically resolves and loads `foxswarm_core.py` via `importlib.util.spec_from_file_location` with zero hardcoded user paths, checking in order:
1. Explicit workflow overrides: `args["foxswarm_core_path"]`, `args["arena_core_path"]`, or `FOXSWARM_CORE_PATH`.
2. Sibling `foxswarm_core.py` beside `foxswarm_workflow.py`.
3. Standard plugin and global skill directories under `~/.gemini/config/plugins/*/skills/foxswarm/scripts/` and `~/.gemini/config/skills/foxswarm/scripts/`.

`foxswarm_core.py` uses only the Python standard library (`ast`, `ctypes`, `difflib`, `fnmatch`, `importlib`, `json`, `os`, `pathlib`, `re`, `shutil`, `subprocess`, `tempfile`, `unicodedata`). Opportunistic tools (`ruff`, `tsc`, `playwright`, `ffmpeg`, `ffprobe`, `PIL`) are detected dynamically and degrade cleanly when absent.

### Modular Engine Extensions (8 Runtime Modules + Eval Runner)

Both `foxswarm_core.py` and `foxswarm_workflow.py` import 8 focused runtime sibling modules relative to `Path(__file__).resolve().parent` (matching `_resolve_foxswarm_core_path`) so scripts run identically regardless of active CWD, paired with a standalone 0-token evaluation fixture runner:

1. **Workspace Fast-Path (`foxswarm_fastpath.py`)**: `can_use_workspace_share()` and `resolve_direct_disjoint_write()` verify Git worktree share eligibility and direct disjoint disk-write rollback safety upfront with zero side effects.
2. **Pipelined Wave Synthesis (`foxswarm_pipeline.py`)**: `run_wave_with_pipelined_groups()` flushes early worker tracks and overlaps 8-10 Group Synthesis with slower peers while preserving exact deterministic `wave_angles` ordering and safe cancellation/error isolation.
3. **Extended Preflight Probes (`foxswarm_probes_ext.py`)**: `probe_js_syntax_files()`, `probe_typescript_tsc()`, `scan_personal_path_leaks()`, and `classify_mechanical_preflight_blockers()` catch JS/TS syntax, leaked personal home paths, and mechanical blockers silently via `CREATE_NO_WINDOW` subprocesses.
4. **Cross-Module Contract Drift (`foxswarm_contracts.py`)**: `check_cross_module_contracts()` and `format_contract_drift_block()` validate local JS/MJS/CJS/TS/TSX and Python imports/exports in under 1s using `ast` and regex, ignoring third-party packages and TypeScript `import type` syntax.
5. **Stack-Aware Memory Ranking (`foxswarm_memory.py`)**: `extract_task_stack_tokens()` and `rank_memory_lessons()` surface the top-K most relevant persistent lessons per task, active studio, and touched files with deterministic tie-breaking.
6. **Backstage-Only Visual Diffs (`foxswarm_visual_diff.py`)**: `snapshot_round_visuals()`, `build_backstage_before_after_sheets()`, and `format_backstage_diff_block()` write round snapshots and before/after sheets exclusively under `<run_dir>/tracks/round_visuals/` and `<run_dir>/tracks/before_after/` for Jury `read_file` auditing; they NEVER mutate `rendered_artifacts`, `final_render_ready`, or UI state.
7. **Harness Reliability Guards (`foxswarm_harness_guards.py`)**: Zero-dependency stdlib guards (`FOXSWARM_HARNESS_GUARDS=1` default) enforcing verdict-leakage validation (`validate_experience_entry`), default-on deterministic blind candidate IDs (`FOXSWARM_BLIND_IDS=1`), `RunLedger`, `compute_run_identity` (`SHA-256[:16]`), `promote_gate`, `parse_optional_score`, cross-platform `atomic_lockfile`, and `scrub_personal_paths`.
8. **Lesson Attribution Engine (`foxswarm_lesson_attribution.py`)**: Additive sidecar (`lessons_events.jsonl` + rebuildable `lessons_store.json`) under `LESSON_ATTRIBUTION_MODE=auto` (cold-start `shadow`, graduating automatically to `enforce` at `>= 5` outcome events or `>= 1` quarantined lesson via `resolve_effective_attribution_mode()`) with 10% holdout lift, Beta-LCB decay, quarantine-before-probation lifecycle, Jaccard dedup, polarity conflict suppression, and `--as-of` replay.
9. **0-Token Evaluation Fixtures (`foxswarm_eval_fixtures.py`, test-only)**: Standalone stdlib suite verifying reliability gates `E1` to `E7` in `< 0.5 s` with zero tokens and zero host state reads.

### Portable Storage and Environment Overrides

All mutable workflow state lives outside the target repository under `~/.gemini/foxswarm/` by default, preventing workspace pollution and keeping `git status` clean. Every path supports an environment variable override:

| Variable | Default Location | Purpose |
| --- | --- | --- |
| `FOXSWARM_ROOT` | Parent of `scripts/` | Skill root containing `studios/studio_profiles.json`. |
| `FOXSWARM_DATA_DIR` | `~/.gemini/foxswarm` | Root directory for runs and persistent memory. |
| `FOXSWARM_RUNS_DIR` | `<FOXSWARM_DATA_DIR>/runs` | Per-run telemetry, checkpoints, briefs, tracks, and backups. |
| `FOXSWARM_MEMORY_FILE` | `<FOXSWARM_DATA_DIR>/memory/lessons_learned.md` | Domain-tagged lessons carried across runs. |
| `FOXSWARM_BRAIN_DIR` | `~/.gemini/antigravity/brain` | Antigravity conversation logs for live transcript correlation. |
| `FOXSWARM_SKILLS_ROOT` | `~/.gemini/config/skills` | Global skills directory scanned during Stage 0 discovery. |
| `FOXSWARM_SKILLS_INDEX` | Sibling `skills_index.md` (optional) | Fallback skill index if dynamic scan returns empty. |
| `FOXSWARM_PLUGINS_DIR` | `~/.gemini/config/plugins` | Enabled plugins scanned for skills and MCP definitions. |
| `FOXSWARM_MCP_REGISTRY` | `~/.gemini/mcp-servers/mcp-lazy-gateway/data/registry.json` | Optional lazy-gateway registry (silently skipped if absent). |
| `FOXSWARM_PREFS_FILE` | `<pluginRoot>/.cache/ui_prefs.json` | Cross-conversation UI preference persistence (`ARENA_PREFS_FILE` alias). |

For runtime reliability feature flags (`FOXSWARM_HARNESS_GUARDS`, `FOXSWARM_BLIND_IDS`, `LESSON_ATTRIBUTION_MODE`, `FOXSWARM_GROUP_SYNTH_THRESHOLD`, `FOXSWARM_STRICT_EXPERIENCE`), see [Troubleshooting & FAQ](TROUBLESHOOTING.md).

### On-Disk Run Layout

Each workflow execution allocates a unique `run_id` formatted as `YYYYMMDD_HHMMSS_<task_slug>_<4-hex>` (`create_run_id`) and writes structured artifacts into `<FOXSWARM_RUNS_DIR>/<run_id>/`:

```text
~/.gemini/foxswarm/
├── memory/
│   ├── lessons_learned.md          # Domain-tagged persistent lessons (max 12/studio, 60 total)
│   ├── lessons_events.jsonl        # Append-only lesson attribution & outcome event log
│   └── lessons_store.json          # Rebuildable lifecycle projection (active/probation/quarantined)
└── runs/
    ├── latest_run.json             # Atomic pointer updated at run start, goal update, and completion
    └── <run_id>/
        ├── live_events.jsonl       # Append-only telemetry stream consumed by the live UI
        ├── arena_state.json        # Atomic crash-safe checkpoint (Stage 1, Stage 2, every Stage 3 round)
        ├── brief.md                # Full project dossier (optional deep reference for sub-agents)
        ├── tracks/                 # Lossless disk handoffs (track_*.md, group_p*_g*.md, champion_r*.md)
        │   ├── round_visuals/      # Backstage-only per-round image snapshots (never shown in UI)
        │   └── before_after/       # Backstage-only Round 1 vs 2+ Jury diff sheets (never in final_render)
        ├── jury_notes.jsonl        # Append-only live Jury feedback notes (queued -> seen_by_jury)
        ├── jury_attachments/       # Sanitized user image attachments referenced by Jury notes
        ├── visual_ab/              # Optional headless PNG A/B variants (stored outside target repo)
        └── backups/                # Non-Git file snapshots (pre_run_disjoint/, round_<n>/)
```

`save_checkpoint()` writes `arena_state.json` atomically via `tempfile.mkstemp` + `os.replace` (`_atomic_write_text`) and calls `prune_old_runs(max_runs=20)` so disk usage remains bounded.

### Live Event Protocol (`live_events.jsonl`)

Every line in `live_events.jsonl` is compact, dash-sanitized JSON (`{"ts": "<UTC ISO ms>", "run_id": "...", "type": "...", "data": {...}}`). The engine emits 14 event types:

- Lifecycle: `run_started`, `phase_started`, `goal_updated`, `plan_ready`, `run_finished`
- Worker execution: `wave_progress`, `agent_started`, `agent_finished`, `agent_stalled`
- Steering and verification: `followup_injected`, `ab_decision`, `preflight_done`, `final_render_ready`, `round_judged`

A successful `agent_finished` event carries `tokens` (`input_tokens`, `output_tokens`, `cache_read_tokens`) when the harness exposes `tokens_used`. Phase shares compare fresh tokens (input + output): cached prefixes are re-read on every step and would otherwise hide which phase does the work. The harness reports `0` for failed or interrupted calls, so those are counted as not measured.

### Focused Execution Mode (1 Specialist + 2 Independent Judges)

`resolve_execution_mode()` in `foxswarm_core.py` resolves `execution_mode="focused"` explicitly or automatically when `execution_mode="auto"` receives exactly `1` preplanned track in `args["tracks"]`. `fast_start_enabled = len(preplanned_tracks) >= 1` and `is_request_already_sharpened()` (aliased as `is_brief_already_sharpened()`) allow single-track Fast-Start whenever explicit `owned_scope`/`deliverable_contract` and `verification_checks` are present (still rejecting raw or vague prompts). When `execution_mode == "focused"` and `len(raw_angles) == 1`, `foxswarm_workflow.py` executes the single specialist directly on disk in Stage 2, persists lossless handoffs to `tracks/track_1.md` and `champion_r1.md`, bypasses Stage 2 Group Synthesis and redundant Lead Integrator merge, then runs Stage 3 0-token preflight probes, `final_render_ready` emission, independent Jury (`>= 2` judges by default), and the Stage 3 Surgical Improver loop normally.

### Resilience, Worker Routing, and Anti-Hang Watchdog

`safe_run_agent()` and `safe_call_stateful_agent()` wrap every Antigravity `agent(...)` invocation with four resilience layers:

1. **Worker Type Routing (`resolve_worker_type_name`)**: Routes read-only intermediate group synthesis (`stage_2_semi`) to the sandboxed `research` agent type whenever no write or external access is required; automatically falls back once to `self` if the host harness rejects `type_name`.
2. **Workspace Fallback (`is_workspace_share_error`)**: If `share` workspace mode cannot be provisioned (for example, unsupported worktree or non-Git folder), retries once on `inherit` with explicit patch-only instructions so shared files are never edited concurrently.
3. **Transient Transport Retry (`is_transient_transport_error`)**: Retries transient network/API faults (HTTP 404/429/500/502/503/504, rate limits, connection resets, deadline exceeded) up to `2` times with exponential backoff (`2s`, `4s`).
4. **Active Stall Watchdog (`await_with_stall_watchdog` + `SharedTranscriptPoller`)**: Uses a run-scoped O(1) `SharedTranscriptPoller` backed by `scan_agent_transcripts_batch` (one shared `brain_dir` scan per `10.0s` poll tick across all concurrent workers, tracking `transcript.jsonl`, `transcript_full.jsonl`, and sibling `../tasks/*.log` `(st_mtime_ns, st_size)` signatures via `conversation_id` or `[ARENA_TAG run=<run_id> agent=<agent_key>]` with bounded head-tag caching) and separates `initial_think_timeout_s` from post-activity `stall_timeout_s`.

| Phase | Standard Stall Timeout | Standard Hard Timeout | Heavy Media (`video_motion` / `3d_webgl`) Stall | Heavy Media Hard |
| --- | --- | --- | --- | --- |
| `pre_jury` | `240s` | `720s` | `300s` | `900s` |
| `judge` | `270s` | `720s` | `330s` | `900s` |
| `stage_1` / `director` / `grounding` | `300s` | `780s` | `300s` | `780s` |
| `semi` (Group Synthesis) | `360s` | `1080s` | `360s` | `1080s` |
| `improve` | `270s` | `1200s` | `600s` | `2400s` |
| `compete` | `420s` | `1500s` | `600s` | `2400s` |
| `synth` / `visual_ab` / focused `compete` | `480s` | `1800s` | `660s` | `2700s` |
| Default fallback | `360s` | `1200s` | `360s` | `1200s` |

`improve` rounds also record soft `no_file_change_s` telemetry alongside the `270s` standard / `600s` heavy-media idle stall ceilings.

When an agent exceeds its stall or hard ceiling, `AgentStallError` cancels the hung coroutine cleanly, emits `agent_stalled`, and (when `recover_on_stall=True`) runs at most `1` focused recovery attempt (preserving `1.0x` ceilings on unoverridden heavy-media runs so long exports are not killed faster, and applying `0.75x` tightened ceilings on standard or explicitly overridden runs). If recovery also fails, peer waves continue unblocked and the incomplete track is explicitly handed to the Lead Integrator for direct takeover.

All local probe subprocesses execute through `run_subprocess_bounded()` with `CREATE_NO_WINDOW` on Windows and guaranteed process-tree termination on timeout (`taskkill /F /T /PID` on Windows plus `proc.kill()`), preventing visible pop-up windows or orphaned child processes.

---

## 2. Sidecar HTTP Server (`sidecars/foxswarm/`)

`sidecars/foxswarm/main.mjs` runs in two modes from the same route handlers:
- **Native Antigravity Sidecar mode (default)**: Imports `SidecarApp` and `Response` from `sidecar_sdk`, configured by `sidecars/foxswarm/sidecar.json` (`restart_policy: "always"`, `has_web_ui: true`, `agent_permissions.allows_user_interactions: false`, and `views[0].entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE"`).
- **Standalone HTTP mode**: `node sidecars/foxswarm/main.mjs --standalone --port 4389` binds a standard Node.js `http.createServer` instance on `127.0.0.1` for isolated local QA and visual captures. `--demo` also prints the URL of the built-in demo run, `--host <address>` binds another address (with a warning outside loopback), and `--help` lists the flags.

### Zero-I/O Static RAM Preloading

At startup, `buildStaticAssets()` reads `ui/shell.html`, `ui/styles.css`, `ui/graph.js`, `ui/app.js`, `assets/logo.svg`, and all mascot sprites under `assets/mascots/` (`11` animated `.webm`/`.webp` + `1` static awake `px_repos.webp`, and `11` sleeping `_sleep.webp`) into an in-memory `Map` once, computes an 8-character SHA-1 asset version (`window.__ARENA_ASSET_VER__`), exposes available animated `.webm` keys (`window.__ARENA_VIDEO_MASCOTS__`), and pre-warms both `ensureSqliteReady()` and `listRuns()`.

Versioned static assets (`/styles.css`, `/graph.js`, `/app.js`, `/mascots/*`) are served from RAM with `Cache-Control: public, max-age=31536000, immutable`. In native Sidecar mode, `/` injects `<script src="/preload.js"></script>` so `window.sidecar` is available synchronously before application scripts run.

### HTTP API Routes and Live SSE + ETag Transport

API endpoints use `Cache-Control: no-store` and remain read-only except for synced UI toggles (`/api/prefs`) and CSRF-protected scoped Jury feedback notes (`/api/jury-note`):

| Route | Query Parameters | Response |
| --- | --- | --- |
| `GET /api/health` | None | `{"ok":true,"service":"foxswarm"}` |
| `GET /api/runs` | `convId` (or `conversationId`), `strict` (`1`/`true`) | `{ runs, conversationId, rootConversationId, chatTitle, scoped, uiPrefs }` |
| `GET /api/run` | `runId` (required), `etag` (optional), `sinceEtag` (optional), `demoStep` (optional) | Full snapshot with composite `etag` and `ui_prefs`, lightweight `{ delta: true, base_etag, etag, patch }` when `sinceEtag` matches cached base (automatic full-snapshot fallback on mismatch), or `{"unchanged":true}` on ETag hit (404 `run_not_found` if missing). |
| `GET /api/chat` | `runId`, `agentId`, `convId` | Plain-English translated timeline events and current activity for the target agent transcript. |
| `GET /api/artifact` | `runId`, `artifactId` | Streams allowlisted visual artifacts and Jury attachments with RFC HTTP `206 Partial Content` Range support (`Accept-Ranges: bytes`, `Content-Range`, `416`) for `.mp4` playback, sandboxed SVG headers, and traversal/NTFS ADS rejection. |
| `GET /api/prefs` | Optional `showSubagents`, `focusMode`, `hideInactive`, `graphView` (`steps`/`network`) | Reads or atomically updates synced UI preferences and returns `{ prefs }`. |
| `GET /api/stream` | Optional `runId` | `200 OK` Server-Sent Events stream (`text/event-stream; charset=utf-8`, `Cache-Control: no-cache`) backed by a ref-counted Shared SSE Watcher Hub emitting `event: ping` and debounced `event: update` notifications across concurrent subscribers with zero duplicate OS watchers and clean teardown on `req.on('close')`. |
| `POST /api/jury-note` | JSON `{ runId, text, timecode?, attachments? }` | CSRF-protected (`Origin`/`Sec-Fetch-Site` check, `403` on cross-site) append to `<run_dir>/jury_notes.jsonl` + sanitized base64 image saves under `jury_attachments/` with immediate ETag invalidation. |
| `DELETE /api/jury-note` | `runId`, `noteId` (`POST /api/jury-note/delete` fallback) | CSRF-protected removal permitted strictly while note `status === "queued"` (4xx once `seen_by_jury`), invalidating snapshot ETag. |

**Transport Design Note (Live SSE Push with Adaptive ETag Fallback):** In HTTP mode (Sidecar and standalone), `window.ArenaBridge.subscribe(opts, onEvent)` opens an `EventSource` to `/api/stream` (returning an `unsubscribe()` handle) so `ui/app.js` triggers an immediate `refresh(false)` on each `update` event while keeping low-frequency safety fallback polling (`8000 ms` when SSE is healthy). When SSE is unavailable or when running in MCP App stdio mode, `ui/app.js` falls back seamlessly to adaptive ETag polling against `/api/run?etag=...` (or `foxswarm_get_run`):
- **SSE healthy (HTTP)**: Instant push via `GET /api/stream` + `8000 ms` safety fallback poll.
- **Fallback / MCP App cadence**: `800 ms` while active (`running`) and `2500 ms` once finished, cancelled, or idle.
- **Zero-waste diffing**: Every snapshot carries a composite ETag `${snap.etag}|p${prefs.updatedAt}`. When neither run files, transcripts, nor preferences changed, the backend returns `{"unchanged":true}` in under 1 ms and the frontend skips DOM reconciliation entirely.

Combining debounced `fs.watch` push notifications with identical composite ETag snapshot semantics delivers immediate HTTP updates while keeping zero leaked handles and full parity with MCP App stdio transport.

---

## 3. Global MCP App Server and Offline UI Bundle

### Stdio MCP App Server (`mcp/foxswarm_app_server.mjs`)

Registered in `mcp_config.json`, the MCP App server runs over `StdioServerTransport` using `@modelcontextprotocol/sdk` and serves the full-screen left-sidebar view without duplicating the Sidecar's right-pane entry (`aux_pane` is intentionally omitted here).

- **Resource (`ListResources` / `ReadResource`)**: Exposes `ui://foxswarm/app.html` (`mimeType: text/html;profile=mcp-app`, `_meta.ui.prefersBorder: false`), reading `ui/foxswarm.html` with `mtimeMs` caching.
- **Public Global Tool**: `open_foxswarm` (optional `runId`), carrying `_meta.ui.resourceUri = "ui://foxswarm/app.html"` and `_meta["com.google.antigravity/ui"].entrypoints = [{ type: "global", title: "FoxSwarm" }]`.
- **App-Only Tools (`_meta.ui.visibility: ["app"]`)**:
  - `foxswarm_list_runs` (`convId`, `strict`)
  - `foxswarm_get_run` (`runId`, `etag`, `demoStep`)
  - `foxswarm_get_chat` (`runId`, `agentId`, `convId`)
  - `foxswarm_get_artifact` (`runId`, `artifactId`, returns base64 `dataUri` for images or `stream_only` metadata for video deliverables)
  - `foxswarm_prefs` (`showSubagents`, `focusMode`, `hideInactive`, `graphView`)
  - `foxswarm_send_jury_note` & `foxswarm_delete_jury_note` (bridged via `ArenaBridge.sendJuryNote` / `deleteJuryNote` for live scoped Jury feedback)

### Single-File Offline Bundle (`ui/build_ui.mjs`)

Because MCP App HTML resources run in sandboxed iframes without external network access and are subject to SEP-1865 resource size limits (10 MiB protocol cap), `ui/build_ui.mjs` compiles a self-contained offline bundle into `ui/foxswarm.html`:

1. Bundles and minifies `ui/bridge_entry.mjs` (containing `@modelcontextprotocol/ext-apps`) via `bun build --bundle --minify --target=browser`.
2. Sanitizes all embedded scripts against `</script>` breakouts and forbidden long dashes (`\u2013`, `\u2014`).
3. Packs `11` animated + `1` static awake mascot sprite (`px_repos.webp`) and `11` dedicated sleeping sprites (`23` embedded WebP sprites total) into `window.ARENA_MASCOTS`, while leaving `window.ARENA_MASCOT_VIDEOS = {}` (zero base64 `.webm` videos).
4. Runs `extractFirstWebpFrame()` on each RIFF/WEBP buffer to extract lossless Frame 0 (preserving canvas dimensions, ICC profile, and alpha channel, setting single-pass static playback) so the entire HTML bundle remains strictly below the **4 MiB hard ceiling** (`MAX_BUNDLE_BYTES`). On-disk animated `.webp` and `.webm` files stay untouched for live serving by the Sidecar HTTP server.

### Dual-Transport Runtime Bridge (`ui/bridge_entry.mjs`) and Frontend (`ui/`)

`window.ArenaBridge.init()` selects the fastest available transport automatically:
1. **Sidecar HTTP (`0 ms`)**: Detects `window.sidecar` injected by `/preload.js`, routes API requests through `window.sidecar.fetch`, and enables native one-click conversation navigation via `window.sidecar.ui.toggleConversation(convId)`.
2. **Standalone HTTP (`0 ms`)**: Detects `http:`/`https:` origin and uses standard `fetch`.
3. **MCP App Iframe**: Connects via `@modelcontextprotocol/ext-apps` `App` over `postMessage` (`1500 ms` connect timeout), applies host theme/variables/fonts via `applyDocumentTheme`, `applyHostStyleVariables`, and `applyHostFonts`, and routes calls through `mcpApp.callServerTool(...)`.

The UI (`ui/shell.html`, `ui/app.js`, `ui/graph.js`) implements:
- **Strict per-conversation scoping**: Passes `strict=1` with `window.sidecar.conversationId` (or `?conversationId=`). Conversations without FoxSwarm activity display a calm sleeping-fox empty state and never leak agents from unrelated chats.
- **Dynamic Island (`#focusIslandShell` / `#focusIsland`)**: Single-surface Option C activity indicator (`buildFocusIslandPayload`) prioritizing Needs you (#1, `.is-needs-you`, amber dot, `"Needs you"` | `Chat` chevron via `#focusActionLabelText`, expanded `"Action needed"` + `"Open chat"` cue) > Final render ready (#2, `.is-render-ready`, emerald dot, `"Render ready"` | `Jury` chevron, expanded `"Final render ready"` + `"Jury stage"` footer + `"Open Jury"` cue, per-revision acknowledgment via `seenFinalRenderRev`) > active running agent (#3). Both Option C alert modes inherit the native 220px compact width with zero nested HTML pills, neutral monochrome borders/rails, `180 ms` hover-intent, `14px/14px` symmetry, and `0px` CLS.
- **4 Synchronized Tabs (`1-4` keyboard shortcuts)**:
  - `Overview`: Swarm-styled reformulated goal card with inline phase mini-headers (`Prep`, `Builders`, `Groups`, `Champion`, `Jury` with tabular `done/total` counters when tasks span `>= 2` phases), accessible clickable mascot buttons (`.task-mascot-btn`) opening the matching agent chat or Jury tab, calm `Recovered by Integrator` task reconciliation, current-run Jury score hero card (shown only once the current run's Jury finishes), and grouped agent status list (`Needs you` pinned first, `Orchestrator`, `Active`, and completed agents) with enlarged pixel mascot tiles.
  - `Members`: Complete team directory with filters and compact wave accordions.
  - `Graph`: Interactive SVG renderer (`ui/graph.js`) supporting `Steps` (5-lane constellation: `Prep`, `Tracks`, `Groups`, `Champion`, `Jury`) and `Network` (radial hub-and-spoke topology with exchange counters), playback timeline scrubbing, `Current`/`History` scope toggle, `Hide inactive` live filter, and `prefers-reduced-motion` compliance.
  - `Jury`: Visual-only Final Render viewer (`#juryFinalRender`, `#juryFinalVideo`, `#juryFinalImg`, `#renderLightbox`; hidden on pure-code runs), `jury_chat_open`-scoped live feedback composer (`#juryChatBox`, `#juryNotesList`, `#juryAttachBtn`, `#juryPinTimeBtn`), Output Quality summary card with smooth in-place 366ms score & 3-pillar bar micro-transitions (`Engineering`, `Design`, `Polish`, `prefers-reduced-motion` safe), chronological round/verdict timeline, verified artifact previews, and collapsible `Previous jury runs` archive.

---

## 4. Shared Read-Only Transcript and Run Engine (`shared/backend_core.mjs`)

`shared/backend_core.mjs` is the single source of truth shared by both `sidecars/foxswarm/main.mjs` and `mcp/foxswarm_app_server.mjs`. Outside of atomic UI preference writes (`.cache/ui_prefs.json`) and CSRF-guarded live Jury feedback notes (`<run_dir>/jury_notes.jsonl` + `jury_attachments/`), it operates strictly read-only.

### Data Sources and `statKey` Caching

1. **Run Directories (`resolveRunsDirs`)**: Checks `FOXSWARM_RUNS_DIR` / `ARENA_RUNS_DIR`, or searches `~/.gemini/foxswarm/runs`, `<pluginRoot>/skills/foxswarm/runs`, `~/.gemini/config/skills/foxswarm/runs`, and backward-compatible fallback run directories.
2. **Agent Transcripts (`BRAIN_DIR`)**: Reads `~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`.
3. **Conversation Titles (`getConversationTitle`)**: Checks `<appData>/annotations/<convId>.pbtxt` first (decoding octal UTF-8 escape sequences via `decodePbtxtString` so live renames appear immediately), falling back to a read-only `node:sqlite` (`DatabaseSync(..., { readOnly: true })`) query on `<appData>/conversation_summaries.db`.

Every file-backed read is keyed by `statKey(path)` (`${mtimeMs}:${size}`) across dedicated in-memory caches (`_liveEventsCache`, `_arenaStateCache`, `_transcriptCache`, `_snapshotCache`, `_brainHeadCache`, `_continuousChatCache`, `_runsListCache`, `_convTitleCache`). Growing `transcript.jsonl` files larger than `262144` bytes (256 KB) use a bounded incremental offset cache (`size`, `mtimeMs`, `headFingerprint`, `parsedSteps`, `partialLine`) so appends parse only newly appended bytes via `openSync`/`readSync` (resetting cleanly to a full bounded read if the file shrinks, rotates, or its head bytes change), while brain discovery scans only the first 128 KB (`readHeadBytes`) once per modification, keeping hot refreshes below 1 ms.

### Deterministic Transcript Correlation

`attachBrainConversationIds()` links every FoxSwarm worker and judge card to its real Antigravity sub-agent conversation so clicking any agent opens its live transcript or native conversation pane:
1. **Primary (Deterministic, In-Flight Safe)**: Matches the trailing `[ARENA_TAG run=<run_id> agent=<agent_key>]` header injected by `foxswarm_core.attach_arena_tag()` into every sub-agent prompt.
2. **Secondary (Legacy Fallback)**: Matches sub-agent prompts within the run's time window using primary task tokens and role signatures, preventing cross-project bleed.

`readAgentTranscript()` translates raw `USER_INPUT`, `PLANNER_RESPONSE` (thinking, tool calls via `translateToolCall`, final responses), and `GENERIC` tool outputs into clean English activity timelines with all long dashes stripped.

### Snapshot Resolution Modes (`getRunSnapshot`)

| `runId` Format | Resolver | Behavior |
| --- | --- | --- |
| `chat_<rootConvId>` | `buildContinuousChatSnapshot` | Merges multiple sequential `/foxswarm` runs inside one conversation into a continuous timeline: merges agents, cumulative `experiment_log`, board posts, and artifacts, while keeping live status and active Jury verdicts scoped strictly to the latest run and archiving earlier runs in `previous_jury_runs`. |
| `<run_id>` | `buildRawRunSnapshot` + `overlayLiveParentChat` | Builds a single-run snapshot from `live_events.jsonl`, `arena_state.json`, and correlated brain transcripts, then overlays live parent-chat cancellation, `Needs you` blocked/approval status, and mid-run follow-up steering telemetry. |
| `live_<convId>` | `buildLiveConversationSnapshot` | Live fallback when `/foxswarm` activity is detected in the parent transcript (`conversationHasFoxSwarmActivity`) before `run_started` hits disk. |
| `demo_live_studio` | `buildDemoRunSnapshot` | Built-in offline demo snapshot supporting `demoStep` playback for UI testing. |

### Read-Only Engine Security Invariants

- **Strict Identifier Validation**: `isValidRunId` (`/^[A-Za-z0-9_.-]{3,160}$/`) and `isValidConvId` (`/^[0-9a-f-]{8,64}$/i`) reject path separators and `..` traversal segments before any path join.
- **Realpath Containment (`isInsideDir`)**: Resolves symlinks with `realpathSync` and verifies every transcript path remains strictly inside `BRAIN_DIR`.
- **Solo-Turn Mascot Fidelity**: `update_steps` tasks in solo turns (`is_solo_turn: true`, 0 sub-agents, including solo follow-ups overlaid onto finished tournaments) and unmatched Orchestrator tasks stay pinned to `directeur` / `Orchestrator` rather than keyword-matching specialist mascots, while spawned sub-agents and tournament tracks/judges retain exact specialist mascots.
- **Visual-Only Final Render & Scoped Jury Notes**: `final_render` resolves to `null` on pure-code runs and solo turns, and prioritizes video over screenshots (capped `<= 3` items, revision-tracked) on visual runs; `jury_chat_open` is `true` strictly while a visual run is actively running in Jury or Improver stages, and both `final_render.revision` and `jury_notes` changes invalidate the snapshot ETag.
- **Allowlisted Artifact Serving (`readSafeArtifact`)**: Serves only artifacts and Jury attachments indexed in the target run snapshot, supports HTTP `206` Range streaming for `.mp4` deliverables alongside `IMAGE_EXTS`, blocks path traversal and NTFS ADS streams, and enforces sandboxed headers on SVG responses.
- **Jury Pillar Computation (`computeJuryPillars`)**: Averages real multi-judge `score_engineering`, `score_design`, and `score_polish` sub-scores across verdicts, falling back per missing pillar to deterministic penalties from static checks, missing visual artifacts, and long-dash counts only for legacy verdicts lacking explicit sub-scores.

---

## 5. Git Checkpoint and Non-Git Rollback Safety

When `apply_to_workspace=True`, FoxSwarm protects the user's working tree against failed waves, stalled runs, and regressed Jury improvement rounds without touching Git history or staging state.

### Non-Destructive Isolated Git Index (`git_safety=True`)

If `is_git_repo(cwd)` returns true, `foxswarm_workflow.py` creates a private temporary directory (`tempfile.mkdtemp(prefix="arena_git_")`) holding an isolated `GIT_INDEX_FILE`:

1. **Snapshot (`snapshot_git_tree`)**:
   - Copies the repository's real `.git/index` into `temp_git_index` (leaving `.git/index`, `HEAD`, branches, stash, and `git log` completely untouched).
   - Runs `git add -A` and `git write-tree` with `GIT_INDEX_FILE=temp_git_index`, producing an immutable Git tree SHA covering both tracked and untracked files.
   - Records the exact file set via `git ls-tree -r --name-only -z <tree_sha>`.
   - Captured once pre-run (`pre_run_git_tree`, overlapped read-only with Stage 1 and awaited before Stage 2 mutates disk) and refreshed after every `KEEP` Jury round (`best_git_tree` + `best_git_files` persisted in `arena_state.json` for resume safety).
2. **Rollback (`restore_git_tree`)**:
   - Captures the current file set, computes `extra_files = current_files - target_files`, removes newly created untracked files from the regressed round, and prunes empty parent directories (`_prune_empty_parent_dirs`, stopping before `.git` and repo root).
   - Restores every file cleanly via `git checkout <target_tree_sha> -- .` using `GIT_INDEX_FILE=temp_git_index`.
3. **Diff Inspection (`get_git_diff_stat` & `build_preflight_change_digest`)**:
   - Computes changed-line digests and `git diff --stat <base_tree_sha> <cur_tree>` against `pre_run_git_tree` without creating temporary commits.
4. **Cleanup**:
   - The `finally:` block always removes `temp_git_dir` on completion, error, or cancellation.

### Non-Git File Backup Fallback (`backup_safety=True`)

When the workspace is not a Git repository (or `git_safety=False`):
- **Pre-run disjoint backup (`snapshot_owned_scopes_backup`)**: Before Stage 2 builders write in Direct Disjoint Disk Write Mode, copies all non-symlink files inside each validated `owned_scope` (verifying workspace containment via `_path_within` and skipping `SKIP_SCAN_DIRS`) to `<runs_dir>/<run_id>/backups/pre_run_disjoint/`.
- **Per-round `KEEP` backup**: Copies touched and scoped files to `<runs_dir>/<run_id>/backups/round_<idx>/`.
- **Rollback (`restore_workspace_files`)**: Restores saved backups automatically if all Stage 2 competitors fail or if a Stage 3 improvement round is marked `DISCARD`.

### Clean Cancellation and Crash Recovery

- The outer `except BaseException` block distinguishes user cancellation (`CancelledError`, `KeyboardInterrupt`, `GeneratorExit`, or `"cancel"` in message) from runtime errors, recording `status: "cancelled"` (or `"failed"`) in `arena_state.json`, emitting `run_finished`, and updating `latest_run.json`.
- Because `arena_state.json` checkpoints atomically after Stage 1, Stage 2, and every Stage 3 round, any interrupted run can be resumed cleanly by passing `resume_run_id="<run_id>"` in `Args`.
