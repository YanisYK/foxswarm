# Changelog

All notable changes to FoxSwarm will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Workspace Share Fast-Path & Direct Disjoint Resolver (`foxswarm_fastpath.py`)**: Added zero-side-effect `can_use_workspace_share()` and `resolve_direct_disjoint_write()` pre-checks so Stage 2 validates Git worktree eligibility and direct disjoint disk-write rollback protection before launching parallel builders.
- **Pipelined Wave & Early 8-10 Group Synthesis (`foxswarm_pipeline.py`)**: Added `run_wave_with_pipelined_groups()` to overlap early 8-10 Group Synthesis with slower concurrent wave workers while preserving deterministic `wave_angles` ordering and safe exception/cancellation handling.
- **Extended 0-Token Preflight Probes & Mechanical Blocker Triage (`foxswarm_probes_ext.py`)**: Added cached JS/MJS/CJS syntax probing (`probe_js_syntax_files`), bounded `CREATE_NO_WINDOW` TypeScript checking (`probe_typescript_tsc`), cross-platform personal path leak scanning (`scan_personal_path_leaks`), and deterministic mechanical blocker classification (`classify_mechanical_preflight_blockers`).
- **Cross-Module Contract Drift Detector (`foxswarm_contracts.py`)**: Added sub-second pure-stdlib `check_cross_module_contracts()` and `format_contract_drift_block()` (`ast` + regex) across JS/MJS/CJS/TS/TSX and Python with zero false positives on external packages or TypeScript `import type` syntax.
- **Stack-Aware Persistent Memory Ranking (`foxswarm_memory.py`)**: Added `extract_task_stack_tokens()` and `rank_memory_lessons()` to rank domain lessons by stack, studio, and touched-file relevance with deterministic tie-breaking and clean empty-memory fallback.
- **Backstage-Only Round Visual Diff Sheets (`foxswarm_visual_diff.py`)**: Added `snapshot_round_visuals()`, `build_backstage_before_after_sheets()`, and `format_backstage_diff_block()` generating Round 1 vs Round 2+ comparison sheets strictly under `<run_dir>/tracks/round_visuals/` and `<run_dir>/tracks/before_after/` for Jury judges only, never modifying `rendered_artifacts`, `final_render_ready`, or UI state.
- **CWD-Independent Sibling Loading, Verification & Docs**: Added CWD-independent sibling module loading across `foxswarm_core.py`/`foxswarm_workflow.py`, comprehensive unit/integration/UI-isolation tests (`test_54` through `test_60` in `skills/foxswarm/scripts/test_foxswarm.py`), and updated `docs/ARCHITECTURE.md` and `docs/WORKFLOW_STAGES.md`.

## [1.2.0] - 2026-12-18

### Added

