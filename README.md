<div align="center">

<img src="assets/logo.svg" alt="FoxSwarm" width="56" height="56" />

# FoxSwarm

**Parallel specialist orchestration, deterministic local checks, and a blind independent Jury for Google Antigravity.**

Scale from **Focused Mode** (1 specialist + 2 judges) to **50+ disjoint parallel builders** with matched per-agent skills, mandatory live app launch proof, per-phase token tracking, and automatic quota-wait resume.

<p>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-5FB878?style=flat-square" alt="MIT License" />
  </a>
  <a href="https://github.com/YanisYK/foxswarm/releases/tag/v1.4.0">
    <img src="https://img.shields.io/badge/Release-v1.4.0-F5A623?style=flat-square" alt="Release v1.4.0" />
  </a>
  <a href="https://github.com/YanisYK/foxswarm/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/YanisYK/foxswarm/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" />
  </a>
  <a href="https://github.com/YanisYK/foxswarm/actions/workflows/hol-plugin-scanner.yml">
    <img src="https://img.shields.io/badge/HOL%20Scanner-100%2F100-5FB878?style=flat-square" alt="HOL Plugin Scanner 100/100" />
  </a>
  <a href="https://glama.ai/mcp/servers/YanisYK/foxswarm">
    <img src="https://img.shields.io/badge/Glama-MCP%20Server-181A1F?style=flat-square" alt="FoxSwarm on Glama MCP Directory" />
  </a>
  <a href="https://github.com/TensorBlock/awesome-mcp-servers">
    <img src="https://img.shields.io/badge/TensorBlock-Awesome%20MCP-181A1F?style=flat-square" alt="Listed on TensorBlock Awesome MCP Servers" />
  </a>
  <a href="https://m8ven.ai/mcp/yanisyk-foxswarm-zhnxue?s=readme">
    <img src="https://m8ven.ai/badge/mcp/yanisyk-foxswarm-zhnxue?v=c23dacfeb816e60e54c6cbff95fa6bc3" alt="M8ven Score" />
  </a>
</p>

