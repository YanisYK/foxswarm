# FoxSwarm Workflow Stages

This guide documents the end-to-end execution lifecycle of `skills/foxswarm/scripts/foxswarm_workflow.py`, `skills/foxswarm/scripts/foxswarm_core.py`, `skills/foxswarm/scripts/foxswarm_quota.py`, and `skills/foxswarm/scripts/foxswarm_resume.py`, covering every stage from Stage 0 ecosystem auto-discovery through Stage 3 independent Jury verification, Quota-Wait Auto-Resume and checkpointing, all 9 built-in studio profiles, and every supported `run_workflow` argument.

---

## End-to-End Pipeline Overview

```mermaid
flowchart TD
  S0["Stage 0: Auto-Discovery & Adaptive Planning (Skills, MCPs, Studios, RAM, Git Baseline)"]
  FS{"Fast-Start >= 1 Track AND Sharpened?"}
  S1["Stage 1: Creative Director (Reframe + Sharpen) + Studio Reference Grounders"]
  S1B["Fast-Start Director Bypass (Optional Grounding Only)"]
  S2W["Stage 2a: Focused Specialist OR Parallel Disjoint Builders (RAM-Aware Waves, Disk Tracks)"]
  GCHK{"Candidates > 6 (or > 10 Direct Disjoint)?"}
  S2G["Stage 2b: Parallel 8-10 Group Synthesis (Read-Only Research Integrators)"]
  S2L["Stage 2c: Lead Integrator / Synthesizer (Unified Build, Tests, Silent Visual Proofs)"]
  VAB{"Visual A/B Enabled AND >= 2 Verified PNGs?"}
  S2AB["Stage 2d: Real-Pixel Visual A/B Selector"]
  S3P["Stage 3a: 0-Token Parallel Preflight Probes (Fingerprints, Syntax, Drift, Paths, Anim, Web, FFmpeg)"]
  S3J["Stage 3b: Independent Multi-Judge Panel + Code-Enforced Dual Caps (80 / 75)"]
  KD{"Keep or Discard (Lexicographic Rank Tuple)"}
  RB["Auto Rollback (Isolated Git Tree or Non-Git Backup)"]
  EXIT{"Target Met OR Max Rounds OR Wall Budget OR 2x Stagnation?"}
  S3I["Stage 3c: Vision-First Surgical Improver (SURGICAL_UPGRADE or CREATIVE_FORK)"]
  DONE["Persist Domain Memory + Final JSON Summary"]

  S0 --> FS
  FS -->|"No"| S1 --> S2W
  FS -->|"Yes"| S1B --> S2W
  S2W -->|"Focused (1 track)"| S3P
  S2W -->|"Multi-Track"| GCHK
  GCHK -->|"Yes"| S2G --> GCHK
  GCHK -->|"No"| S2L --> VAB
  VAB -->|"Yes"| S2AB --> S3P
  VAB -->|"No"| S3P
  S3P --> S3J --> KD
  KD -->|"KEEP (Update Checkpoint)"| EXIT
  KD -->|"DISCARD"| RB --> EXIT
  EXIT -->|"Continue (or Express Round 3)"| S3I --> S3P
  EXIT -->|"Stop"| DONE
```

### Stage Summary

| Stage | Primary Roles | Default Model | Checkpoint Written | Key Live Events |
| --- | --- | --- | --- | --- |
| Stage 0 | Deterministic Python engine (`0` LLM tokens) | None | Pre-run Git tree snapshot (overlapped with Stage 1) | `run_started` |
| Stage 1 | Creative Director + per-studio Grounders | `inherit` (Director), `flash` (Grounders) | `phase_completed: "stage_1"` | `phase_started`, `goal_updated`, `plan_ready` |
| Stage 2 | Focused 1-Specialist (direct to Stage 3) or Parallel Builders/Specialists -> Group Synth -> Lead Integrator -> optional Visual A/B | `inherit` (`research` type on `stage_2_semi`) | `phase_completed: "stage_2"` + incremental track checkpoints | `wave_progress`, `agent_started`/`finished`, `followup_injected`, `quota_paused`/`quota_resumed`, `ab_decision` |
| Stage 3 | 0-Token Probes -> 1 to N Independent Judges -> Vision-First Improver | `inherit` (Tech Judge / Improver), `devil_model` (Benchmark Judges) | `phase_completed: "stage_3_round_<n>"` | `final_render_ready`, `preflight_done`, `round_judged`, `quota_paused`/`quota_resumed`, `run_finished` (+ `jury_notes.jsonl` injection) |

---

## Stage 0: Auto-Discovery and Adaptive Planning

Stage 0 runs deterministically in Python at zero LLM token cost before any sub-agent is launched.

### 1. Universal Skill and MCP Auto-Discovery

- **Installed Skills (`discover_installed_skills`)**: Scans `SKILL.md` (or `skill.md`) YAML frontmatter using a pure-Python parser (no PyYAML required) with Antigravity precedence:
  1. **Project-local (highest)**: `<cwd>/.agent/skills` and `<cwd>/.gemini/skills`
  2. **Enabled plugins**: `~/.gemini/config/plugins/<plugin>/skills` (skips plugins with `disabled: true` or `enabled: false` in `plugin.json`)
  3. **Global (lowest)**: `~/.gemini/config/skills` and `FOXSWARM_SKILLS_ROOT`
- **Filtered Skill Index (`filter_skills_index_for_studios`)**: Shrinks large skill catalogs down to the top `44` relevant entries using a 3-tier ranking: mandatory studio skills (Tier 1), relevance-ranked situational skills (Tier 2), and multi-keyword task matches (Tier 3).
- **Installed MCP Servers (`discover_installed_mcps`)**: Discovers configured servers across `~/.gemini/config/mcp_config.json`, every enabled plugin (`plugin.json` `mcpServers`, `mcp_config.json`, `mcp.json`, `.mcp.json`, `.antigravity-plugin/mcp_config.json`), and an optional lazy-gateway `registry.json`.

### 2. Workspace Inspection, Local Runtimes, and Large-Repo Acceleration

- **Workspace Facts (`inspect_workspace_facts`)**: Scans top-level entries plus 1-level subdirectories (up to 200 items per folder, skipping `.git`, `node_modules`, `.venv`, `__pycache__`, `dist`, `build`, etc.), file extensions, `package.json` dependencies, and `pyproject.toml` / `requirements.txt`.
- **Pre-Detected Local Runtimes (`detect_local_runtime_paths`)**: Resolves exact `python` (plus a `playwright=yes` probe), stable `node` (avoiding ephemeral `fnm_multishells` shims), `bun`, and `ffmpeg` paths once and injects a single `Local runtimes` line into every worker prompt so sub-agents never spend turns hunting binaries.
- **Large-Repo Accelerators (`detect_large_repo_and_accelerators`)**: When a workspace has `>= 25` source files or monorepo layout:
  - If `CodeGraph` or `Graphify` is installed, emits a directive to query them first in Stage 0/1.
  - Otherwise, generates a compact 0-token Python repo structure map (`build_fast_repo_structure_map`, up to `2000` files, depth `4`, max `2200` chars) listing top folders, entrypoints, and language counts.

### 3. Multi-Studio Auto-Detection and Blending

`detect_and_blend_studios()` always scores strictly on `raw_task` first (before Stage 1 Director analogies) to prevent Studio Pollution:

1. **Task Score**: Accent-folded, word-boundary matching (`keyword_matches_text`) gives `+3.0` per `high_weight` keyword hit and `+1.5` per `standard` hit.
2. **Workspace Score**: Adds `+3.0` per matching file, `+2.0` per folder, `+1.5` per extension, and `+2.0` per npm/Python dependency, capped at `6.0` so a repo's underlying stack reinforces without overriding a cross-domain prompt (such as making a launch video for a web app).
3. **Total Score**: `(task_score + workspace_score) * priority_weight`.
4. **Selection and Hybrid Blending**:
   - Primary studio requires `total_score >= 2.0`; otherwise falls back to `general`.
   - Up to `3` studios blend automatically when a secondary studio satisfies `(total_score >= 3.0 and total_score >= 0.45 * primary_score)` or `task_score >= 6.0`.
   - Blend weights: 1 studio (`1.0`), 2 studios (`0.6 / 0.4`), 3 studios (`0.5 / 0.25 / 0.25`).
   - Multi-studio runs automatically append a `cross_studio_coherence` hard quality gate requiring unified palette, typography, naming, and specs across every deliverable.