- **Option C Monochrome Needs-You Dynamic Island Parity**: Unified `#focusIsland.is-needs-you` with `#focusIsland.is-render-ready` under one Option C macOS silhouette (native 220px compact width, monochrome border/shadow/rail, zero nested HTML pill, `#focusActionLabelText` switching `'Chat'` vs `'Jury'`, crisp 9px/10px semantic `.focus-live-dot`, `'Action needed'` expanded footer, and monochrome `var(--ar-fg)` `'Open chat'` / `'Open Jury'` cues) while preserving Priority #1 (`Needs you` > `Final render ready` > active agent).
- **Smooth In-Place Jury Score Micro-Transitions**: Added `computeJuryQualityModel` and `patchJuryQualityCardInPlace` in `ui/app.js` so `#juryCurveCard` updates numeric score, tone, delta pill, `.jq-pillar-fill` `scaleX`, and phase timings in place across rounds for the same run/target, letting `--score-spring` (366ms) animate cleanly with full `prefers-reduced-motion: reduce` fallback.
- **Incremental Snapshot Delta API (`sinceEtag`) & Shared SSE Watcher Hub**: Added `computeSnapshotDelta` / `applySnapshotDelta` in `shared/backend_core.mjs`, optional `sinceEtag` delta delivery with full-snapshot fallback on Sidecar `GET /api/run`, transparent per-run delta caching/merging in `ui/bridge_entry.mjs`, and a ref-counted Shared SSE Watcher Hub in Sidecar `GET /api/stream` to eliminate duplicate OS watchers across concurrent subscribers.
- **Incremental Preflight Artifact Fingerprinting & O(1) Shared Transcript Poller**: Added lossless `(realpath, mtime_ns, size)` caching across Stage 3 preflight probes (with local HTML `<script>`/`<link>` dependency tracking, per-file ruff failure parsing, failure eviction, and automatic cache clearing on DISCARD/rollback) and a run-scoped `SharedTranscriptPoller` + `scan_agent_transcripts_batch` in `foxswarm_core.py` / `foxswarm_workflow.py` replacing per-agent `brain_dir` loops with one shared scan per poll tick.
- **Focused 1-Specialist + 2-Judge Jury Mode (`execution_mode="focused"`) & Systematic Jury Rule**: Added `resolve_execution_mode()` support for `execution_mode="focused"` (and automatic resolution when `execution_mode="auto"` receives 1 preplanned track), Focused Fast-Start (`>= 1` sharpened track with explicit `owned_scope`, `deliverable_contract`, and `verification_checks`), Stage 2 Group Synthesis + Lead Integrator bypass (persisting lossless `tracks/track_1.md` and `champion_r1.md` directly into Stage 3 preflight probes, `final_render_ready`, `>= 2` independent judges, and the Surgical Improver loop), and codified the Systematic Jury Rule in `skills/foxswarm/SKILL.md` (reserving solo Orchestrator strictly for verbal Q&A, explanations, and Git/PR ops).
- **Visual-Only Final Render Viewer & HTTP 206 Range Streaming**: Added `final_render_ready` event emission and `final_render` snapshot state (`ready`, `kind`, `revision`, `primary`, capped `<= 3` `items`) rendered exclusively for visual deliverables in the Jury tab (`#juryFinalRender`, `#juryFinalVideo`, `#juryFinalImg`, `#renderLightbox`) while staying hidden on pure-code runs and solo turns; added RFC HTTP `206 Partial Content` Range streaming (`Accept-Ranges: bytes`, `Content-Range`, `416`) to Sidecar `/api/artifact` with path traversal, NTFS ADS, and SVG sandbox hardening, plus `stream_only` MCP artifact metadata.
- **Scoped Live Jury Feedback Chat (Attachments & Video Timecodes)**: Added a visual-only Jury feedback composer (`#juryChatBox`, `#juryNotesList`, `#juryAttachBtn`, `#juryPinTimeBtn`) gated by `jury_chat_open` (open strictly during active visual Jury and Improver stages; closed pre-Jury, on pure-code runs, and once finished, cancelled, or failed), persisted to `<run_dir>/jury_notes.jsonl` and `<run_dir>/jury_attachments/` over CSRF-protected Sidecar `POST`/`DELETE /api/jury-note`, MCP tools (`foxswarm_send_jury_note`, `foxswarm_delete_jury_note`), `ArenaBridge` (`sendJuryNote`, `deleteJuryNote`), and Python orchestrator pickup (`load_jury_notes()`, `mark_jury_notes_status()`, `format_jury_notes_block()`).
- **Native macOS Option C Dynamic Island Render-Ready Alert**: Added Priority #2 `Final render ready` state (`.is-render-ready`) in `buildFocusIslandPayload` ranked strictly below `Needs you` (#1) and above normal running agents (#3), with crisp `"Render ready"` compact copy (zero nested pill), expanded `"Final render ready"` + `"Jury stage"` footer + inline `"Open Jury"` link, and per-revision acknowledgment (`seenFinalRenderRev`) that re-triggers on newer Improver render revisions.

### Fixed

- **Solo-Turn Mascot Fidelity**: Fixed `update_steps` task mascot resolution in `shared/backend_core.mjs` so solo conversation turns (0 sub-agents, including solo follow-ups overlaid onto finished tournaments) and unmatched Orchestrator tasks stay pinned to `directeur` / `Orchestrator` regardless of specialist keywords, while preserving exact specialist mascots for spawned sub-agents and tournament tracks/judges.

### Changed

