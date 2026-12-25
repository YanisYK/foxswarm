<div align="center">

<a href="#launch-film">
  <img src="marketing/github/readme-hero-banner.png" alt="FoxSwarm multi-stage orchestration and independent Jury verification for Antigravity" width="100%" />
</a>

<br />
<br />

# FoxSwarm

**Multi-stage agent orchestration, 0-token preflight verification, and an independent Jury in one self-contained Antigravity plugin.**

<p>
  <a href="https://antigravity.google">
    <img src="https://img.shields.io/badge/Built%20for-Google%20Antigravity-181A1F?style=flat-square&logo=google&logoColor=white" alt="Built for Google Antigravity" />
  </a>
  <a href="#launch-film">
    <img src="https://img.shields.io/badge/Launch%20Film-39s%20%C2%B7%201080p60-F5A623?style=flat-square&logo=youtube&logoColor=white" alt="Watch 39s Launch Film" />
  </a>
  <a href="https://github.com/YanisYK/foxswarm/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/YanisYK/foxswarm/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" />
  </a>
  <a href="https://github.com/YanisYK/foxswarm/stargazers">
    <img src="https://img.shields.io/github/stars/YanisYK/foxswarm?style=flat-square&color=F5A623&label=Stars" alt="GitHub Stars" />
  </a>
  <a href="CHANGELOG.md">
    <img src="https://img.shields.io/badge/Release-v1.3.0-181A1F?style=flat-square" alt="Release v1.3.0" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-5FB878?style=flat-square" alt="MIT License" />
  </a>
  <a href="https://glama.ai/mcp/servers/YanisYK/foxswarm">
    <img src="https://img.shields.io/badge/Glama-MCP%20Server-181A1F?style=flat-square" alt="FoxSwarm on Glama MCP Directory" />
  </a>
</p>

