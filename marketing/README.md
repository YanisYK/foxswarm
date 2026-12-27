# FoxSwarm v1.4.0 Launch Marketing Kit

English launch assets for the **FoxSwarm** Antigravity plugin (`v1.4.0`), derived from fresh 4K (`3840x2160`, `@2x`) captures of the native FoxSwarm Monitor (`PR #45` to `PR #47`), official brand marks (`assets/`), and pixel mascots (`assets/mascots/`).

All messaging centers on FoxSwarm's core orchestration pipeline: **Reframe & Sharpen -> Parallel Swarm -> Synthesis -> Independent Jury**.

## Deliverables

### 1. GitHub Showcase Assets (`marketing/github/`)

| File | Specs | Purpose |
| --- | --- | --- |
| `foxswarm-hero-loop.gif` | `640x360`, `15 fps`, `150 frames` (`10.0 s`), `4.54 MiB` (`< 5.0 MB`) | Auto-playing above-the-fold hero loop for `README.md` |
| `social-preview-1280x640.png` | `1280x640` lossless PNG | Repository Social Preview (`Settings -> General -> Social preview`) highlighting `v1.4.0`, per-agent matched skills, live launch proof, and `96/100` Independent Jury telemetry |
| `monitor-overview-skills.png` | `1600px` wide lossless PNG (`< 350 KB`) | Native `@2x` Overview panel showcasing Dynamic Island (`Live Launch +2`) and per-agent matched skills (`PR #47`) |
| `monitor-tokens-phase.png` | `1600px` wide lossless PNG (`< 350 KB`) | Native `@2x` Output Quality & per-phase token spend breakdown (`Prep`, `Builders`, `Integrator`, `Jury`, `Improver` from `PR #46`) |
| `monitor-jury-approved.png` | `1600px` wide optimized PNG (`< 350 KB`) | Side-by-side Round 1 (`Capped from 97 to 80` on missing `launch_proof.json`) to Round 2 (`Approved 96/100 (+16)` with verified live launch render) |
| `monitor-graph-network.png` | `1600px` wide lossless PNG (`< 350 KB`) | Radial `Network` topology graph with live handoff counts, revision loop, and active `R2 · Tech Judge` verdict card |

### 2. Launch Film & Twitter / X Assets (`marketing/twitter/`)

The obsolete `18 MB` v1.0 launch MP4 (`marketing/twitter/foxswarm-launch-1080p60.mp4`) has been removed from git history bloat. The `v1.4.0` 42-second V6 launch film (`1080p 60 fps`, `-13.9 LUFS`) is hosted on [GitHub Release v1.4.0](https://github.com/YanisYK/foxswarm/releases/tag/v1.4.0) and embedded inline in `README.md#launch-film`.

| File | Specs | Purpose |
| --- | --- | --- |
| `01-raw-prompt-vs-foxswarm.png` | `1920x1080` PNG | Thread Visual 1: Before/After proof (`81/100` Round 1 draft with 3 blockers vs `96/100` FoxSwarm Round 2 output with 0 blockers) |
| `02-live-graph-and-mascots.png` | `1920x1080` PNG | Thread Visual 2: Live orchestration visibility across `Steps` lanes, radial `Network` topology, and 6 parallel specialist tracks |
| `03-independent-jury-verdict.png` | `1920x1080` PNG | Thread Visual 3: Independent Jury verdict (`81 -> 96/100`, Engineering/Design/Polish pillars, phase timings, and automatic preflight checks) |

## Ready-to-Post Twitter / X Launch Thread

**Post 1 (Attach v1.4.0 V6 Launch Film from GitHub Release v1.4.0):**
> One prompt scores 81/100. FoxSwarm ships 96.
>
> Introducing FoxSwarm, an open-source Antigravity plugin that turns a single `/foxswarm` command into a full orchestration pipeline: Reframe & Sharpen, Parallel Swarm, Synthesis, and an Independent Jury that catches blockers before you ship.
>
> Just run `/foxswarm`.

**Post 2 (Attach `01-raw-prompt-vs-foxswarm.png`):**
> Single-pass outputs look fine until real review.
>
> On the exact same pricing prompt, Round 1 shipped floating-point EUR/GBP drift, a missing WAI-ARIA roving tabindex, and a clipped 360px focus ring (`81/100`).
>
> FoxSwarm's Independent Jury blocked it, patched all three automatically, and verified `96/100` with zero manual retries.

**Post 3 (Attach `02-live-graph-and-mascots.png`):**
> Every orchestration stage stays inspectable in real time.
>
> Follow each specialist handoff inside Antigravity's native side panel:
> - `Steps` lanes mapping each wave and dashed amber revision loops
> - Radial `Network` topology with live hub-and-spoke handoff counters
> - Parallel specialist tracks with dedicated pixel mascots
> - Live active-agent status strip tracking current wave progress

**Post 4 (Attach `03-independent-jury-verdict.png`):**
> Every run passes deterministic local verification checks (syntax, secret scanning, live app launch proof, and safe Git checkpoints) before three independent judges score Engineering, Design, and Polish.
>
> Open source under MIT: https://github.com/YanisYK/foxswarm

## Re-Rendering Static Visuals

Static PNGs are generated headlessly via `marketing/scripts/render_static_visuals.mjs`. Provide runtime paths through environment variables rather than editing source paths:

```bash
PLAYWRIGHT_MODULE="<path-to-playwright>" \
CHROME_EXECUTABLE="<path-to-chrome-headless-shell>" \
FOXSWARM_FONTS_DIR="<path-to-fonts-dir>" \
node marketing/scripts/render_static_visuals.mjs --only social-preview
```

Omit `--only social-preview` to regenerate all 6 static PNGs.