- **End-to-End Engine, Backend, UI & Parity Audit Hardening**:
  - **Engine & Watchdog (`foxswarm_core.py`, `foxswarm_workflow.py`, `test_foxswarm.py`)**: Split watchdog into `initial_think_timeout_s` vs post-activity `stall_timeout_s` with heavy-media Judge scaling, Focused Mode synth-tier budget, `transcript_full.jsonl` progress tracking, and bounded head-tag caching; eliminated 3x plugin manifest re-reads, sequential Git detection, and sequential preflight probes (unified 6-way parallel preflight pool off-loop via `asyncio.to_thread`); fixed cross-judge 80/100 cap rules, anonymous Jury note ID resolution, Recovery Mode preserving workspace fallback rules, DISCARD `final_render_ready` refresh, and Round 2+ rollback when judges fail.
  - **Backend, Sidecar & MCP (`shared/backend_core.mjs`, `sidecars/*/main.mjs`, `mcp/foxswarm_app_server.mjs`, `ui/bridge_entry.mjs`)**: Added monotonic `epochId` and inode/short-read guards for `>256 KB` incremental transcript reads; scaled bounded LRU caches for 50 to 200 agent swarms and capped `board_posts` at 500; fixed Focused Specialist and Improver stage/mascot routing, `.slice(-0)` history leak, rapid cancel-to-relaunch detection, Node 16+/24 `req.once('close')` SSE/Range premature teardown, dynamic run/brain SSE watchers, `60s` upload timeout, data-URI charset Jury attachment parsing with atomic cleanup, and MCP/bridge error and teardown parity.
  - **UI Craft & WCAG 2.2 AA (`ui/shell.html`, `ui/styles.css`, `ui/app.js`, `ui/graph.js`)**: Raised dark/light contrast tokens (`--ar-faint`, light `--ar-muted`, `--g-loop`, `.fr-stream-fallback`); fixed Focused Mode (1 Specialist + 2 Judges) Graph ghost Champion suppression, Specialist recipients, Jury-to-Tracks revision loops, and narrow 300px/370px header/pill/lightbox wrapping; memoized live Jury, pending attachment, Overview/Members structural checks, and Graph SVG updates; purged verified dead CSS/JS.
  - **Parity, Regression Tests, CI & Docs**: Added `FoxSwarm v39` and `FoxSwarm v1.2.0` regression tests (including README/Overview hygiene, curated 4-domain accelerators, relative link resolution, and manifest version parity checks) in `tests/backend_core.test.mjs` and expanded Python coverage in `test_foxswarm.py`; hardened `.github/workflows/ci.yml` with 23-WebP bundle verification, zero `transition: all`/banned-UI checks, `SKILL.md` line/URI and manifest version parity checks, UTF-8 BOM rejection, and `SECURITY.md`/`CODE_OF_CONDUCT.md` link scanning; updated the live Antigravity Plugins Manager Overview `README.md`, `SKILL.md`, `README.md`, `docs/ARCHITECTURE.md`, `docs/WORKFLOW_STAGES.md`, `docs/TROUBLESHOOTING.md`, `CONTRIBUTING.md`, and `SECURITY.md`.

## [1.1.0] - 2026-12-18

### Added

- **Single-Surface Dynamic Island**: Continuous liquid morph (`22px -> 28px`, `0px` CLS) with a rotating mascot halo and stepping fox paw cadence, `180 ms` hover-intent anti-accidental open, `0 ms` instant collapse on pointer leave, dual-layer crossfade, non-selectable pure-click surface, and exact `14px/14px` vertical symmetry.
- **Needs-You Priority Alerts**: Detects agents awaiting user approval, questions, or blocked actions (`needs_user`, `needs_user_reason`, `needs_user_count` wired into ETag invalidation), ranks them #1 in an amber Dynamic Island state (1-click opens the exact blocked chat), pins a `NEEDS YOU` section at the top of `Overview` and `Members`, and highlights affected nodes in `Graph`.
- **Current-Run Jury Isolation & Archive**: Isolates top-level Jury and Overview scores strictly to the latest run while archiving earlier continuous-chat runs inside a collapsible **Previous jury runs** drawer.
- **Sidecar Live SSE Stream (`GET /api/stream`)**: Real-time `text/event-stream` push notifications debounced (~120 ms) via `fs.watch` on the active run and runs directories with immediate watcher/timer teardown on disconnect, wired through `window.ArenaBridge.subscribe()` alongside `8000 ms` safety fallback polling (`800 ms`/`2500 ms` when SSE is unavailable or in MCP App mode).
- **Lossless Incremental Transcript Reader**: Bounded incremental byte-offset cache (`> 256 KB`) in `shared/backend_core.mjs` (`openSync`/`readSync`) that parses only newly appended bytes of growing `transcript.jsonl` logs and resets cleanly on file shrink, rotation, or head-fingerprint change.
- **Hardened Cross-Platform GitHub CI (`verify` + `windows-smoke`)**: Added a bundle size budget (`< 4 MiB`), mascot/asset inventory, `engines.node`, and zero-bell/zero-sound UI invariant check in `verify` (`ubuntu-latest`), plus a `windows-smoke` job (`windows-latest`, Node 22, Python 3.12) running both Node.js and Python test suites.

### Changed

