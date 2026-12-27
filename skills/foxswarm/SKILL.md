---
name: foxswarm
description: >
  Adaptive multi-agent swarm and independent Jury orchestrator for Antigravity.
  Reframes raw prompts into expert briefs, scales from 1 focused specialist + 2
  judges up to 50+ parallel builders + Jury, verifies real outputs with local
  probes, and streams live progress to FoxSwarm. Activate on /foxswarm; once active
  in a conversation, keep active for every follow-up code, UI, design, visual, or
  media edit (never auto-launch on a brand-new conversation).
license: MIT
metadata:
  version: "1.4.0"
  author: FoxSwarm
---

# FoxSwarm (Adaptive Multi-Agent Swarm + Jury)

Turns any raw prompt into **studio-grade output** with live visual tracking in the **FoxSwarm** plugin panel.

> **Mandatory Tool-Call-First Launch (t=0s):** On every FoxSwarm launch, you MUST invoke `run_workflow` **and** emit an uncollapsed Swarm-style launch plan in the main chat **in the exact same assistant turn** (`t=0s`) with Objective, bulleted parallel roles (or 1 focused specialist) + ownership + Jury check, and `[Open FoxSwarm](sidecar://foxswarm/foxswarm/)`. NEVER emit a text-only launch plan or `[Open FoxSwarm]` pill without calling `run_workflow` (prose alone spawns zero agents), and NEVER call `run_workflow` silently or defer/wait for the workflow result.

## Session Continuity & Systematic Jury Rule

- **Brand-New Conversations (Opt-In Only):** NEVER auto-launch FoxSwarm unprompted on a brand-new conversation where `/foxswarm` was not invoked.
- **Systematic Jury Rule (Adaptive Team Sizing):** Once `/foxswarm` is active in a conversation, EVERY follow-up build, UI, feature, bug-fix, design, visual, or media edit in that same conversation (even without repeating `/foxswarm`) MUST launch `run_workflow`: use **Focused Mode** (`execution_mode="focused"`: 1 Specialist + 2 Independent Judges) for tiny single-component tweaks, or **Full Swarm** (`execution_mode="auto"`: 2 to 50+ parallel builders + Lead Integrator + Jury) for medium/large tasks. Skip `run_workflow` only for pure verbal Q&A, explanations, or Git/PR ops (solo Orchestrator).
- **Zero Heavy Pre-Launch Work (Instant Turn-1 Dispatch):** NEVER spend 30s to 2 min in the parent Orchestrator extracting `.mp4` frames via FFmpeg, calling `60fps`/`Mobbin`/`Context7` MCPs, or reading many files before calling `run_workflow`. Call `run_workflow` immediately on Turn 1, passing uploaded video/image paths directly in `task` so FoxSwarm sub-agents perform reconnaissance in clean isolated contexts right away.
- **Zero Post-Jury Re-Audit & Quota Handoff:** When `run_workflow` returns Jury-approved (`0` blocking issues, verified proofs), reply directly with the final summary without re-reading screenshots or re-running tests already passed by the Specialist, Lead Integrator, and Jury; if `status: "paused_quota"`, invoke Antigravity's native `schedule` tool with the returned `schedule_tool_call` (`DurationSeconds`, `Prompt`) to auto-resume via `resume_run_id`; otherwise report the exact status and remaining blockers. When the result carries `token_usage_line`, quote it as the last line of your reply.
- **Zero Manual Jury Bypass After Unapproved/Failed Runs:** If a run finishes unapproved, stalled, or failed, NEVER hand-fix files, re-render, or export final deliverables directly in the main chat to bypass the Jury; either report the exact blockers or re-run `run_workflow` (e.g., Focused Mode `execution_mode="focused"`) so the independent Jury audits the real final deliverables.
- **Mandatory t=0s Reformulated Goal:** On every `run_workflow` call (initial or follow-up), ALWAYS pass a crisp 4-8 word `goal_title` and `<= 14` word `goal_subtitle` in `Args` at `t=0s` (never echo raw conversational chat text).

## Core Architecture