5. **Ecosystem Filtering and Scoped Exclusions**:
   - Studio mandatory skills, MCP servers, and grounding checklists are filtered strictly against installed local tools (`filter_grounding_checklist_for_ecosystem`).
   - Godot skills and MCPs are excluded unless `project.godot` exists or Godot terms appear in `raw_task`; `mandatory-visual-qa` activates only when `project.godot` exists in the workspace.

### 4. Adaptive Swarm Sizing and Legacy Profiles

By default (`profile="adaptive"`), `plan_adaptive_swarm()` sizes the run dynamically with no rigid upper ceiling:

| Scenario | Baseline Tracks | Director Scaling | Judges | Grounding | Target Score | Max Rounds |
| --- | --- | --- | --- | --- | --- | --- |
| Focused Mode (`execution_mode="focused"` or `auto` + 1 preplanned track) | `1` (Direct on disk; bypasses Group Synth & Lead Integrator) | Disabled | `2` (default) | Skipped on Fast-Start | `93` | `2` |
| Explicit count (`agents`, `competitors`, `tracks`, or `"N agents"` in prompt) | `N` (`>= 2`, uncapped) | Disabled | `2` if `N >= 5` else `1` | `N >= 4` | `93` if `N >= 5` else `91` | `2` |
| Small tweak (`<= 32` words, single studio, tweak keyword like `fix`/`logo`/`button`/`rename`) | `3` | Enabled | `1` | Disabled | `91` | `2` |
| Standard / complex / hybrid | `max(5, 4 + active_studios)` | Enabled | `2` | Enabled | `93` | `2` |
| Legacy `profile="fast"` | `3` | Disabled | `1` | Disabled | `91` | `2` |
| Legacy `profile="studio"` or `"marathon"` | `5` | Disabled | `2` | Enabled | `93` | `2` |

### 5. Conversation Context, Stack-Aware Memory, and Live Mid-Run Steering

- **Stack-Aware Persistent Memory & Auto-Graduating Attribution (`foxswarm_memory.py`, `foxswarm_lesson_attribution.py`)**: Before Stage 1/2 launch, `extract_task_stack_tokens()` extracts lowercase stack tokens from `raw_task`, `active_studios`, and `files_touched`, and `rank_memory_lessons()` ranks lessons from `~/.gemini/foxswarm/memory/lessons_learned.md` within the Stage 2 compact memory budget (`1,200` / `1,800` chars) with deterministic tie-breaking and clean empty-memory fallback. Alongside `lessons_learned.md`, `resolve_effective_attribution_mode()` runs `LESSON_ATTRIBUTION_MODE=auto` by default (cold-start `shadow`, graduating automatically to `enforce` at `>= 5` outcome events or `>= 1` quarantined lesson in `lessons_events.jsonl`, with 10% deterministic holdout lift and recency-decayed Beta-LCB filtering).
- **Trajectory & Live Steering**: When `use_trajectory=True`, Stage 0 captures the last `8` `USER_INPUT`/`PLANNER_RESPONSE` steps as compact context and snapshots initial `USER_INPUT` turns from both `trajectory()` and the parent `transcript.jsonl`. Before Stage 2 Lead Synthesis and before every Stage 3 Improver round, `poll_live_followups()` checks for new user chat messages and injects them as `Live User Follow-Up Steering` (`followup_injected` event).

---

## Stage 1: Reframe, Sharpen, and Reference Grounding

