# Changelog

All notable changes to FoxSwarm will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Sidecar Live SSE Stream (`GET /api/stream`)**: Real-time `text/event-stream` push notifications debounced (~120 ms) via `fs.watch` on the active run and runs directories with immediate watcher/timer teardown on disconnect, wired through `window.ArenaBridge.subscribe()` to trigger `refresh(false)` alongside `8000 ms` safety fallback polling (`800 ms`/`2500 ms` when SSE is unavailable or in MCP App mode).
- **Lossless Incremental Transcript Reader**: Bounded incremental byte-offset cache (`> 256 KB`) in `shared/backend_core.mjs` (`openSync`/`readSync`) that parses only newly appended bytes of growing `transcript.jsonl` logs and resets cleanly on file shrink, rotation, or head-fingerprint change.
- **Hardened GitHub CI (`verify` + `windows-smoke`)**: Added a bundle size budget (`< 4 MiB`), mascot/asset inventory, `engines.node`, and zero-bell/zero-sound UI invariant check in `verify`, plus a `windows-smoke` job (`windows-latest`, Node 22, Python 3.12) running both Node.js and Python test suites.

### Changed

- **Recovered-by-Integrator Task Reconciliation**: Stalled or errored wave worker tasks transition to `status: "done"` with `recovered_by_integrator: true` and a calm `"Recovered by Integrator"` check row (`.task-row.is-recovered`) once Lead Integrator (`stage_2_synth`) or the run succeeds, while preserving honest `status: "error"` whenever Lead Integrator or the run fails or is cancelled.
- **Node.js `>= 22.5.0` Engine Alignment & Documentation**: Raised `engines.node` to `>=22.5.0` (matching built-in `node:sqlite`), documented the `Bun` build prerequisite for `ui/build_ui.mjs`, and aligned mascot counts across documentation (`11` animated + `1` static awake, `11` sleeping, `23` embedded WebP sprites).

### Removed

- Deleted 4 unused draft fox logo PNGs (`assets/logo_1B_renard.png`, `assets/logo_1B_renard_512.png`, `assets/logo_C_renard.png`, `assets/logo_C_renard_512.png`), keeping `assets/logo.svg` and all `assets/mascots/*` sprites intact.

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

[Unreleased]: https://github.com/YanisYK/foxswarm/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/YanisYK/foxswarm/releases/tag/v1.0.0