[Launch Film](#launch-film) · [Pipeline](#the-3-stage-pipeline) · [Comparison](#single-pass-vs-foxswarm) · [Live Monitor](#live-monitor) · [Quick Start](#quick-start) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md)

</div>

---

## Launch Film

https://github.com/user-attachments/assets/3c1d2d7e-319e-4dc3-9c71-e5899e6a8032

<sub>39s · 1080p60 launch film. Full-bitrate master also available in <a href="https://github.com/YanisYK/foxswarm/releases/tag/v1.0.0">Release v1.0.0</a>.</sub>

---

## The 3-Stage Pipeline

Single-pass AI outputs optimize for speed and routinely ship subtle regressions: broken keyboard flows, unverified edge cases, or drifting contracts across files. `/foxswarm` turns any coding, UI/UX, video, 3D, game, or research prompt into a deterministic 3-stage pipeline that scales from **Focused Mode** (1 Specialist + 2 Independent Judges for single-component tweaks) up to 2 to 50+ parallel specialists, gating delivery on local probes and an independent Jury.

<p align="center">
  <img src="marketing/github/pipeline-diagram.svg" alt="FoxSwarm 3-stage pipeline: Raw Prompt into Stage 1 Reframe and Sharpen, Stage 2 Parallel Specialists (2 to 50+) with 8-10 group synthesis, and Stage 3 0-Token Preflight and Independent Jury with Surgical Patch loop and Git checkpoint delivery" width="100%" />
</p>

### Stage 1: Reframe & Sharpen

Before spawning a single worker, Stage 1 applies the `/reframe` and `/sharpen` workflow (inspired by Lauren Tan / [@poteto](https://github.com/poteto)'s `pstack` and `poteto/noodle` skills). It locks exact domain vocabulary, surfaces concrete source files, defines disjoint `owned_scope` modules with explicit `shared_contracts`, and sets objective acceptance criteria so specialists execute deeper instead of wider.

### Stage 2: Parallel Specialists

FoxSwarm sizes the team automatically: **Focused Mode** (`execution_mode="focused"`, or `execution_mode="auto"` with 1 preplanned track) dispatches 1 specialist directly on disk, writes lossless `tracks/track_1.md` and `champion_r1.md`, skips Group Synthesis and redundant Lead Integrator merge, and enters Stage 3 Jury verification directly; larger scopes scale to 2 to 3 specialists for targeted fixes, 4 to 8 for feature builds, or 20 to 50+ parallel specialists with hierarchical 8-10 group synthesis into a Lead Integrator. Every specialist receives a concise plain-text contractor memo with explicit ownership boundaries and `DON'T / INSTEAD / BECAUSE` constraints, while mid-run follow-up messages steer synthesis and revision rounds live. The engine also compares every installed skill and MCP server with each track, so each specialist reads the skills that fit its own work before building, with no ceiling on how many it can use.

### Stage 3: 0-Token Preflight & Independent Jury

Before any judge spends tokens, deterministic local probes validate syntax (Python, JSON, JS/TS, TOML/YAML), cross-module contract drift, secret and personal-path hygiene, typography/dash rules, visual proof artifacts, optional headless Playwright browser health, and optional FFmpeg `-14 LUFS` media loudness. A changed app, site, game, or browser extension also needs proof that it starts after the last edit, otherwise its score is capped at 80. Visual runs emit `final_render_ready` so you can preview rendered videos or screenshots live and send scoped feedback notes (with attachments and video timecodes) directly into Jury and Improver rounds. An independent Jury (at least 2 judges, including in Focused Mode) grades **Engineering**, **Design**, and **Polish**; blocking findings trigger targeted patch rounds and re-probes. Non-destructive Git tree checkpoints (and local backups outside Git repositories) guarantee clean rollback on regressions.

### Quota Auto-Resume & Checkpointing

When a long swarm hits Antigravity's 5-hour usage limit (`RESOURCE_EXHAUSTED` or HTTP `429`), FoxSwarm pauses cleanly without rolling back verified workspace edits, writing atomic `arena_state.json` and `resume_checkpoint.json` checkpoints with SHA-256 track digests. By default (`quota_auto_resume=True`, up to `quota_max_wait_minutes=330` and `quota_max_wait_cycles=3`), it waits cooperatively in cancellable `5s` slices consuming `0` LLM tokens, streams live `paused_quota` ETA to the Sidecar and MCP App, and resumes only unfinished tracks automatically once quota resets. When in-workflow waiting is disabled or capped, it exits cleanly with `status: "paused_quota"` and a `schedule_tool_call` payload for Antigravity's native `schedule` tool, alongside the standalone `skills/foxswarm/scripts/foxswarm_resume.py` CLI.

For the complete stage contracts, synthesis thresholds, quota auto-resume semantics, and retry rules, see [docs/WORKFLOW_STAGES.md](docs/WORKFLOW_STAGES.md).

---

## Single-Pass vs FoxSwarm

| Dimension | Single-Pass Prompt | FoxSwarm (`/foxswarm`) |
| --- | --- | --- |
| **Prompt framing** | Executes the raw prompt verbatim with implicit assumptions | **Stage 1 Reframe & Sharpen** locks domain terms, scope, and acceptance criteria |
| **Execution model** | Single linear context window that degrades on broad tasks | **Focused Mode (1 specialist + 2 judges)** up to **50+ parallel specialists** in disjoint `owned_scope` modules |
| **Cross-file contracts** | Ad-hoc edits prone to drift and merge conflicts | Explicit `shared_contracts` with plain-text `DON'T / INSTEAD / BECAUSE` briefs |
| **Large-scale integration** | Truncates or drops details when synthesizing many outputs | **Hierarchical 8-10 group synthesis** feeding a Lead Integrator |
| **Automated verification** | Manual inspection or skipped checks | **0-token local preflight probes** (syntax, JSON, secrets, hygiene, optional Playwright & FFmpeg) |
| **Quality scoring** | Self-assessed inside the same generation context | **Independent Jury** (`>= 2` judges) with live visual Final Render review, scoped feedback chat, and surgical self-correction |
| **Rollback safety** | Direct workspace writes without run-level checkpoints | **Non-destructive Git tree checkpoints** (or local backups outside Git) |
| **Quota & resume resilience** | Fails on 5-hour quota limits and discards in-flight progress | **0-token Quota Auto-Resume** with SHA-256 track checkpoints, native `schedule` handoff, and `resume_run_id` |
| **Run observability** | Opaque chat stream until completion | **Live four-tab Side Panel & full-screen MCP App** with transcript drill-down |

<p align="center">
  <img src="marketing/twitter/01-raw-prompt-vs-foxswarm.png" alt="Single-pass first draft scoring 81/100 compared against FoxSwarm verified output at 96/100" width="100%" />
</p>

---

## Live Monitor

FoxSwarm ships a visual monitor available in two synchronized Antigravity surfaces: a native Aux Pane Sidecar (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) that preloads its zero-framework HTML/CSS/JS shell and pixel mascot roster (11 animated WebP/WebM + 1 static awake, 11 sleeping; 23 embedded WebP sprites in the offline bundle) in RAM for `< 30 ms` cold open, and a full-screen global MCP App (`ui://foxswarm/app.html`). Both surfaces share the same snapshot engine (`shared/`) with a Shared SSE Watcher Hub (`GET /api/stream` in HTTP mode), incremental snapshot deltas (`sinceEtag` with full-snapshot fallback), HTTP `206` Range video streaming, CSRF-protected live Jury feedback notes, and ETag-based change detection.

- **Overview**: Single-surface Option C Dynamic Island ranking **Needs you** (#1, amber dot + `"Needs you"` | `Chat` chevron, expanded `"Action needed"` + `"Open chat"` cue) > **Final render ready** (#2, emerald dot + `"Render ready"` | `Jury` chevron, expanded `"Final render ready"` + `"Open Jury"` cue, per-revision acknowledgment) > **Quota paused** (`"Quota paused"` status pill and amber dot with live `tabular-nums` resume ETA countdown) > active running agent, sharing the native 220px monochrome silhouette with zero nested pills, plus inline phase mini-headers on multi-phase GOAL cards, enlarged clickable pixel mascots (opening the matching agent chat or Jury tab) with strict solo-turn mascot fidelity, calm **Recovered by Integrator** task tracking, `1-4` tab keyboard shortcuts, and 1-click links into active agent transcripts.
- **Members**: Filterable roster (`All`, `Active`, `Done`, `Inactive`) with **Needs you** agents pinned first and wave accordions (`Prep`, `Group 1`, `Champion`, `Jury`).
- **Graph (`Steps` & `Network`)**: Switch between a 5-lane pipeline flow (`Prep`, `Tracks`, `Groups`, `Champion`, `Jury`) with dashed amber revision loops and a radial hub-and-spoke topology map (auto-clustered for large swarms), complete with a step-by-step replay scrubber.
- **Jury**: Visual-only **Final Render** viewer (HTTP `206` Range video player + image lightbox, strictly hidden on pure-code runs), scoped live **Jury feedback chat** with image attachments and video timecode pins (open only while a visual run is actively in Jury or Improver stages), smooth in-place 366ms Jury score and pillar bar transitions (`prefers-reduced-motion` safe), current-run score isolation (`Engineering`, `Design`, `Polish` sub-scores), phase duration breakdown (`Prep`, `Builders`, `Integrator`, `Jury`, `Improver`), expandable judge cards, blocking issue tracking, and a collapsible **Previous jury runs** archive.

<p align="center">
  <img src="marketing/github/four-tabs-overview.png" alt="FoxSwarm four-tab monitor showing Overview, Members, Graph, and Jury views" width="100%" />
</p>

### Parallel Handoffs & Live Topology

Inspect specialist waves, handoff counters, revision loops, and animated pixel mascots as work progresses.

<p align="center">
  <img src="marketing/twitter/02-live-graph-and-mascots.png" alt="Live Steps and Network topology graph showing parallel specialist handoffs and animated mascots" width="100%" />
</p>

### Independent Jury Verdicts

Every verdict pairs deterministic 0-token preflight results with criterion-by-criterion Jury scoring before delivery.

<p align="center">
  <img src="marketing/twitter/03-independent-jury-verdict.png" alt="Independent Jury verdict showing 0-token preflight checks and improvement from 81 to 96/100" width="100%" />
</p>

---

## Quick Start

### Prerequisites

- [Google Antigravity](https://antigravity.google) with plugins enabled
- Node.js `>= 22.5` (for the Sidecar Aux Pane, built-in `node:sqlite`, and MCP App server)
- Python `>= 3.10` (for the `/foxswarm` workflow orchestrator and preflight suite; Python 3.12+ matches CI)
- [Bun](https://bun.sh) (optional; required only when rebuilding `ui/foxswarm.html` via `node ui/build_ui.mjs`)

### Installation

1. Clone FoxSwarm into your Antigravity plugins directory and install MCP server dependencies:

**macOS / Linux:**

```bash
git clone https://github.com/YanisYK/foxswarm.git ~/.gemini/config/plugins/foxswarm
cd ~/.gemini/config/plugins/foxswarm
npm install
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/YanisYK/foxswarm.git "$env:USERPROFILE\.gemini\config\plugins\foxswarm"
cd "$env:USERPROFILE\.gemini\config\plugins\foxswarm"
npm install
```

2. Reload plugins in Antigravity's Plugins Manager (or restart Antigravity) and verify **FoxSwarm** is enabled.
3. Run your first swarm from any conversation:

```text
/foxswarm Build a responsive pricing section with live currency toggle and full keyboard navigation
```

Or specify an explicit specialist count for larger tasks:

```text
/foxswarm Use 16 parallel agents to refactor the API layer, frontend store, and test suite
```

Once `/foxswarm` is active in a conversation, follow-up code, UI, design, visual, or media edits automatically apply the Systematic Jury Rule (scaling down to Focused 1-Specialist + 2-Judge Jury mode for tiny single-component tweaks, while keeping pure verbal Q&A and Git/PR tasks on the solo Orchestrator). Open **FoxSwarm** from the link emitted at launch, the right side panel (`+` Aux Pane), or the global sidebar entrypoint to watch every specialist live.

### Quota Auto-Resume CLI

Inspect quota-paused runs, verify SHA-256 track checkpoints, export `resume_run_id` / native `schedule` handoff JSON, or wait silently at `0` LLM tokens with `skills/foxswarm/scripts/foxswarm_resume.py`:

```bash
# List runs currently paused for quota reset
python skills/foxswarm/scripts/foxswarm_resume.py --list-paused

# Check checkpoint state and verify completed track SHA-256 integrity
python skills/foxswarm/scripts/foxswarm_resume.py --status --run-id <run_id>

# Export exact resume_run_id Args and native schedule handoff JSON
python skills/foxswarm/scripts/foxswarm_resume.py --export-args --run-id <run_id>

# Wait silently at 0 tokens until quota reset (or cancel sentinel), then print resume JSON
python skills/foxswarm/scripts/foxswarm_resume.py --wait --run-id <run_id> --poll-seconds 5
```

### Optional Ecosystem Accelerators

FoxSwarm runs out of the box with **zero external dependencies** and automatically discovers any local skills or MCP servers installed in your Antigravity environment (storing run history and lessons locally under `~/.gemini/foxswarm/`). Below are curated optional tools that pair especially well with FoxSwarm by domain:

| Domain | Optional Tools | What It Unlocks |
| --- | --- | --- |
| **Web, UI & Design** | `playwright`, `chrome-devtools`, `figma`, `mobbin`, `60fps`, `design-taste-frontend`, `21st-ui`, `gsap`, `canva` | Headless multi-viewport visual QA, Lighthouse/accessibility audits, Figma-to-code fidelity, anti-slop direction, UI/motion references, and brand visuals |
| **Engineering & Codebases** | `context7`, `codegraph`, `graphify`, `sonarqube`, `coderabbit` | Up-to-date framework docs, fast large-repo knowledge mapping, and automated security/quality audits |
| **Video, Motion & Audio** | `remotion`, `hyperframes`, `motion-canvas`, `ffmpeg-skill`, `elevenlabs`, `gemini-api`, `cinetic` | Programmatic 60fps videos, animated vector diagrams, frame-by-frame visual QA, `-14 LUFS` loudness probes, studio voice/SFX, and AI media |
| **3D & Interactive WebGL** | `threejs`, `blender` | Interactive 3D web scenes and headless multi-angle 3D studio renders |

### Glama MCP Directory

FoxSwarm's MCP App server is listed and inspected on the [Glama MCP Server Directory](https://glama.ai/mcp/servers/YanisYK/foxswarm), where you can:

- browse the server's tools and check its live quality score
- test the server online before installing using [MCP Inspector](https://glama.ai/mcp/inspector)

<a href="https://glama.ai/mcp/servers/YanisYK/foxswarm">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/YanisYK/foxswarm/badges/card.svg" alt="FoxSwarm MCP server on Glama" />
</a>

---

## Architecture & Documentation

| Document | Scope |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Plugin topology, Sidecar and MCP App data flow, shared read-only engine, and runtime state layout |
| [docs/WORKFLOW_STAGES.md](docs/WORKFLOW_STAGES.md) | Stage 1 Reframe & Sharpen, Stage 2 Parallel Specialists, Stage 3 Preflight Probes & Independent Jury, Quota-Wait Auto-Resume & Checkpointing |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Common setup, runtime, monitor reload, and local run-state troubleshooting |
| [CHANGELOG.md](CHANGELOG.md) | Versioned release history in Keep a Changelog format |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow, coding standards, and pull request checklist |
| [SECURITY.md](SECURITY.md) | Read-only monitor boundaries, secret hygiene, and vulnerability reporting |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Community standards and participation expectations |

### Repository Layout

```text
foxswarm/
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # Full-screen global MCP App server config
├── skills/foxswarm/             # /foxswarm skill, Python orchestrator, probes & studio profiles
├── sidecars/foxswarm/           # Native Aux Pane HTTP/sidecar_sdk server (RAM-cached UI + JSON API)
├── mcp/                         # Full-screen MCP App server (ui://foxswarm/app.html over stdio)
├── shared/                      # Shared read-only run snapshot, SQLite index & transcript engine
├── ui/                          # Zero-framework UI sources & single-file bundle builder
├── assets/                      # Brand SVG logo & pixel mascots (11 animated + 1 static awake, 11 sleeping; 23 WebP sprites)
├── tests/                       # Automated Node.js backend & UI invariant test suite
├── docs/                        # Architecture, workflow stages & troubleshooting guides
└── marketing/                   # Launch visuals for GitHub & social previews
```

### Build & Test Locally

```bash
# Install MCP server dependencies
npm install

# Rebuild the bundled single-file MCP App UI (requires Bun on PATH)
node ui/build_ui.mjs

# Optional: launch the standalone local monitor on http://127.0.0.1:4389
node sidecars/foxswarm/main.mjs --standalone --port 4389

# Run Node.js backend & UI invariant tests
node --test tests/backend_core.test.mjs

# Run Python orchestrator, Jury & hygiene test suite
python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"
```

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a pull request.

---

## Credits & Acknowledgements

- **Reframe & Sharpen Workflow (`/reframe`, `/sharpen`)**: Inspired by Lauren Tan ([@poteto](https://github.com/poteto)) and her open-source work on [poteto/noodle](https://github.com/poteto/noodle) and the `pstack` skills collection. FoxSwarm embeds the Reframe & Sharpen discipline directly into Stage 1 and automatically discovers compatible local skills installed in your Antigravity environment.
- **Open-Source Ecosystem**: Designed to interoperate cleanly with community skills and MCP servers (`playwright`, `context7`, `mobbin`, `60fps`, `remotion`, `blender`, `sonarqube`, and more) while keeping core execution zero-dependency.
- **Harness2-Inspired Reliability (v1.3.0)**: Selective reliability concepts adapted from Google Research's [Harness2](https://github.com/google-research/harness2) ([arXiv:2610.14224](https://arxiv.org/abs/2610.14224)): gated durable lessons with verdict-leakage checks and zero-config auto-graduating shadow holdout attribution (`foxswarm_lesson_attribution.py`), zero-dependency runtime guards with default-on blind Visual A/B IDs and content-addressed run identities (`foxswarm_harness_guards.py`), and 0-token `E1` to `E7` evaluation fixtures (`foxswarm_eval_fixtures.py`). Heavyweight outer 4k recursion, self-mutating prompt trees, Docker benchmarks, and POSIX-only substrates were deliberately omitted.

---

## License

Released under the [MIT License](LICENSE).