1. **Guaranteed Reframe + Sharpen, Focused Mode, Direct Disjoint Builders & RAM-Only Scaling:**
   - **Guaranteed Sharpening (Even on Fast-Start):** Raw/vague prompts automatically run Stage 1 Reframe + Sharpen even when `tracks` are passed; thoroughly sharpened briefs (`>= 1` track with explicit `owned_scope`, `deliverable_contract`, `must_haves`, and `verification_checks`) bypass Stage 1, write `brief.md`, skip grounding (`skip_grounding: "auto"`), and launch at `t=0.1s`.
   - **Deeper, Not Bigger (Your Job on Fast-Start):** Passing sharpened `tracks` skips the Director, so settle its four questions yourself inside `Args`, from what you already know and with zero extra research: (1) what a top professional would do here unasked (`strategy`), (2) the rawest source to start from instead of a digest of it (`sharpened_task`), (3) the exact methods and tools (`strategy`), (4) what proves the result is right besides you or the user, such as a test, render, or measurement (`verification_checks`). Never widen the requested scope.
   - **Focused Mode (1 Specialist + 2 Independent Judges):** Setting `execution_mode="focused"` (or `execution_mode="auto"` with exactly 1 preplanned track) runs 1 Specialist directly on disk, saves `tracks/track_1.md` + `champion_r1.md`, skips Group Synthesis and redundant Lead Integrator merge, then runs local preflight probes, `final_render_ready`, `>= 2` Independent Judges, and the Surgical Improver loop.
   - **Direct Disjoint Builders & Uncapped RAM Scaling:** Keep `execution_mode="auto"` on multi-file projects (never force `"compete"`). Default `max_wall_minutes: None` scales 2 to 50+ (200+) workers (`0.0s` stagger `<= 8`, RAM batching only `< 2.0 GB`, 8-10 group synthesis `> 10` disjoint / `> 6` otherwise). Pin exact DOM IDs, CSS state classes, and JSON keys in `shared_contracts` with optional `why` rationales (`{"contract": "...", "why": "..."}` or `"Contract | why: rationale"`) so workers never refactor away intentional boundaries; disjoint builders edit ONLY owned files with 1 fast syntax check (zero `do_not_touch` reads, zero scratch clones) while Lead Integrator runs full build/tests/silent QA ONCE.

2. **Optimal Hybrid Contractor Memos, Optional `brief.md` & Lossless Disk Tracks:**
   - Every sub-agent receives a plain-text Contractor Memo with Must-Haves, Verification Checks, Look-Dev, and Scoped Contracts inlined on Turn 1 (`runs/<run_id>/brief.md` stays optional deep reference; lossless handoffs live in `runs/<run_id>/tracks/track_X.md`, `group_p<pass>_g<idx>.md`, `champion_r<n>.md`).
   - Mid-run user messages (`Live User Follow-Up Steering`) and scoped visual Jury notes (`jury_notes.jsonl`) are injected automatically into synthesis, Jury, and improvement rounds.

3. **Anti-Hang Watchdog, Local Preflight Probes, Independent Jury & Automatic Rollback:**
   - Active stall watchdog monitors real transcript progress and sibling task logs (`../tasks/*.log`) and enforces per-agent/per-command timeouts; if a worker freezes silently, it cancels cleanly, retries once, or lets Lead Integrator take over the missing module without blocking peers.
   - Local silent preflight probes run with bounded process-tree timeouts to verify syntax/typecheck (Python/JSON/JS/TS/TOML/YAML), contract drift, diff digests, secrets, personal-path and dash hygiene, visual artifacts, optional headless Playwright web health, and optional FFmpeg `-14 LUFS` loudness with no model calls.
   - Judges return 3 real sub-scores (`Engineering`, `Design`, `Polish`) with fair severity calibration (`-1 pt` minor polish, max `-3`; hard caps reserved for real blockers). **Launch proof:** a changed app, site, game or extension must be seen starting after the last edit (`runs/<run_id>/launch_proof.json`) or the score is capped at 80: never pass `require_launch_proof: False` or `require_visual_proof: False` on such work, and quote `launch_proof_line` in your reply so the user knows what was really opened and what was not.
   - Git tree checkpoints (and local file backups outside Git repos) guarantee automatic rollback on regressions and clean cancellation (`status: "cancelled"`).