Stage 1 turns raw or under-specified prompts into sharp technical and visual briefs before workers diverge, embedding the `/reframe` and `/sharpen` methodology inspired by Lauren Tan ([@poteto](https://github.com/poteto), `pstack` and [poteto/noodle](https://github.com/poteto/noodle)).

### Parallel Director and Studio Grounders

When Stage 1 runs, FoxSwarm executes two role classes concurrently via `parallel(...)`:
1. **Creative & Technical Director (`stage_1_director`, `model_tier`, `retries=1`)**:
   - **Reframe**: Identifies 6 to 8 exact expert domain terms and 1 to 2 neighboring-field techniques (explicitly noting where analogies break) in `expert_terms_and_analogies`.
   - **Sharpen (deeper, not bigger)**: Rewrites the request into `sharpened_task` integrating unasked pro practices, rawest source materials, exact installed local tools/MCPs, and objective proof requirements.
   - **Deliverable Specification**: Produces `goal_title` (4 to 8 words), `goal_subtitle` (`<= 14` words), `look_dev_and_anti_slop`, `skills_playbook` (max 15 rules), `must_haves` (max 8), `verification_checks` (max 6), `execution_mode`, `shared_contracts` (3 to 8 concrete cross-module interface/DOM/CSS/JSON contracts), and disjoint `angles` (`name`, `strategy`, `owned_scope`, `do_not_touch`, `deliverable_contract`).
   - **Dynamic Squad Scaling**: When `allow_director_scaling=True`, the Director picks the exact number of parallel tracks the task genuinely needs (2 to 3 for a focused fix, 4 to 6 for a feature, 8 to 20+ for multi-module work).
2. **Reference Grounders (`stage_1_grounding`, one per active studio, `grounding_model="flash"`)**:
   - Read-only reconnaissance using only locally installed tools (`format_installed_grounding_tools_hint`), returning up to 5 verified references, 5 extracted specs/tokens, and 5 banned cliches.

### Fast-Start Bypass and Guaranteed Sharpening Gate

Callers can supply preplanned `tracks` (`>= 1` entries with `name` and `strategy`) to accelerate launch. However, when `auto_sharpen=True` (default), `is_request_already_sharpened()` guards against bypassing Stage 1 with vague prompts. A Fast-Start request passes only when it:
- Does not use conversational/vague phrasing (`"make it nicer"`, `"build me something cool"`, etc.).
- Provides a non-echoed `sharpened_task` (`>= 50` chars) or structured technical spec (`>= 220` chars with `>= 3` bullets and verification cues).
- Includes substantive `must_haves`, concrete non-generic `verification_checks`, detailed track scopes/strategies, and `>= 2` concrete technical/path spec signals (file paths, identifiers, dimensions, hex codes, CLI test commands, schemas, etc.).

Outcomes:
- **Verified sharpened Fast-Start**: Bypasses Stage 1 Director (`build_fast_start_director_pack`), skips grounding when `skip_grounding="auto"`, writes `brief.md`, and launches Stage 2 immediately.
- **Unsharpened Fast-Start fallback**: Runs Stage 1 Director to sharpen `sharpened_task`, `must_haves`, `shared_contracts`, and track strategies while preserving each preplanned track's explicit `owned_scope` and `do_not_touch` boundaries.

### Hybrid Contractor Memos and `brief.md`

At the end of Stage 1, FoxSwarm writes the complete reference dossier to `runs/<run_id>/brief.md` (`write_run_brief_file`) and checkpoints `state["phase_completed"] = "stage_1"`. Downstream sub-agents receive a compact plain-text Contractor Memo containing their exact assignment, inline Must-Haves, Verification Checks, Look-Dev bar, and scope-filtered `shared_contracts` (`filter_contracts_for_scope`), keeping `brief.md` as an optional reference only when blocked.

---

## Stage 2: Disjoint Parallel Builders, Waves, and 8-10 Group Synthesis

### 1. Execution Mode Planning (`resolve_execution_mode`)

Stage 2 selects between three execution strategies:
- **`focused`**: Executes 1 specialist directly on disk, saves `tracks/track_1.md` and `champion_r1.md`, bypasses Group Synthesis and Lead Integrator merge, then runs Stage 3 preflight probes, `final_render_ready`, `>= 2` Independent Judges, and the Surgical Improver loop. Selected when `execution_mode="focused"` or `execution_mode="auto"` receives exactly `1` preplanned track.
- **`parallel_builders`**: Each worker implements a distinct, non-overlapping module honoring `shared_contracts`. Selected automatically when `apply_to_workspace=True` and any of: explicit `execution_mode="parallel_builders"`, `competitors_count >= 8`, Director recommends `"parallel_builders"`, or multi-module build signals match `_has_multimodule_build_signal` (vetoed on brainstorm/compete prompts or pure creative studios `ai_visuals_brand` / `video_motion`).
- **`compete`**: Workers explore distinct competing architectural or creative approaches without mutating shared files concurrently, and Lead Synthesizer fuses the strongest breakthroughs. Selected automatically when `apply_to_workspace=False`, explicit `execution_mode="compete"`, or single-surface exploration tasks.

### 2. Direct Disjoint Disk Write Mode and Workspace Fast-Path (`are_track_scopes_disjoint`, `foxswarm_fastpath.py`)

Before spawning Stage 2 workers, `foxswarm_fastpath.py` runs zero-side-effect eligibility checks:
- `can_use_workspace_share(work_dir, git_enabled, git_root)` deterministically validates Git worktree eligibility upfront so non-Git or invalid paths never waste a spawn-and-retry cycle on `workspace="share"`.
- `resolve_direct_disjoint_write(apply_to_workspace, is_parallel_builders, disjoint_check, git_enabled, nongit_backup_ready)` verifies that rollback protection (Git tree snapshot or non-Git scope backup) and disjoint scope validation are both active before enabling direct disk writes.

When `execution_mode == "parallel_builders"`, `apply_to_workspace=True`, and `workspace_mode == "inherit"`, FoxSwarm validates every track's `owned_scope`:
- Rejects empty scopes, generic tokens (`"all"`, `"entire repo"`), wildcards (`*`, `?`, `[`), non-path descriptions, paths escaping workspace root, and any overlapping file or directory prefix between two tracks.
- **When disjoint (`direct_disjoint_write=True`)**:
  - Uses `effective_workspace="inherit"` directly on disk (protected by pre-run Git tree snapshot or non-Git `snapshot_owned_scopes_backup`).
  - Workers edit ONLY files inside `owned_scope`, never read `do_not_touch` siblings, run at most 1 fast syntax check (zero full test harnesses or Playwright suites inside Stage 2), and return a concise `< 600` word report listing edited paths, symbols, and syntax check output.
- **When scopes overlap or are non-disjoint**:
  - In Git repos: uses ephemeral `share` workspace mode (falling back safely to read-only `inherit` if unsupported), requiring complete reproducible unified `git diff` plus new file contents in `solution` (`< 2,200` words) before exit.
  - Outside Git repos (or on `share` fallback): runs read-only on `inherit`, returning reproducible unified diffs and file specs for the Lead Integrator to apply.

### 3. RAM-Aware Wave Scaling and Launch Stagger

- **Uncapped Parallel Launch (`compute_optimal_wave_size`)**: Launches ALL tracks simultaneously in a single wave whenever `free_ram_gb >= 2.0` OR `total < 20`, with no hard upper limit (supporting 2 to 50+ concurrent specialists).
- **Low-RAM Safety Batching**: Only when `total >= 20` AND live free physical RAM (read via Windows `GlobalMemoryStatusEx`, Linux `/proc/meminfo`, or macOS `sysctl hw.memsize`) drops below `2.0 GB` does FoxSwarm split into waves:
  - `1.0 GB <= free_ram < 2.0 GB`: `12` (`heavy`), `14` (`medium`), or `16` (`light`) agents per wave.
  - `free_ram < 1.0 GB`: `8` (`heavy`), `10` (`medium`), or `12` (`light`) agents per wave.
  - Explicit `wave_size` in `Args` always overrides automatic sizing.
- **Burst Staggering (`compute_wave_stagger_delay`)**: `0.0s` delay for waves of `<= 8` agents; `min(0.25 * idx, 6.0)` seconds for larger waves to avoid burst API rate-limit spikes.

### 4. Lossless Disk Tracks and 8-10 Intermediate Group Synthesis

Every completed worker output is written losslessly to `runs/<run_id>/tracks/track_<idx>_<slug>.md` (`write_all_track_files`).

To prevent context truncation during synthesis on large swarms, FoxSwarm checks `resolve_group_synthesis_threshold(direct_disjoint_write)`:
- Standard threshold: **`> 6` candidates** (v1.3.0 default; override via `FOXSWARM_GROUP_SYNTH_THRESHOLD`)
- Direct Disjoint Disk Write threshold: **`> 10` candidates** (because code is already written to disk and worker reports are compact; override via `FOXSWARM_GROUP_SYNTH_THRESHOLD`)

Whenever candidates exceed the threshold, `foxswarm_pipeline.run_wave_with_pipelined_groups()` can pipeline Stage 2 by writing completed worker tracks to disk and starting 8-10 Group Synthesis batches (`stage_2_semi`, running in the read-only `research` agent sandbox) as soon as `group_min` (8) fast workers finish while slower peers are still executing, preserving exact deterministic outcome ordering matching `wave_angles` and safe exception/cancellation isolation. Remaining unbatched tracks and subsequent multi-pass reductions use `partition_synthesis_groups(min_group=8, max_group=10)` so every group reads assigned track files via `read_file` and writes lossless outputs to `tracks/group_p<pass>_g<idx>.md` until the candidate count falls within threshold.

### 5. Lead Integrator / Synthesizer and Real-Pixel Visual A/B

- **Lead Integration (`stage_2_synth`, `retries=1`)**:
  - Polls live user follow-ups (`poll_live_followups("stage_2_synth")`).
  - Receives any `Incomplete / Stalled Tracks` for direct takeover so zero user requirements are dropped.
  - Reads all track/group files (or changed line ranges and cross-module glue in Direct Disjoint mode), reconciles interface drift, runs unified build/tests/silent QA ONCE, and returns `Champion v1` (`summary`, `merged_from`, `deliverable`, `files_touched`, `rendered_artifacts`, `ab_variants`, `self_checks_run`).
  - **Video Keyframes-First Rule**: On `video_motion` runs, Champion v1 renders crisp keyframes and a contact sheet (or fast preview) before Jury review rather than running a heavy 60fps full MP4 encode prematurely.
- **Real-Pixel Visual A/B Selector (`stage_2_visual_ab`)**:
  - Activated when `visual_ab=True`, or under `visual_ab="auto"` for greenfield visual tasks (`is_greenfield_visual_task` + `apply_to_workspace` + visual studio).
  - Lead renders 2 distinct headless PNG variants inside `runs/<run_id>/visual_ab/` (outside the target repo). When `verify_visual_ab_variants()` confirms `>= 2` non-empty files on disk, `Visual A/B Selector (Real Pixels)` (`devil_model`) inspects both images via `read_file`, selects the winner, lists up to 3 micro-details to borrow, and emits `ab_decision`. By default (`FOXSWARM_BLIND_IDS=1`), `assign_blind_ids()` maps variants to deterministic anonymized `A..Z` labels (`blind_ids_used=True`) to eliminate name and order bias at 0 token cost, prompting the selector to return only the anonymized ID and normalizing any optional leading `Variant ` prefix before lookup (set `FOXSWARM_BLIND_IDS=0` to restore raw variant labels).

Stage 2 then checkpoints `state["phase_completed"] = "stage_2"`.

---

## Stage 3: 0-Token Probes, Independent Jury, and Revision Loop

Every Stage 3 round follows a strict four-step verification loop: **Local Probes -> Independent Jury -> Dual Caps and Keep/Discard -> Vision-First Surgical Improver**.

### 1. Deterministic 0-Token Local Preflight Probes

Before invoking any Judge, `run_local_preflight_probes()` executes objective local checks concurrently off the event loop (unified 6-way parallel pool via `asyncio.to_thread`, 0 LLM tokens, bounded silent subprocesses) with lossless incremental artifact fingerprinting (`(realpath, mtime_ns, size)` plus local HTML `<script>`/`<link>` dependency tracking, per-file failure eviction, and automatic cache clearing on `DISCARD`/rollback), then emits `preflight_done`:

| Probe | Target Files / Scope | What It Verifies |
| --- | --- | --- |
| Disk Long-Dash Scan | Touched text files (`TEXT_SCAN_EXTS`, `<= 512 KB`) | Exact count and sample snippets of any `\u2014` (em-dash) or `\u2013` (en-dash). |
| Secret Leak Guard | Touched text files | Regex checks for 7 credential patterns (`21st_sk_`, `figd_`, `sbp_`, `sk-ant-`, `ghp_`/`gho_`, `AIzaSy`, private key PEM headers). |
| Personal Path Leak Guard (`foxswarm_probes_ext`) | Touched text files | `scan_personal_path_leaks()` flags concrete Windows (`<drive>:\Users\<user>` or `<drive>:/Users/<user>`), macOS (`/Users/<user>`), and Linux (`/home/<user>`) personal home paths while allowing relative paths and `~/...`. |
| Static Syntax and Lint | `.json`, `.py`, `.js`/`.mjs`/`.cjs`, `.toml`, `.yaml`/`.yml` touched files | `json.loads()`, `ast.parse()`, stdlib `tomllib` and optional `yaml.compose_all` (`SafeLoader`, redacted `OSError` paths), cached `node --check` via `foxswarm_probes_ext.probe_js_syntax_files()`, and `ruff check --no-cache --output-format concise` (`12s` bound if `ruff` is on `PATH`). |
| TypeScript Typecheck Probe (Opportunistic, `foxswarm_probes_ext`) | `.ts`/`.tsx` touched files | Bounded `CREATE_NO_WINDOW` `tsc --noEmit` (`20s` timeout, cached via `probe_typescript_tsc`) when `tsconfig.json` and `tsc` are present; skips cleanly when absent. |
| Cross-Module Contract Drift (`foxswarm_contracts`) | Touched JS/MJS/CJS/TS/TSX & Python files | Sub-second pure-stdlib `check_cross_module_contracts()` (`ast` + regex) verifying local imports against real target exports with zero false positives on external packages or TypeScript `import type`; formatted via `format_contract_drift_block()`. |
| Visual Artifact Check | Declared `rendered_artifacts` | Confirms each file exists on disk, is non-empty, and matches `VISUAL_ARTIFACT_EXTS` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.svg`, `.gif`, `.mp4`, `.mov`, `.pdf`). |
| Change Digest | Git tree diff or non-Git backup diff | Builds hunk-priority changed-file summaries (`8 KB/file`, `96 KB` total budget), inline diffs, and `git diff --stat` (`build_preflight_change_digest`). |
| Animation Fluidity Probe | `.webp`, `.gif`, `.webm`, `.mp4`, `.mov` | Native RIFF/ANMF WebP header parser, Pillow GIF frame parser, or `ffprobe`; on animation tasks flags choppy assets (`< 20` frames or `< 15.0` fps). |
| Headless Web Probe (Opportunistic) | Up to 6 `.html`/`.htm` files (if Python `playwright` installed) | Isolated `CREATE_NO_WINDOW` Chromium subprocess (`25s` timeout) checking `420x900` and `1280x800` viewports for `console_errors`, `page_errors`, and horizontal overflow (`> 2px` warning, `> 20px` severe). Cleanly skips when absent. |
| FFprobe / FFmpeg Media Probe (Opportunistic) | Up to 6 media files (`.mp4`, `.mov`, `.webm`, `.mkv`, `.wav`, `.mp3`, `.m4a`) | Inspects codecs, resolution, fps, duration, and runs EBU R128 loudness (`ebur128=framelog=quiet`) against `-14.0 LUFS` (flags `> 3.0 LU` deviation or `-inf` silent audio). Cleanly skips when absent. |

`foxswarm_probes_ext.classify_mechanical_preflight_blockers()` inspects the combined preflight report to classify deterministic mechanical blockers (syntax errors, JSON errors, TypeScript errors, long dashes, secret hits, personal path leaks, `animation_quality.low_fps_hits`) and synthesize a concise plain-text `fix_brief` for fast mechanical remediation, while preflight markdown surfaces `severe_overflow_hits` and `probe_coverage` notices for oversized files.

### 2. Independent Multi-Judge Panel and Backstage Visual Diffs

On visual runs with verified rendered artifacts, FoxSwarm emits `final_render_ready` before Jury scoring so the live monitor can open its Final Render viewer and scoped feedback composer (`jury_notes.jsonl`, injected automatically into Jury and Improver rounds). On multi-round visual runs, `foxswarm_visual_diff.py` captures round snapshots via `snapshot_round_visuals()` under `<run_dir>/tracks/round_visuals/` and builds Round 1 vs Round 2+ comparison sheets via `build_backstage_before_after_sheets()` under `<run_dir>/tracks/before_after/`, passing a compact `format_backstage_diff_block()` note strictly to Stage 3 Jury judges (`read_file`). These diff sheets stay 100% backstage and NEVER modify `rendered_artifacts`, `final_render_ready`, or UI state. Judges audit strictly read-only from preflight probes, changed-line digests, cross-module contract checks, backstage diff sheets, scoped user Jury notes, and visual PNGs (`read_file`), without re-running heavy builds or renders:

- **`judges_count == 1`**: Single `Full Jury Judge` (`devil_model`).
- **`judges_count == 2` (standard)**:
  - `Engineering & Proof Judge` (`model_tier`): Persistent stateful handle kept alive across rounds so Round 2+ performs fast delta verification against Round 1 blockers.
  - `World Benchmark Judge` (`devil_model`): Fresh-eyes stateless auditor per round comparing real rendered pixels and craft against studio reference standards.
- **`judges_count >= 3`**: Adds `Adversarial Edge-Case & Security Judge` (Judge 3), `Spec Traceability & UX Flow Judge` (Judge 4), and `Independent Specialist Judge #N` (Judge `N >= 5`).

Every judge returns `judge_schema`: overall `score`, 3 real 0-100 sub-scores (`score_engineering`, `score_design`, `score_polish`), `concrete_proof_verified`, `world_benchmark_passed`, `blocking_issues`, `minor_polish_issues`, `anti_patterns_triggered`, `strengths`, `surgical_fix_instructions`, `durable_lessons`, `verdict_summary`, and `verdict`.

### 3. Code-Enforced Dual Score Caps (`enforce_dual_caps`)

Judge scores are never trusted blindly; Python enforces deterministic penalties and hard ceilings after every round:

| Trigger / Cap ID | Condition | Score Effect |
| --- | --- | --- |
| Minor Polish Deduction | Each genuine user-visible entry in `minor_polish_issues` | `-1 pt` each, max `-3 pts` (never triggers a hard cap) |
| `proof_cap_80` | `requires_concrete_proof=True` and `concrete_proof_verified` is false/missing | Hard cap `80/100` + injected blocker |
| `visual_proof_cap_80` | `require_visual_proof=True` and `0` verified visual artifacts on disk | Hard cap `80/100` + injected blocker |
| `launch_proof_cap_80` | `require_launch_proof=True`, a runnable app, site, game, or extension was changed, and `runs/<run_id>/launch_proof.json` is missing, failed, older than the last edit, or does not cover every changed app. An Expo app that was only bundled also counts as missing | Hard cap `80/100` + injected blocker |
| `benchmark_cap_80` | `strict_world_benchmark=True` and `world_benchmark_passed` is false/missing | Hard cap `80/100` + injected blocker |
| `web_overflow_cap_80` | `strict_world_benchmark=True` and headless web probe detects `> 20px` horizontal overflow | Hard cap `80/100` + injected blocker |
| `media_loudness_cap_80` | `strict_world_benchmark=True` and FFmpeg EBU R128 deviates `> 3.0 LU` from `-14.0 LUFS` (or `-inf`) | Hard cap `80/100` + injected blocker |
| `anti_pattern_cap_75` | `strict_world_benchmark=True` and non-empty `anti_patterns_triggered`, deliverable/disk long-dash hit, or secret leak hit | Hard cap `75/100` + injected blocker |
| `static_syntax_cap_75` | Local probe detects `.json` or `.py` syntax errors | Hard cap `75/100` + injected blocker |
| `contract_drift_cap_75` | Cross-module contract drift detector flags unresolved local import/export mismatches | Hard cap `75/100` + injected blocker |
| `animation_fluidity_cap_75` | `strict_world_benchmark=True` and animation probe detects `< 20` frames or `< 15 fps` on animation task | Hard cap `75/100` + injected blocker |
| `web_runtime_cap_75` | `strict_world_benchmark=True` and headless Chromium detects console or page errors | Hard cap `75/100` + injected blocker |
| `media_corrupt_cap_75` | `strict_world_benchmark=True` and `ffprobe` fails to read media stream | Hard cap `75/100` + injected blocker |

Whenever any hard cap applies, original sub-scores are preserved in `sub_scores_before_cap` and individual sub-scores (`score_engineering`, `score_design`, `score_polish`) are clamped to at most `capped_score + 5`. Ungraded (`None`/malformed) judge scores are parsed via `parse_optional_score` and excluded from round denominators rather than coerced to `0`. Fake empty-issue strings (`"none"`, `"aucun"`, `"n/a"`, `"no blocking"`, etc.) are stripped by `clean_issue_list()`.

### 4. Keep / Discard Ranking, Rollback, and Stop Conditions

`compute_round_ranking()` computes the lexicographic tuple:

```python
rank_tuple = (min_score, -blocking_total, avg_score, int(all_benchmarks_passed))
```

- **`KEEP`** (Round 1 or `rank_tuple > best_rank_tuple`): Promotes candidate to `best_champion`, snapshots Git tree checkpoint (or non-Git backup), and resets `stagnation_count = 0`.
- **`DISCARD`** (equal or lower rank): Increments `stagnation_count` and automatically rolls back the workspace via `restore_git_tree()` or `restore_workspace_files()` (passing `candidate_files` on non-Git workspaces).
- **Checkpoint**: Persists `arena_state.json` (including `best_git_tree` and `best_git_files` so resuming after Round 1 never reverts kept improvements) and emits `round_judged`.

The Stage 3 loop exits cleanly when any of these conditions holds:
1. **Approved**: `min_score >= target_score` AND `blocking_total == 0` AND (`all_benchmarks_passed` when `strict_world_benchmark=True`).
2. **Wall-time budget reached**: Elapsed wall time `>= max_wall_minutes * 60` (only when `max_wall_minutes` is explicitly set; default is uncapped `None`).
3. **Stagnation guard**: `stagnation_count >= 2` (2 consecutive non-improving rounds).
4. **Max rounds reached**: Stops unless **Express Round 3** triggers (`should_run_express_round_3`): on `"studio"` or `"adaptive"` profiles, if the final scheduled round nearly passed (`min_score >= max(89, target_score - 3)`, `blocking_total <= 2`, and `>= 3.0` minutes remaining if a wall budget is set), FoxSwarm grants 1 automatic micro-polish round.

### 5. Vision-First Surgical Improver and Memory Persistence

When another round is needed, FoxSwarm polls live user follow-ups and invokes `Vision-First Improver` (`stage_3_r<n>_improve`, `model_tier`) in either `SURGICAL_UPGRADE` mode (`stagnation_count == 0`) or `CREATIVE_FORK` mode (`stagnation_count >= 1`). The Improver inspects current rendered PNGs via `read_file`, resolves every blocker, cap trigger, and polish note without regressing `strengths_to_preserve`, runs verification silently once, and feeds the new candidate into the next Jury round.

After Stage 3 exits and `final_approved` is evaluated (so unapproved or failed runs never pollute durable memory), up to `3` deduplicated `durable_lessons` from `best_verdicts` pass `foxswarm_harness_guards.py` verdict-leakage validation and personal-path scrubbing (`FOXSWARM_HARNESS_GUARDS=1`), are saved atomically under cross-platform `atomic_lockfile` to `~/.gemini/foxswarm/memory/lessons_learned.md` (when `save_memory=True`), and record outcome/admission events in `lessons_events.jsonl` / `lessons_store.json` when `LESSON_ATTRIBUTION_MODE` resolves active (`auto` default). Then `arena_state.json` is marked `"done"`, `run_finished` is emitted, `latest_run.json` is updated, and the complete structured result JSON is printed.

---

## Quota-Wait Auto-Resume & Checkpointing

Long multi-agent runs can hit Antigravity's 5-hour usage/quota window mid-execution. FoxSwarm handles quota exhaustion using pure Python 3 stdlib logic (`skills/foxswarm/scripts/foxswarm_quota.py` and `skills/foxswarm/scripts/foxswarm_resume.py`) with zero undocumented local ports, zero quota-bypass tricks, and zero wasted rework on resume.

### 1. Quota Error Classification and Reset Delay Parsing

- **Strict Classification (`is_quota_or_rate_limit_error`)**: Accurately identifies `RESOURCE_EXHAUSTED`, HTTP `429`, `"quota"`, `"usage limit"`, `"rate limit"`, `"resets in"`, `"try again in"`, and `"too many requests"` while rejecting ordinary syntax errors, runtime exceptions, and unit-test tracebacks.
- **Reset Window Parsing (`parse_quota_reset_delay_s`)**: Parses RFC 9110 `Retry-After` headers, relative durations (`"2h 15m"`, `"45m"`, `"300s"`), ISO-8601 timestamps, and clock reset times, appends a `30s` safety buffer (`buffer_s=30`), clamps between `30s` and `21600s` (6 hours), and falls back gracefully to bounded backoff (`default_wait_s=900`) when no explicit reset time is reported.
- **Reason Hygiene (`sanitize_quota_reason`)**: Scrubs secrets, PII, personal paths, and long dashes (max `240` chars) before persisting checkpoints or emitting live telemetry.

### 2. Atomic Checkpointing, SHA-256 Verification, and Exact Resume

Whenever a stage or track pauses for quota (and incrementally as Stage 2 tracks finish), FoxSwarm writes atomic checkpoints (temp file + `os.replace`, UTF-8 without BOM) to both `<run_dir>/arena_state.json` and `<run_dir>/resume_checkpoint.json`:

| Field | Purpose |
| --- | --- |
| `status` | Set to `"paused_quota"` while awaiting quota reset (restored to `"running"` on resume and `"done"` on finish). |
| `paused_stage` / `current_round` | Exact stage (`stage_1`, `stage_2`, `stage_3`) and Stage 3 round index to resume from. |
| `completed_tracks` | Verified completed track records (`index`, `angle_name`, `file_path`, `sha256`, `size_bytes`, `summary`) computed via `compute_file_sha256()`. |
| `pending_tracks` | Unfinished tracks (`index`, `angle_name`, `owned_scope`) scheduled to execute on resume. |
| `completed_groups` | Verified intermediate 8-10 synthesis groups (`pass`, `group_idx`, `file_path`, `sha256`, `size_bytes`). |
| `best_git_tree` | Preserved Git tree snapshot hash so kept Stage 2/3 workspace progress is never lost. |
| `quota_reason`, `resume_at_iso`, `resume_after_s`, `quota_wait_attempts` | Sanitized pause reason, UTC ISO-8601 target resume timestamp, wait duration, and cycle counter (also mirrored inside nested `quota_pause` metadata). |
| `resume_args` | Ready-to-invoke `run_workflow` `Args` dictionary containing `resume_run_id` and `task`. |

Key safety guarantees on pause and resume:
- **Zero Duplicate Work (`resume_run_id`)**: Restores the Stage 1 brief, validates every recorded `tracks/track_X.md` file on disk via `verify_completed_tracks()` (SHA-256 + size check), skips all verified completed tracks, and dispatches ONLY `pending_tracks` from the exact `paused_stage` / `current_round`.
- **Lease-Preserving Rollback Isolation**: `QuotaExhaustedError` pauses never trigger destructive workspace rollback (`restore_git_tree` / `restore_workspace_files`), keeping verified edits and `best_git_tree` intact on disk.
- **Run Pruning Protection**: `prune_old_runs()` protects `paused_quota` run directories from automatic eviction while waiting for quota reset.

### 3. Wave-Coordinated 0-Token Waiting and Live Monitor State

- **Cooperative 0-Token Wait (`wait_for_quota_reset_async`)**: With default `quota_auto_resume=True`, `quota_max_wait_minutes=330` (5.5 hours covering Antigravity's full 5-hour quota window), `quota_max_wait_cycles=3`, and `quota_poll_seconds=5`, FoxSwarm sleeps silently in cancellable `5s` `asyncio.sleep` slices consuming `0` LLM tokens. Concurrent quota failures across a parallel Stage 2 wave coordinate into one shared wait cycle instead of redundant per-agent sleeps.
- **Cancel Sentinel & Live Telemetry**: Every `5s` slice checks `is_run_cancelled_sentinel()` and live user steering, updates remaining ETA in `arena_state.json`, and streams `quota_paused` and `quota_resumed` events to `live_events.jsonl` (updating `latest_run.json` status cleanly across `running -> paused_quota -> running -> done`).
- **Sidecar & MCP App Observability**: `shared/backend_core.mjs` (`extractQuotaPauseInfo`) preserves `status: "paused_quota"` (immune to anti-zombie failure downgrade) and surfaces `quota_pause` metadata so `#liveStatus` (`.live-pill.is-paused-quota`, `"Quota paused"`) and the monochrome Option C Dynamic Island (`#focusIsland.is-paused-quota`, semantic `--warn` dot + live `tabular-nums` ETA countdown from `resume_at_iso`) render cleanly in both dark and light themes.

### 4. Graceful Handoff and Native Antigravity `schedule` Tool

When `quota_auto_resume=False` or when `quota_max_wait_minutes` / `quota_max_wait_cycles` is exceeded, `foxswarm_workflow.py` preserves all verified tracks and workspace progress (no rollback), emits `run_finished` with `data.status="paused_quota"` (`approved: False`), and prints the structured JSON payload produced by `build_paused_quota_handoff()`:
- Top-level fields: `status` (`"paused_quota"`), `approved` (`False`), `run_id`, `resume_run_id`, `paused_stage`, `quota_reason`, `resume_after_s`, `resume_at_iso`, `quota_wait_attempts`, `completed_tracks`, `pending_tracks`, `completed_groups`, `current_round`, `best_git_tree`, `resume_args`, `schedule_tool_call` (`{"DurationSeconds": <int>, "Prompt": "<resume prompt>"}`), and `resume_cli_command`.
- The parent Antigravity orchestrator can pass `schedule_tool_call` directly into Antigravity's native `schedule(DurationSeconds=..., Prompt=...)` tool so the conversation wakes automatically after quota reset and invokes `run_workflow` with `resume_args`.

### 5. Standalone Zero-Token Resume CLI (`foxswarm_resume.py`)

`skills/foxswarm/scripts/foxswarm_resume.py` is a hardened pure-stdlib CLI (`argparse`, zero `shell=True`/`eval`/`exec`, strict `^[A-Za-z0-9_.-]{3,160}$` `run_id` validation, and path-traversal/symlink rejection):

| Flag | Behavior |
| --- | --- |
| `--list-paused` | Lists all `paused_quota` runs in `--runs-dir` with resume ETA and track counts. |
| `--status --run-id <id>` | Validates `resume_checkpoint.json`, verifies completed track SHA-256 digests, and runs optional read-only `git cat-file -t` verification (`shell=False`, `CREATE_NO_WINDOW`). |
| `--export-args --run-id <id>` | Prints exact `resume_args` and `schedule_tool_call` JSON for `run_workflow` / native `schedule`. |
| `--wait --run-id <id> [--poll-seconds 5]` | Waits silently at `0` tokens until `resume_at_iso` or cancel sentinel, re-validates checkpoint integrity, and outputs ready-to-run resume JSON. |
| `--runs-dir <dir>`, `--poll-seconds <float>`, `--json` | Custom runs directory override, polling interval (default `5.0`, min `0.02`), and machine-readable stdout JSON. |

Exit codes: `0` (ready / ok), `1` (error / corrupt checkpoint), `2` (cancelled via sentinel).

---

## Studio Profiles Reference

All 9 built-in studio profiles live in `skills/foxswarm/studios/studio_profiles.json` (`schema_version: "5.5"`, validated by `validate_studio_profiles()`). Global invariants enforce `zero_long_dashes_fr: true` and `silent_verification_only: true`.

| Studio ID | Visual Studio | RAM Profile | Render Concurrency | Priority Weight | Reference Benchmarks |
| --- | --- | --- | --- | --- | --- |
| `video_motion` | Yes | `heavy` | `1` | `1.0` | Apple Keynote Launch Film, Google Hardware/AI Launch Film, Linear & Stripe 60fps Motion |
| `3d_webgl` | Yes | `heavy` | `1` | `1.0` | Awwwards SOTD WebGL/WebGPU, Pixar/Blender Studio AgX Lookdev, Precision Parametric CAD/DfAM |
| `games` | Yes | `heavy` | `1` | `1.0` | Nintendo, Supercell, Indie-GOTY (Celeste, Hades, Hollow Knight, Balatro) |
| `apps_web_ui` | Yes | `medium` | `2` | `1.0` | Apple iOS HIG & Liquid Glass, Linear & Raycast, Stripe / Vercel / Awwwards SOTD |
| `mobile_native` | Yes | `medium` | `2` | `1.0` | Apple HIG, Material Design, platform-native accessible interactions |
| `ai_visuals_brand` | Yes | `medium` | `2` | `1.0` | Pentagram / Collins / Wolff Olins, Apple Keynote / Deck.gallery, Cannes Lions / D&AD Craft |
| `code_strategy` | No | `light` | `4` | `1.0` | Google Staff/Principal Engineering, Stripe Engineering, Trail of Bits / OWASP ASVS, Clean Architecture |
| `documents_research` | No | `light` | `4` | `1.1` | McKinsey / BCG Report Craft, The Economist Data Clarity, Primary-Source Research |
| `general` | No | `light` | `4` | `0.5` | Top 1% Domain Industry Standard, Zero-Filler Verifiable Craftsmanship |

### Per-Studio Signals, Gates, and Anti-Patterns

- **`video_motion` (Studio Video, Motion Design & Audio)**
  - **Workspace signals**: `remotion.config.*`, `hyperframes.config.json`, `STORYBOARD.md`, `BEATMAP.md`, `manim.cfg`, `.mp4`/`.mov`/`.srt`, `remotion`/`@motion-canvas/*`/`hyperframes`/`manim` deps.
  - **Core gates**: `vm_probe_spec` (exact resolution, CFR fps, H.264 `yuv420p` BT.709, `+faststart`), `vm_visual_contact_sheet_and_anti_freeze` (`ffmpeg look` + `read_file`), `vm_audio_loudness_and_sync` (`-14.0 LUFS`, True Peak `<= -1.0 dBTP`, SFX `-12 dB`), `vm_determinism_and_physics` (no `Math.random()`/`Date.now()`/linear easing), `vm_safe_zones_and_copy`, `vm_hardware_render_hygiene` (`render_concurrency = 1`).
  - **Key anti-patterns**: Mixing two master video engines, blurry zoomed raster text (`will-change: transform` on zoom containers), uninspected renders, clipping audio, or generic purple gradient templates.

- **`3d_webgl` (Studio 3D, WebGL/WebGPU, Blender & CAD/3D Print)**
  - **Workspace signals**: `scene.blend`, `blender_scene.py`, `.blend`/`.glb`/`.gltf`/`.hdr`/`.glsl`/`.wgsl`/`.scad`/`.stl`/`.3mf`/`.step`, `three`/`@react-three/*`/`build123d`/`cadquery`/`trimesh` deps.
  - **Core gates**: `3d_multi_angle_visual_qa` (`>= 3` angles via Blender `look` or multi-viewport Playwright), `3d_glb_pipeline_and_material_survival` (`<= 5 MB` optimized GLB via discrete `gltf-transform` steps, never `optimize`), `3d_webgl_runtime_perf_and_console` (0 console/deprecation warnings, `<= 100` draw calls, bounded DPR, zero `setState` in `useFrame`), `3d_physical_grounding_and_pbr` (HDRI IBL, `min_y = 0.0`, AgX/ACESFilmic), `3d_cad_dfm_and_print_safety` (watertight manifold, zero auto-print without explicit confirmation and empty-bed check).
  - **Key anti-patterns**: Raw primitive placeholders (`BoxGeometry`/`SphereGeometry`), missing IBL causing pitch-black metals, deprecated Three.js APIs (`RGBELoader`, `examples/jsm/`, `THREE.Clock`), or blind delivery without 3-angle renders.

- **`games` (Studio Jeux Video: 2D/3D, WebGL, Godot, Unity & Pixel Art)**
  - **Workspace signals**: `project.godot`, `export_presets.cfg`, `addons/gut`, `.tscn`/`.gd`/`.gdshader`/`.tres`, `phaser`/`pixi.js`/`@dimforge/rapier*`/`pygame` deps.
  - **Core gates**: `game_godot_parse_boot` (when `project.godot` exists), `game_gdscript_static` (`gdformat`/`gdlint` + strict typing when `.gd` modified), `game_headless_tests`, `game_real_visual_qa`, `game_webgl_perf` (`< 16.7ms` frame time, `< 100` draw calls), `game_3d_asset_integrity`.
  - **Key anti-patterns**: Primitive boxes substituting for 3D props, unpadded sprites with clipped shadows (`< 20px` margin), linear stiff tweens, frame-rate-dependent physics, or unverified gameplay code.

- **`apps_web_ui` (Studio Apps, Mobile & Web UI)**
  - **Workspace signals**: `DESIGN.md`, `tailwind.config.*`, `components.json`, `manifest.json`, `next.config.*`, `.tsx`/`.jsx`/`.css`/`.svelte`/`.vue`, `next`/`react`/`tailwindcss`/`vite` deps.
  - **Core gates**: `ui_build_typecheck`, `ui_multi_viewport_visual` (`1440x900`, `1280x800`, `390x844`, `0` horizontal scroll), `ui_zero_runtime_errors` (0 console/hydration/404 errors), `ui_anti_slop_lint`, `ui_a11y_lighthouse` (WCAG 2.2 AA `>= 4.5:1`, `:focus-visible`, `prefers-reduced-motion`, `>= 44x44px` touch targets), `ui_60fps_and_worst_case` (composite-only motion, loading/error/empty/populated states, `tabular-nums`), `ui_expo_mobile_native`.
  - **Key anti-patterns**: `transition: all`, layout-property animations, `window.alert()`/`confirm()` in Chrome MV3 `sidePanel`, `100vh` breaking mobile viewports, invented vanity metrics, or AI slop purple-indigo gradients and emoji icons.

- **`mobile_native` (Studio Native Mobile)**
  - **Workspace signals**: Expo/Capacitor configs and dependencies, native project directories, Android manifests or Android-specific Gradle plugins, and iOS-specific Xcode project settings or Podfiles. Generic Gradle filenames, Swift/Kotlin source extensions and macOS-only Xcode projects alone are not mobile evidence. Explicit native-only UI requests omit browser-only gates; explicit mixed web/native requests retain both, while backend-only requests do not inherit workspace-only native visual gates.
  - **Core gates**: `mobile_native_safe_areas`, `mobile_native_touch_targets` (44 pt on iOS, 48 dp on Android), `mobile_native_states`, `mobile_native_build`. The existing automated launch-proof checker supports Expo, web, Electron, Godot and browser extensions. Standalone Xcode and Android/Gradle apps are not yet recognized by that checker; the native profile calls for applicable build checks and device/emulator inspection where available, but startup must be verified separately. Unsupported or unrun platform checks must be explicitly reported. A screenshot or Jury approval alone is not proof that the app launched.
  - **Key anti-patterns**: Obscured controls, tiny unlabeled touch targets, untested native builds or device checks.

- **`ai_visuals_brand` (Studio Visuels IA, Identite de Marque & Decks)**
  - **Workspace signals**: `slides_plan.json`, `BRAND.md`, `DESIGN.md`, `tokens.json`, `.pptx`/`.svg`, `pptxgenjs`/`python-pptx` deps.
  - **Core gates**: `vis_self_inspection` (`read_file` on rendered PNGs), `vis_logo_svg_audit` (0 live `<text>`, 0 embedded rasters, legible at 16px monochrome), `vis_rgba_margin` (`>= 20px` clear transparent border via Pillow `getbbox()`), `vis_slide_deck_qa` (`>= 40%` whitespace, `<= 45` words/slide), `vis_oneshot_hero` (`overflow-x: clip`, live `<video id="hero-video">`), `vis_french_hygiene` (0 long dashes).
  - **Key anti-patterns**: Pillow primitive logos, fake text-in-a-box company logos, uniform gray-box slide grids, clipped drop shadows, or baked checkerboard backgrounds.

- **`code_strategy` (Studio Ingenierie Logicielle, Architecture, Securite & Strategie)**
  - **Workspace signals**: `pyproject.toml`, `requirements.txt`, `package.json`, `tsconfig.json`, `Cargo.toml`, `go.mod`, `pytest.ini`, `vitest.config.ts`, `SPEC.md`, `Dockerfile`, `.py`/`.ts`/`.go`/`.rs`/`.sql`.
  - **Core gates**: `code_full_test_pass` (fresh full suite exit 0), `code_tdd_proof` (real behavior tests, not mock-only assertions), `code_static_clean` (syntax/lint/typecheck), `code_security_boundary` (0 secrets, parameterized queries, path validation, no silent `except: pass`), `code_diff_simplicity`, `code_spec_traceability`, `code_french_hygiene`.
  - **Key anti-patterns**: Unverified `"should pass"` claims, patching symptoms without root cause, shipping 0 tests, hallucinated APIs, or YAGNI over-engineering.

- **`documents_research` (Documents, Data & Research)**
  - **Workspace signals**: `.docx`/`.xlsx`/`.pptx`, `python-docx`/`openpyxl`/`python-pptx` deps.
  - **Core gates**: `doc_render_check` (every page rendered and inspected), `doc_formula_check` (0 formula errors, totals verified), `doc_sources_check` (every figure traced to a source that was really opened), `doc_language_hygiene`.
  - **Key anti-patterns**: Invented figures or sources, hardcoded results where a formula is expected, or generic filler paragraphs.

- **`general` (Studio Polyvalent Qualite Maximale)**
  - **Fallback role**: Activated whenever no domain studio scores `>= 2.0`.
  - **Core gates**: `gen_concrete_verification` (every claim/calculation/file verified directly) and `gen_french_hygiene` (zero long dashes).

---

## Complete `run_workflow` Arguments Reference

Every parameter below is read directly by `skills/foxswarm/scripts/foxswarm_workflow.py` from `Args`.

### Core Task, Goal, and Session Context

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `task` | `string` | **Required** | Complete user request. Workflow raises `ValueError` if empty. |
| `goal_title` | `string` | `""` | Crisp 4 to 8 word reformulated goal displayed at `t=0s` (sanitized, max `96` chars). |
| `goal_subtitle` | `string` | `""` | Crisp `<= 14` word summary displayed under the goal title (sanitized, max `140` chars). |
| `studios` | `string \| list[str]` | `"auto"` | `"auto"` for automatic 1 to 3 studio detection/blending, or explicit studio ID(s) (comma-separated string or list). |
| `profile` | `string` | `"adaptive"` | `"adaptive"` (zero-tier dynamic scaling), or backward-compatible `"fast"`, `"studio"`, `"marathon"` (mapped to `"studio"`). |
| `use_trajectory` | `bool` | `True` | Pulls recent conversation turns (`last=8`) and polls `USER_INPUT` turns (`last=20`) for live mid-run steering. |
| `parent_conversation_id` | `string` | Auto (`CONVERSATION_ID` / `ANTIGRAVITY_CONVERSATION_ID`) | Parent Antigravity conversation ID used to correlate runs and poll disk transcripts. |

### Squad Scaling, Execution Mode, and Fast-Start

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `agents` (alias `competitors`) | `int` | Auto | Explicit number of parallel workers (`>= 2`, uncapped). Disables Stage 1 Director auto-scaling when set. |
| `wave_size` | `int` | Auto (`RAM`-aware) | Explicit cap on workers launched per parallel wave. Overrides `compute_optimal_wave_size()`. |
| `angles` | `list[str]` | `[]` | Optional angle names passed as hints to the Stage 1 Creative Director. |
| `execution_mode` | `string` | `"auto"` | `"auto"` (recommended on multi-file workspaces), `"focused"` (1 Specialist + 2 Independent Judges), `"parallel_builders"`, or `"compete"`. |
| `auto_sharpen` | `bool` | `True` | Enforces Reframe + Sharpen in Stage 1 and gates Fast-Start via `is_request_already_sharpened()`. |
| `tracks` | `list[dict] \| JSON string` | `[]` | Preplanned tracks (`name`, `strategy`, optional `owned_scope`, `do_not_touch`, `deliverable_contract`, `skills`, `tools`). Requested `skills` and `tools` are always kept for that track (no ceiling) and completed by the engine; the full catalog is written to `runs/<run_id>/toolkit.md`. Enables Fast-Start when `>= 1` valid track is supplied. |
| `sharpened_task` | `string` | `""` | Pre-sharpened specification used by Fast-Start. |
| `must_haves` | `list[str] \| string` | `[]` | Verifiable must-have requirements for Fast-Start (and sharpened-spec check). |
| `verification_checks` | `list[str] \| string` | `[]` | Concrete objective checks for Fast-Start (and sharpened-spec check). |
| `look_dev` | `string` | `""` | Look-Dev and anti-slop direction override for Fast-Start. |
| `shared_contracts` | `list[str \| dict] \| string` | `[]` | Cross-module interface, DOM ID, CSS state class, function, or JSON contracts pinned across parallel builders, with optional `why` rationales (`{"contract": "...", "why": "..."}` or `"Contract \| why: rationale"`). |
| `enable_grounding` | `bool \| None` | Preset default | Explicitly force Stage 1 Reference Grounders on or off. |
| `skip_grounding` | `string \| bool` | `"auto"` | `"auto"` skips grounding on verified Fast-Start runs (unless `enable_grounding=True`); `"true"`/`True` always skips; `"false"`/`False` forces grounding. |

### Model Selection

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `model` | `string` | `"inherit"` | Primary model used for Director, Stage 2 workers, Lead Integrator, Tech Judge, and Improver. |
| `devil_model` | `string` | `model` (`"inherit"`) | Model used for World Benchmark / extra Judges and the Visual A/B Selector. |
| `grounding_model` | `string` | `"flash"` | Model used for Stage 1 read-only Reference Grounders. |

### Workspace, Safety, and Proof Controls

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `apply_to_workspace` | `bool` | `False` | Enables real file edits on `cwd`, Direct Disjoint Disk Write Mode, Git/backup safety, and default proof enforcement. |
| `workspace_mode` | `string` | `"inherit"` | Antigravity workspace mode (`"inherit"`, `"branch"`, or `"share"`). |
| `git_safety` | `bool` | `True` | Enables isolated `GIT_INDEX_FILE` tree checkpoints and automatic rollback when `cwd` is a Git repo. |
| `backup_safety` | `bool` | `True` | Enables non-Git file backup snapshots (`runs/<run_id>/backups/`) and rollback outside Git repos. |
| `requires_concrete_proof` | `bool` | `apply_to_workspace` | Enables the automatic `80/100` `proof_cap_80` when judges do not confirm verified execution/visual proof. |
| `require_visual_proof` | `bool` | `apply_to_workspace and is_visual_studio` | Enables the automatic `80/100` `visual_proof_cap_80` if zero verified visual artifacts exist on disk. |
| `require_launch_proof` | `bool` | `apply_to_workspace and requires_concrete_proof` | Enables the automatic `80/100` `launch_proof_cap_80` when a changed app, site, game, or extension was never proven to start. Tests, docs, and backend-only changes are exempt. |
| `visual_ab` | `"auto" \| bool` | `"auto"` | Enables headless 2-variant A/B PNG prototyping and Real-Pixel Visual A/B Selection (`"auto"` activates on greenfield visual workspace tasks). |
| `strict_world_benchmark` | `bool` | `True` | Enforces benchmark gate (`benchmark_cap_80`), anti-pattern caps (`75/100`), and probe runtime/fluidity/loudness/overflow caps. |

### Jury, Revision Loop, and Watchdog Overrides

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `judges_count` | `int` | Preset (`1` or `2`) | Number of independent Stage 3 judges (`>= 1`, uncapped). |
| `max_rounds` | `int` | Preset (`2`) | Maximum Stage 3 Jury/Improver rounds (`>= 1`, uncapped; Express Round 3 may add `+1` when nearly passing). |
| `target_score` | `int` | Preset (`91` or `93`) | Minimum score required across all judges (with `0` blockers) for early approval. |
| `max_wall_minutes` | `float \| None` | `None` (uncapped) | Optional wall-clock budget in minutes; stops cleanly on best champion if reached between rounds. |
| `agent_stall_timeout_s` | `float \| None` | Phase-calibrated | Overrides inactivity stall timeout (seconds) in `await_with_stall_watchdog()`. |
| `agent_hard_timeout_s` | `float \| None` | Phase-calibrated | Overrides total hard timeout ceiling (seconds) per agent call. |
| `agent_watchdog_poll_s` | `float \| None` | `10.0` | Overrides transcript progress polling interval (seconds). |
| `recover_on_stall` | `bool` | `True` | Launches 1 focused recovery retry (`0.75x` timeouts) when a worker hits `AgentStallError`. |

### Quota-Wait Auto-Resume Controls

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `quota_auto_resume` | `bool` | `True` | Enables cooperative 0-token in-workflow waiting (`asyncio.sleep`) on Antigravity quota/rate-limit errors (`RESOURCE_EXHAUSTED`, HTTP `429`), resuming pending work automatically once quota resets. When `False`, exits cleanly with `status: "paused_quota"` and a native `schedule` handoff payload. |
| `quota_max_wait_minutes` | `float` | `330` | Maximum in-workflow wait duration in minutes (`330` = 5.5 hours, covering Antigravity's full 5-hour quota window) before handing off cleanly with `status: "paused_quota"`. |
| `quota_max_wait_cycles` | `int` | `3` | Maximum consecutive quota wait cycles allowed in one workflow invocation before exiting with a structured `paused_quota` handoff. |
| `quota_poll_seconds` | `float` | `5` | Cancellable sleep slice interval in seconds used to check the cancel sentinel, poll live user steering, and refresh remaining ETA at 0 token cost. |
| `quota_default_wait_seconds` | `int` | `900` | Fallback base wait duration in seconds (bounded backoff) when a quota error omits an explicit reset duration or timestamp. |

### Persistence, Resume, and Path Overrides

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `save_memory` | `bool` | `True` | On approved runs (`final_approved`), appends up to 3 verdict-leakage-checked durable Jury lessons into `~/.gemini/foxswarm/memory/lessons_learned.md` and records attribution events (`LESSON_ATTRIBUTION_MODE=auto`). |
| `checkpoint_enabled` | `bool` | `True` | Persists atomic `arena_state.json` and `resume_checkpoint.json` checkpoints across Stage 1, incremental Stage 2 tracks, Stage 2 completion, and each Stage 3 round. |
| `resume_run_id` | `string \| None` | `None` | Resumes a prior run from its saved `arena_state.json` and `resume_checkpoint.json`, restoring the Stage 1 brief, verifying SHA-256 digests on completed `tracks/track_X.md` files to skip finished work, and executing only pending tracks from the exact paused stage/round. |
| `runs_dir` | `string` | `FOXSWARM_RUNS_DIR` | Custom directory for run checkpoints, events, briefs, tracks, and backups. |
| `studio_profiles_path` | `string` | `studios/studio_profiles.json` | Custom studio profiles JSON file path. |
| `foxswarm_core_path` (alias `arena_core_path`) | `string` | Auto-discovered | Explicit filesystem path to `foxswarm_core.py`. |

---

## Launch Examples

### Standard Adaptive Launch

```python
run_workflow(
    ScriptPath="<plugin-root>/skills/foxswarm/scripts/foxswarm_workflow.py",
    Description="FoxSwarm: Build billing webhook handler and tests",
    Args={
        "task": "Implement idempotent Stripe billing webhook ingestion with signature verification and pytest coverage.",
        "goal_title": "Idempotent Billing Webhook Ingestion",
        "goal_subtitle": "Verify signatures, persist events safely, and pass full pytest suite",
        "studios": "auto",
        "execution_mode": "auto",
        "apply_to_workspace": True,
        "requires_concrete_proof": True,
        "strict_world_benchmark": True,
        "git_safety": True,
        "save_memory": True,
        "use_trajectory": True,
        "model": "inherit",
    },
)
```

### Fast-Start Launch with Disjoint Parallel Builders

```python
run_workflow(
    ScriptPath="<plugin-root>/skills/foxswarm/scripts/foxswarm_workflow.py",
    Description="FoxSwarm: Parallel API and UI dashboard module build",
    Args={
        "task": "Add usage quota API endpoint and quota gauge card in the settings dashboard.",
        "goal_title": "Usage Quota API and Dashboard Gauge",
        "goal_subtitle": "Ship typed quota endpoint, responsive gauge card, and exit-0 tests",
        "sharpened_task": "Implement GET /api/quotas returning {used, limit, resetAt} in server/quotas.ts and render a WCAG AA QuotaGauge card in web/components/QuotaGauge.tsx verified at 1440px and 390px.",
        "must_haves": [
            "GET /api/quotas returns 200 JSON {used: number, limit: number, resetAt: string}",
            "QuotaGauge renders tabular-nums usage bar with loading, empty, and error states",
        ],
        "verification_checks": [
            "npm test exits 0 covering quota calculation and edge cases",
            "Headless Playwright check at 1440x900 and 390x844 confirms 0 console errors and 0 horizontal overflow",
        ],
        "shared_contracts": [
            "Endpoint contract: GET /api/quotas returns JSON { used: number, limit: number, resetAt: string }",
            "DOM contract: QuotaGauge root exposes data-testid='quota-gauge' and CSS state class .is-over-limit",
        ],
        "tracks": [
            {
                "name": "Quota_API",
                "strategy": "Implement quota service, route handler, and unit tests in server/.",
                "owned_scope": "server/quotas.ts, server/quotas.test.ts",
                "do_not_touch": "web/",
                "deliverable_contract": "Working GET /api/quotas route with unit tests exiting 0.",
            },
            {
                "name": "Quota_UI",
                "strategy": "Build QuotaGauge component and CSS tokens in web/ honoring shared_contracts.",
                "owned_scope": "web/components/QuotaGauge.tsx, web/components/QuotaGauge.css",
                "do_not_touch": "server/",
                "deliverable_contract": "Accessible responsive QuotaGauge supporting loading, empty, error, and over-limit states.",
            },
        ],
        "execution_mode": "auto",
        "apply_to_workspace": True,
        "skip_grounding": "auto",
        "git_safety": True,
        "model": "inherit",
    },
)
```

### Resume a Quota-Paused Run (Workflow and Standalone CLI)

```python
run_workflow(
    ScriptPath="<plugin-root>/skills/foxswarm/scripts/foxswarm_workflow.py",
    Description="FoxSwarm: Resume quota-paused run",
    Args={
        "task": "<original task>",
        "resume_run_id": "<paused_run_id>",
        "quota_auto_resume": True,
        "quota_max_wait_minutes": 330,
        "quota_max_wait_cycles": 3,
        "apply_to_workspace": True,
        "git_safety": True,
        "model": "inherit",
    },
)
```

```bash
# List paused runs, inspect SHA-256 track integrity, export resume Args, or wait at 0 tokens
python skills/foxswarm/scripts/foxswarm_resume.py --list-paused
python skills/foxswarm/scripts/foxswarm_resume.py --status --run-id <paused_run_id>
python skills/foxswarm/scripts/foxswarm_resume.py --export-args --run-id <paused_run_id>
python skills/foxswarm/scripts/foxswarm_resume.py --wait --run-id <paused_run_id> --poll-seconds 5
```