[Launch Film](#launch-film) · [What It Does](#what-foxswarm-does) · [Case Studies](#verified-case-studies) · [Live Monitor](#live-monitor) · [Quick Start](#quick-start) · [Documentation](#documentation)

<br />

<a href="#launch-film">
  <img src="marketing/github/foxswarm-hero-loop.gif" alt="FoxSwarm 10-second overview loop: /foxswarm prompt framing, parallel specialists with matched skills, local secret and contract checks, live app launch proof, blind Jury review, phase token breakdown, and automatic quota resume" width="100%" />
</a>

<sub>10-second silent overview loop. <a href="#launch-film">Watch the full 1080p60 launch film with audio</a>.</sub>

</div>

---

## Launch Film

https://github.com/user-attachments/assets/7cc1e039-8f71-4831-ba68-21dfef774329

<sub>42s · 1080p60 launch film with audio. Full-bitrate master available in <a href="https://github.com/YanisYK/foxswarm/releases/tag/v1.4.0">Release v1.4.0</a>.</sub>

---

## What FoxSwarm Does

Single-pass AI prompts optimize for speed and routinely slip subtle regressions into shipping code: broken imports across files, leaked credentials, unlaunched app changes, or silent layout overflow. `/foxswarm` turns any coding, UI, video, 3D, game, or research request into a deterministic 3-stage pipeline that verifies real outputs before delivery.

```mermaid
flowchart LR
  P["Raw Prompt"] --> S1["Stage 1: Reframe & Sharpen"]
  S1 --> S2["Stage 2: Specialists (1 to 50+)"]
  S2 --> C["Local Checks & Launch Proof"]
  C --> J["Blind Jury & Git Rollback"]
```

- **Parallel Specialists (1 to 50+)**: Stage 1 applies the `/reframe` and `/sharpen` workflow (inspired by Lauren Tan / [@poteto](https://github.com/poteto)) to lock domain vocabulary, disjoint `owned_scope` boundaries, and explicit `shared_contracts`. **Focused Mode** dispatches 1 specialist directly on disk + 2 blind judges (skipping intermediate merges) for targeted tweaks; larger scopes fan out to 2 to 50+ parallel specialists with hierarchical 8-10 group synthesis into a Lead Integrator.
- **Matched Skills per Specialist (`toolkit.md`)**: Before building, FoxSwarm indexes every local, plugin, and global skill plus MCP server on your machine, assigns the matching tools to each track, writes the full catalog to `runs/<run_id>/toolkit.md`, and directs each specialist to read its matched skills first, with no ceiling on tool use.
- **Automatic Secret & Contract Checks**: Deterministic local Python checks run before any judge is called: syntax and config validation (Python, JS/TS, JSON, TOML, YAML, optional `ruff` and `tsc`), cross-module import/export drift (`foxswarm_contracts.py`), 7 credential leak patterns, scoped personal-path hygiene, silent headless Chromium runtime/overflow checks (`420x900` and `1280x800`), and FFmpeg `-14 LUFS` media checks.
- **Mandatory Live App Launch Proof**: Whenever a run modifies a runnable web app, site, Expo app, Electron app, Godot game, or browser extension, FoxSwarm requires a fresh `runs/<run_id>/launch_proof.json` proving the app started cleanly after the last edit (bundling alone fails the check). Missing or stale launch proof hard-caps the Jury score at `80/100` (`launch_proof_cap_80`).
- **Live Phase Token Breakdown**: Records `input_tokens`, `output_tokens`, and `cache_read_tokens` on every finished agent and computes fresh token shares across `Prep`, `Builders`, `Integrator`, `Jury`, and `Improver` directly in the monitor, so cached prefix re-reads never hide which phase is doing the work.
- **Blind Independent Jury, Capped-from Transparency & Git Rollback**: At least 2 read-only independent judges score **Engineering**, **Design**, and **Polish** with anonymized candidate IDs (`FOXSWARM_BLIND_IDS=1`) and live visual **Final Render** review (plus CSRF-protected Jury feedback notes). Hard Python caps (`75/100` or `80/100`) surface transparently as `Capped from <score>` with concrete reasons in the Output Quality card and judge rows. Regressed rounds roll back via an isolated temporary `GIT_INDEX_FILE` tree checkpoint without touching `.git/index`, `HEAD`, or `git stash` (or scoped file backups outside Git).
- **Automatic Quota-Wait Resume**: If a long swarm hits Antigravity's 5-hour usage limit (`HTTP 429` / `RESOURCE_EXHAUSTED`), FoxSwarm saves atomic SHA-256 checkpoints (`arena_state.json` and `resume_checkpoint.json`), keeps verified workspace edits intact without rollback, waits cooperatively in cancellable `5s` slices (up to `330 min` / `3` cycles) with live ETA countdown, skips verified completed tracks on resume, or hands off cleanly to Antigravity's native `schedule` tool and `foxswarm_resume.py`.

### Mode Comparison

| Dimension | Single-Pass Prompt | Focused Mode (1 + 2) | Full Swarm (2 to 50+) |
| --- | --- | --- | --- |
| **Best for** | Quick Q&A, 1-file edits | Targeted bugfixes, single-component UI/API changes | Multi-module features, refactors, full-stack builds |
| **Execution** | 1 linear context | 1 specialist on disk (skips Group Synth & Lead merge) | 2 to 50+ disjoint specialists + 8-10 group synthesis |
| **Skill matching** | Manual | Automatic per-track skill & MCP matching (`toolkit.md`) | Automatic per-track skill & MCP matching (`toolkit.md`) |
| **Verification** | Self-assessed | Local Python checks + launch proof + 2 blind judges | Local Python checks + launch proof + 2+ blind judges |
| **Rollback & quota** | Manual recovery | Isolated `GIT_INDEX_FILE` rollback + auto-resume | Isolated `GIT_INDEX_FILE` rollback + SHA-256 track resume |
| **Token cost** | Lowest | Low (1 builder + 2 read-only judges) | Scales with track count (visible live per phase) |

---

## Verified Case Studies

Every behavior below is enforced in Python/Node tests and backed by reproducible local runs in **[docs/BENCHMARKS.md](docs/BENCHMARKS.md)** (exact v1.4.0 test counts, millisecond timings, bundle size, and runnable commands).

| Case Study | Mechanism Verified | Observed Enforcement |
| --- | --- | --- |
| **1. Secret Leak, Export Drift & Broken Config** | `SECRET_LEAK_PATTERNS` (7 patterns), `foxswarm_contracts.py` AST import/export check, `tomllib` parser, `enforce_dual_caps()`, and `GIT_INDEX_FILE` rollback | Hard-caps a `92/100` judge verdict down to `75/100` with 3 concrete blockers before delivery; restores the pre-run tree cleanly with `.git/index` and `HEAD` untouched; lifts all caps once patched. |
| **2. Unlaunched App & Headless Web Regressions** | Mandatory `launch_proof.json` check (`launch_proof_cap_80`) + silent headless Chromium probe at `420x900` and `1280x800` | Caps unlaunched app changes at `80/100` (`Capped from 97` surfaced in the Jury tab), caps console/page runtime errors at `75/100`, and caps mobile horizontal overflow (`> 20px`) at `80/100`. |
| **3. 16-Track Quota Pause & SHA-256 Resume** | Atomic `resume_checkpoint.json` + SHA-256 track verification (`verify_completed_tracks`) + `foxswarm_resume.py` | Preserves `11/16` completed tracks intact on `HTTP 429` (`68.75%` of work verified and skipped cleanly on resume); detects a `+1 byte` file tamper and re-queues only the altered track. |
| **4. Dual-Surface Monitor & CI Gates** | RAM-preloaded Sidecar (`main.mjs`), Shared SSE Watcher Hub + `sinceEtag` deltas, offline MCP App (`ui/foxswarm.html`), and `E1` to `E7` eval suite | Serves cached ETag hits in `< 1 ms` (`{"unchanged":true}`), keeps warm Aux Pane loads `< 30 ms`, packs `23` WebP mascot sprites well below the `4 MiB` ceiling, and passes `7/7` eval gates + HOL `100/100`. |

See **[docs/BENCHMARKS.md](docs/BENCHMARKS.md)** for full live v1.4.0 measurements and copy-paste reproduction commands.

---

## Live Monitor

FoxSwarm ships a synchronized 4-tab monitor (`1-4` keyboard shortcuts) across two native Antigravity surfaces: a RAM-preloaded right **Aux Pane Sidecar** (Shared SSE Watcher Hub `/api/stream`, incremental `sinceEtag` deltas, HTTP `206` Range video streaming, and CSRF-protected Jury feedback notes) and a full-screen global **MCP App** (`ui://foxswarm/app.html`). Its monochrome **Option C Dynamic Island** ranks `Needs you` > `Render ready` > `Quota paused` > active agent, while the **Graph** tab switches cleanly between the **5-lane** `Steps` pipeline (`Prep`, `Tracks`, `Groups`, `Champion`, `Jury`) and the radial `Network` topology.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="marketing/github/monitor-overview-skills.png" alt="FoxSwarm Overview tab showing Option C Dynamic Island, live goal progress, and per-agent matched skills" width="100%" />
      <br />
      <strong>Overview &amp; Per-Agent Skills</strong><br />
      <sub>Priority Dynamic Island, clickable pixel mascots, and matched skills per specialist track.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="marketing/github/monitor-tokens-phase.png" alt="FoxSwarm Jury Output Quality card showing phase durations and fresh token share across Prep, Builders, Integrator, Jury, and Improver" width="100%" />
      <br />
      <strong>Live Phase Token Breakdown</strong><br />
      <sub>Fresh token share and wall-time duration across Prep, Builders, Integrator, Jury, and Improver.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="marketing/github/monitor-jury-approved.png" alt="FoxSwarm Jury tab comparing Round 1 capped from 97 to 80 on missing launch_proof.json with Round 2 approved at 96/100 (+16) and verified Final Render preview" width="100%" />
      <br />
      <strong>Blind Jury &amp; Final Render Proof</strong><br />
      <sub>Independent judge cards, Engineering/Design/Polish pillars, Capped-from reasons, and live Final Render review.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="marketing/github/monitor-graph-network.png" alt="FoxSwarm Graph tab showing radial Network topology with parallel specialists, Lead Integrator, blind judges, and revision loops" width="100%" />
      <br />
      <strong>Steps &amp; Network Graph</strong><br />
      <sub>Switch between the 5-lane pipeline view and radial Network topology with live handoffs and revision loops.</sub>
    </td>
  </tr>
</table>

---

## Quick Start

### Prerequisites

- **[Google Antigravity](https://antigravity.google)** with plugins enabled
- **Node.js `>= 22.5`** (only 2 runtime npm packages; uses built-in `node:sqlite`)
- **Python `>= 3.10`** (standard library only, zero third-party packages; Python 3.12+ matches CI)
- **Bundle rebuild (optional):** `node ui/build_ui.mjs` uses `esbuild` from `npm install` (with automatic [Bun](https://bun.sh) fallback)

> [!NOTE]
> **Antigravity App required for embedded live views:** The right-side Aux Pane sidecar (`sidecar://foxswarm/foxswarm/`) and full-screen left-sidebar MCP App (`ui://foxswarm/app.html`) require the desktop **Google Antigravity App**. Outside the desktop app, you can inspect runs in any browser with `node sidecars/foxswarm/main.mjs --standalone --port 4389`.

### 30-Second Setup

1. Clone FoxSwarm into your Antigravity plugins folder and install the 2 MCP runtime packages:

**macOS / Linux:**

```bash
git clone https://github.com/YanisYK/foxswarm.git ~/.gemini/config/plugins/foxswarm
cd ~/.gemini/config/plugins/foxswarm && npm install
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/YanisYK/foxswarm.git "$env:USERPROFILE\.gemini\config\plugins\foxswarm"
cd "$env:USERPROFILE\.gemini\config\plugins\foxswarm"; npm install
```

2. Reload plugins in Antigravity's **Plugins Manager** (or restart the Antigravity App) and confirm **FoxSwarm** is enabled.
3. Launch your first run from any conversation:

```text
# Targeted fix (scales to Focused Mode: 1 specialist + 2 blind judges)
/foxswarm Fix pagination edge cases in src/api/list.ts and add unit tests

# Full feature build (adaptive disjoint parallel specialists + launch proof)
/foxswarm Build a responsive pricing section with live currency toggle and full keyboard navigation

# Explicit specialist count for large refactors
/foxswarm Use 16 parallel agents to refactor the API layer, frontend store, and test suite
```

Once `/foxswarm` is active in a conversation, follow-up code, UI, design, visual, or media edits automatically keep Jury verification active (scaling down to Focused Mode for small tweaks while keeping pure verbal Q&A on the solo Orchestrator). Open **FoxSwarm** from the launch link, the right Aux Pane (`+`), or the left sidebar `FoxSwarm` MCP App view.

<details>
<summary><strong>Quota Auto-Resume CLI &amp; Local Build / Test Commands</strong></summary>

Inspect quota-paused runs, verify SHA-256 track integrity, export native `schedule` handoff JSON, or wait silently until quota resets:

```bash
python skills/foxswarm/scripts/foxswarm_resume.py --list-paused
python skills/foxswarm/scripts/foxswarm_resume.py --status --run-id <run_id>
python skills/foxswarm/scripts/foxswarm_resume.py --export-args --run-id <run_id>
python skills/foxswarm/scripts/foxswarm_resume.py --wait --run-id <run_id> --poll-seconds 5
```

Build and run the local test suites from the repository root:

```bash
# Optional: rebuild the single-file offline MCP App UI (uses esbuild or Bun)
node ui/build_ui.mjs

# Optional: preview the standalone monitor at http://127.0.0.1:4389
node sidecars/foxswarm/main.mjs --standalone --port 4389

# Run Node.js backend, UI parity & capped-score display tests
node --test tests/backend_core.test.mjs tests/jury_cap_display.test.mjs

# Run Python orchestrator, contract, quota, attribution & eval suites
python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"
python -B skills/foxswarm/scripts/foxswarm_eval_fixtures.py
```

</details>

### Optional Ecosystem Accelerators

FoxSwarm runs out of the box with **zero external dependencies** and automatically matches any local skills or MCP servers installed in your Antigravity environment (storing run logs and learned memory locally under `~/.gemini/foxswarm/`):

| Domain | Optional Tools | What It Unlocks |
| --- | --- | --- |
| **Web, UI & Design** | `playwright`, `chrome-devtools`, `figma`, `mobbin`, `60fps`, `design-taste-frontend`, `21st-ui`, `gsap`, `canva` | Headless multi-viewport visual QA, accessibility audits, Figma-to-code fidelity, UI/motion references, and brand visuals |
| **Engineering & Codebases** | `context7`, `codegraph`, `graphify`, `sonarqube`, `coderabbit` | Up-to-date library docs, fast large-repo dependency mapping, and automated security/quality audits |
| **Video, Motion & Audio** | `remotion`, `hyperframes`, `motion-canvas`, `ffmpeg-skill`, `elevenlabs`, `gemini-api`, `cinetic` | Programmatic 60fps videos, animated vector diagrams, frame-by-frame visual QA, `-14 LUFS` loudness probes, and voice/SFX |
| **3D & Interactive WebGL** | `threejs`, `blender` | Interactive 3D web scenes and headless multi-angle 3D studio renders |

---

## Documentation

| Document | Scope |
| --- | --- |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md) | Live v1.4.0 test counts, latency measurements, preflight/quota proofs, and reproducible commands |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Plugin topology, Sidecar and MCP App data flow, shared read-only engine, and runtime state layout |
| [docs/WORKFLOW_STAGES.md](docs/WORKFLOW_STAGES.md) | Stage 1 Reframe & Sharpen, Stage 2 Parallel Specialists, Stage 3 Probes & Jury, Quota Auto-Resume, and Studio Profiles |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Setup, runtime, monitor reload, feature flags, and local state troubleshooting |
| [CHANGELOG.md](CHANGELOG.md) | Versioned release history in Keep a Changelog format |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow, coding standards, and pull request checklist |
| [SECURITY.md](SECURITY.md) | Read-only monitor boundaries, secret hygiene, and vulnerability reporting |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Community standards and participation expectations |

<details>
<summary><strong>Repository Layout &amp; MCP Directories</strong></summary>

```text
foxswarm/
├── plugin.json                  # Antigravity plugin manifest (v1.4.0)
├── mcp_config.json              # Full-screen global MCP App server config
├── skills/foxswarm/             # /foxswarm skill, Python orchestrator, toolkit matcher, probes & studio profiles
├── sidecars/foxswarm/           # Native Aux Pane HTTP/sidecar_sdk server (RAM-cached UI + SSE + JSON API)
├── mcp/                         # Full-screen MCP App server (ui://foxswarm/app.html over stdio)
├── shared/                      # Shared read-only run snapshot, SQLite index & transcript engine
├── ui/                          # Zero-framework UI sources & single-file bundle builder
├── assets/                      # Brand SVG logo & pixel mascots (11 animated + 1 static awake, 11 sleeping; 23 WebP sprites)
├── tests/                       # Automated Node.js backend, UI parity & capped-score test suites
├── docs/                        # Benchmarks, architecture, workflow stages & troubleshooting guides
└── marketing/                   # Staged GitHub showcase GIF, 4-tab monitor PNGs & social preview
```

FoxSwarm's MCP App server is listed on the [Glama MCP Server Directory](https://glama.ai/mcp/servers/YanisYK/foxswarm) and [TensorBlock Awesome MCP Servers](https://github.com/TensorBlock/awesome-mcp-servers).

<a href="https://glama.ai/mcp/servers/YanisYK/foxswarm">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/YanisYK/foxswarm/badges/card.svg" alt="FoxSwarm MCP server on Glama" />
</a>

</details>

---

## Credits & Acknowledgements

- **Reframe & Sharpen Workflow (`/reframe`, `/sharpen`)**: Inspired by Lauren Tan ([@poteto](https://github.com/poteto)) and her open-source work on [poteto/noodle](https://github.com/poteto/noodle) and the `pstack` skills collection.
- **Harness2-Inspired Reliability (v1.3.0)**: Selective reliability concepts adapted from Google Research's [Harness2](https://github.com/google-research/harness2) ([arXiv:2610.14224](https://arxiv.org/abs/2610.14224)), including gated durable lessons with verdict-leakage checks, auto-graduating shadow holdout attribution (`foxswarm_lesson_attribution.py`), blind candidate IDs (`foxswarm_harness_guards.py`), and the `E1` to `E7` evaluation fixture suite (`foxswarm_eval_fixtures.py`).

## License

Released under the [MIT License](LICENSE).