4. **Quota-Wait Auto-Resume, Exact Checkpointing & Zero-Config Auto-Discovery:**
   - On quota/rate limits (`RESOURCE_EXHAUSTED`, HTTP `429`), `quota_auto_resume=True` pauses cleanly without workspace rollback, writes atomic `arena_state.json` + `resume_checkpoint.json` (with SHA-256 track digests), and waits in local cancellable `5s` slices (up to `quota_max_wait_minutes=330`, `quota_max_wait_cycles=3`). Resuming via `resume_run_id` skips verified `tracks/track_X.md` outputs; when waiting is disabled or capped, `status: "paused_quota"` returns `schedule_tool_call` for native `schedule` handoff, and `scripts/foxswarm_resume.py` offers `--list-paused`, `--status`, `--export-args`, and `--wait`.
   - Dynamically discovers installed skills (global, plugins, project-local) and MCP servers with zero hardcoded paths or mandatory external dependencies. **A Toolkit per Agent (No Ceiling):** The engine compares EVERY installed skill and MCP server with each track and tells each sub-agent which ones to read in full and apply before building (full list in `runs/<run_id>/toolkit.md`). Name the best ones yourself in each track's `skills` and `tools` (several per track, different tracks get different ones): your picks are always kept and the engine completes them. Never tell sub-agents to skip skills.

## Standard Launch (`run_workflow`)

In the **exact same assistant turn** (`t=0s`, tool-call-first; never wait or defer for the workflow result, and NEVER end the turn with prose-only plan text and zero `run_workflow` tool call):
1. **Call `run_workflow(...)` FIRST** (mandatory tool call at `t=0s`), resolving `ScriptPath` (`<path-to-this-skill>` = the exact folder containing the `SKILL.md` you just read), ALWAYS supplying crisp `goal_title` (4-8 words) and `goal_subtitle` (`<= 14` words):

```python
run_workflow(
    ScriptPath="<path-to-this-skill>/scripts/foxswarm_workflow.py",
    Description="FoxSwarm: <short summary>",
    Args={
        "task": "<complete request>",
        "goal_title": "<4 to 8 word reformulated goal>",
        "goal_subtitle": "<1 crisp line <= 14 words>",
        "studios": "auto",               # video_motion, 3d_webgl, games, apps_web_ui, ai_visuals_brand, code_strategy, documents_research
        "execution_mode": "auto",        # "focused" (1 Specialist + 2 Judges) for tiny tweaks; "auto" on multi-file (never force "compete")
        "apply_to_workspace": True,      # True on any real file/code workspace
        "requires_concrete_proof": True, # enforces verified proof
        "require_visual_proof": True,    # auto-enabled on visual studios + workspace
        "visual_ab": "auto",             # greenfield-only silent A/B pixel comparison (blind A..Z IDs on by default)
        "strict_world_benchmark": True,  # hard caps on real blockers only
        "git_safety": True,              # non-destructive Git + non-Git rollback
        "save_memory": True,             # approved-only ~/.gemini/foxswarm/memory lessons (auto attribution)
        "use_trajectory": True,          # recent conversation context + live follow-ups
        "model": "inherit",              # flagship model across all stages
        # Focused Fast-Start (1 Specialist + 2 Judges): "execution_mode": "focused", "judges_count": 2, "skip_grounding": "auto",
        # "tracks": [{"name": "Focused Polish", "strategy": "...", "owned_scope": "ui/styles.css", "deliverable_contract": "...", "skills": ["impeccable", "webapp-testing"], "tools": ["chrome-devtools"]}], "must_haves": ["..."], "verification_checks": ["node --test ..."],
        # Multi-Track Fast-Start (>= 2 disjoint tracks): "tracks": [{"name": "API", "strategy": "...", "owned_scope": "api/", "do_not_touch": "ui/", "deliverable_contract": "...", "skills": ["..."], "tools": ["..."]}, ...], "shared_contracts": [{"contract": "...", "why": "..."}], "look_dev": "...",
        # Quota Auto-Resume & Checkpoint Resume: "quota_auto_resume": True, "quota_max_wait_minutes": 330, "quota_max_wait_cycles": 3, "resume_run_id": "<paused_run_id>",
    },
)
```

2. **Emit the uncollapsed Swarm-style launch plan** in the main chat in that exact same turn (or immediately if the tool returns first). **Hard rule:** NEVER end the turn with only this plan text and zero `run_workflow` tool call (prose alone spawns zero agents):

```markdown
**Objective:** <1 concise sentence stating the reformulated goal>
- **<Role 1>:** <owned scope and deliverable>
- **<Role 2 (omit in Focused mode)>:** <owned scope and deliverable>
- **Lead Integrator & Jury (or 2 Independent Judges in Focused mode):** <build, tests, visual QA, and audit>

[Open FoxSwarm](sidecar://foxswarm/foxswarm/)
```