- **Swarm Goal Parity & Larger Overview Mascots**: Aligned Goal card typography and spacing with Swarm, removed noisy verbatim `+ Follow-up:` echoes from the visual Goal card (keeping backend mid-run steering intact), and enlarged Overview mascot tiles (`52px` desktop, `48px` at `420px`, `44px` at `300px`).
- **Recovered-by-Integrator Task Reconciliation**: Stalled or errored wave worker tasks transition to `status: "done"` with `recovered_by_integrator: true` and a calm `"Recovered by Integrator"` check row (`.task-row.is-recovered`) once Lead Integrator (`stage_2_synth`) or the run succeeds, while preserving honest `status: "error"` whenever Lead Integrator or the run fails or is cancelled.
- **Engine, Backend & UI Audit Hardening**: Non-blocking watchdog transcript scanning (`asyncio.to_thread`), parallel 0-token preflight probes (`ruff --no-cache`), bounded LRU caches, NTFS ADS and CSRF guards, and `1,280+` lines of dead legacy UI CSS/JS stripped (`ui/foxswarm.html` rebuilt at `0.76 MiB`).
- **Node.js `>= 22.5.0` Alignment & Documentation**: Raised `engines.node` to `>=22.5.0` (matching built-in `node:sqlite`), documented Bun build prerequisites and Windows PowerShell install steps, curated the 4-domain `Optional Ecosystem Accelerators` table, and aligned mascot counts (`11` animated + `1` static awake, `11` sleeping, `23` embedded WebP sprites).

### Removed

- Deleted 4 unused draft fox logo PNGs (`assets/logo_1B_renard.png`, `assets/logo_1B_renard_512.png`, `assets/logo_C_renard.png`, `assets/logo_C_renard_512.png`), keeping `assets/logo.svg` and all `assets/mascots/*` sprites intact.
- Removed header bell button, Web Audio sound code, and noisy `+ Follow-up:` Goal card echoes to keep the monitor calm and silent.

## [1.0.0] - 2026-12-17

### Added

- **3-Stage Multi-Agent Orchestration (`/foxswarm`)**:
  - **Stage 1 (Reframe & Sharpen)**: Embedded prompt reframing and sharpening discipline inspired by Lauren Tan ([@poteto](https://github.com/poteto), `pstack` and `poteto/noodle`) to establish domain vocabulary, source references, disjoint module boundaries, and objective acceptance criteria before dispatching workers.
  - **Stage 2 (Parallel Specialists)**: Adaptive parallel scaling from 2 to 50+ specialists with disjoint `owned_scope` modules, explicit `shared_contracts`, plain-text contractor memos (`DON'T / INSTEAD / BECAUSE`), hierarchical 8-10 group synthesis, Lead Integrator handoff, and live mid-run steering from chat follow-ups.
  - **Stage 3 (0-Token Preflight & Independent Jury)**: Deterministic local preflight probes (syntax, JSON validation, secret scanning, typography/dash hygiene, visual artifact verification, optional headless Playwright browser health, and optional FFmpeg `-14 LUFS` loudness checks) paired with an independent Jury scoring **Engineering**, **Design**, and **Polish**, surgical self-correction rounds, and non-destructive Git tree checkpoints (plus local backups outside Git repositories).
- **Native Antigravity Live Monitor (Sidecar Aux Pane & MCP App)**:
  - Native Antigravity Aux Pane Sidecar (`sidecars/foxswarm/main.mjs`) preloading the zero-framework HTML/CSS/JS shell and 12 animated WebP/WebM pixel mascots in memory for sub-30 ms cold open, exposing read-only JSON routes (`/api/health`, `/api/runs`, `/api/run`, `/api/chat`, `/api/artifact`, `/api/prefs`) with ETag change detection and a `--standalone` local preview mode.
  - Full-screen global MCP App server (`mcp/foxswarm_app_server.mjs`) serving the offline `ui://foxswarm/app.html` (`text/html;profile=mcp-app`) resource, `open_foxswarm` entrypoint, and read-only app-only tools (`foxswarm_list_runs`, `foxswarm_get_run`, `foxswarm_get_chat`, `foxswarm_get_artifact`, `foxswarm_prefs`).
  - Four-tab dashboard (`Overview`, `Members`, `Graph`, `Jury`) featuring live run status telemetry, wave-grouped agent rosters with direct transcript links, interactive `Steps` and `Network` topology views with a replay scrubber, and structured Jury scorecards.
- **Zero-Config Portability & Verification**:
  - Dynamic discovery of installed global, plugin, and project-local Antigravity skills and MCP servers with zero hardcoded paths and local runtime history under `~/.gemini/foxswarm/`.
  - Automated Node.js backend and UI invariant test suite (`tests/backend_core.test.mjs`) and Python orchestrator, Jury, and hygiene test suite (`skills/foxswarm/scripts/test_foxswarm.py`).
  - MIT license, launch visual kit, and initial open-source repository documentation.

[Unreleased]: https://github.com/YanisYK/foxswarm/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/YanisYK/foxswarm/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/YanisYK/foxswarm/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/YanisYK/foxswarm/releases/tag/v1.0.0
