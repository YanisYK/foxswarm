# FoxSwarm Launch Marketing Kit

English launch assets for the **FoxSwarm** Antigravity plugin, generated from real `@2x` captures of the native FoxSwarm side panel, official brand marks (`assets/`), and pixel mascots (`assets/mascots/`).

All messaging centers on FoxSwarm's core orchestration pipeline: **Reframe & Sharpen -> Parallel Swarm -> Synthesis -> Independent Jury**.

## Deliverables

### 1. Twitter / X Launch Assets (`marketing/twitter/`)

| File | Specs | Purpose |
| --- | --- | --- |
| `foxswarm-launch-1080p60.mp4` | `1920x1080`, `60 fps` CFR, `39.0 s`, H.264 `yuv420p` BT.709, `+faststart`, `-14.0 LUFS` mastered audio ([GitHub Release v1.0.0](https://github.com/YanisYK/foxswarm/releases/download/v1.0.0/foxswarm-launch-1080p60.mp4)) | 39-second launch film walking through `/foxswarm` from prompt framing and Google Antigravity integration to parallel execution and the `81 -> 96/100` Independent Jury verdict |
| `01-raw-prompt-vs-foxswarm.png` | `1920x1080` PNG | Thread Visual 1: Before/After proof (`81/100` Round 1 draft with 3 blockers vs `96/100` FoxSwarm Round 2 output with 0 blockers) |
| `02-live-graph-and-mascots.png` | `1920x1080` PNG | Thread Visual 2: Live orchestration visibility across `Steps` lanes, radial `Network` topology, and 6 parallel specialist tracks |
| `03-independent-jury-verdict.png` | `1920x1080` PNG | Thread Visual 3: Independent Jury verdict (`81 -> 96/100`, Engineering/Design/Polish pillars, phase timings, and 0-token preflight checks) |

### 2. GitHub Assets (`marketing/github/`)

| File | Specs | Purpose |
| --- | --- | --- |
| `readme-hero-banner.png` | `1920x720` PNG | Top banner for `README.md` showcasing `/foxswarm`, parallel agent scale, 0-token preflight, and verified `96/100` output |
| `social-preview-1280x640.png` | `1280x640` PNG | Repository Social Preview (`Settings -> General -> Social preview`) highlighting `Reframe & Sharpen · Parallel Swarm · Independent Jury`, active parallel sub-agents, and `96/100` Jury proof |
| `four-tabs-overview.png` | `1920x1080` PNG | 4-column showcase of the native Antigravity side panel tabs (`Overview`, `Members`, `Graph`, and `Jury`) |

## Ready-to-Post Twitter / X Launch Thread

**Post 1 (Attach `foxswarm-launch-1080p60.mp4`):**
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
> Every run passes deterministic 0-token local probes (syntax, secrets, Playwright checks, and safe Git checkpoints) before three independent judges score Engineering, Design, and Polish.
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
