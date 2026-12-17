---
name: foxswarm
description: >
  Adaptive multi-agent swarm and independent Jury orchestrator for Antigravity.
  Reframes raw prompts into expert briefs, scales parallel specialists dynamically
  (2 to 50+ agents), verifies real outputs with 0-token probes and self-correction,
  and streams progress to the FoxSwarm UI. Activate on /foxswarm; once active in a
  conversation, keep active for follow-up build, UI, feature, or bug-fix requests
  in that same conversation (never auto-launch on a brand-new conversation).
license: MIT
metadata:
  version: "1.0.0"
  author: FoxSwarm
---

# FoxSwarm (Adaptive Multi-Agent Swarm + Jury)

Turns any raw prompt into **studio-grade output** with live visual tracking in the **FoxSwarm** plugin panel.

> **Mandatory Immediate Launch Plan (t=0s):** On every `run_workflow` call, you MUST emit an uncollapsed Swarm-style visible message in the main chat **in the exact same assistant turn** (`t=0s`) with Objective, bulleted parallel roles + ownership + Jury check, and `[Open FoxSwarm](sidecar://foxswarm/foxswarm/)`. Never call `run_workflow` silently or defer/wait for the workflow result.

## Session Continuity & Reformulated Goal

- **Brand-New Conversations (Opt-In Only):** NEVER auto-launch FoxSwarm unprompted on a brand-new conversation where `/foxswarm` was not invoked.
- **Same-Conversation Follow-Up Continuity:** Once `/foxswarm` is active in a conversation, keep FoxSwarm active automatically for follow-up build, UI, feature, or bug-fix requests in that same conversation even without repeating `/foxswarm`. Skip `run_workflow` only for pure verbal Q&A with zero code, UI, visual, or media changes.
- **Zero Heavy Pre-Launch Work (Instant Turn-1 Dispatch):** NEVER spend 30s to 2 min in the parent Orchestrator extracting `.mp4` frames via FFmpeg, calling `60fps`/`Mobbin`/`Context7` MCPs, or reading many files before calling `run_workflow`. Call `run_workflow` immediately on Turn 1 (within seconds), passing any uploaded video/image paths directly in `task` so FoxSwarm's parallel Director, Grounding, and Builder sub-agents perform reconnaissance and extraction in clean isolated contexts right away.
- **Zero Post-Jury Re-Audit:** When `run_workflow` returns Jury-approved (`0` blocking issues, verified proofs), reply directly with the final summary without re-reading screenshots or re-running tests already passed by the Lead Integrator and Jury.
- **Mandatory t=0s Reformulated Goal:** On every `run_workflow` call (initial or follow-up), ALWAYS pass a crisp 4-8 word `goal_title` and `<= 14` word `goal_subtitle` in `Args` at `t=0s` (never echo raw conversational chat text).

## Core Architecture

1. **Guaranteed Reframe + Sharpen, Direct Disjoint Builders & RAM-Only Scaling:**
   - **Guaranteed Sharpening (Even on Fast-Start):** Raw/vague prompts automatically run Stage 1 Reframe + Sharpen even when `tracks` are passed; thoroughly sharpened briefs (`>= 2` disjoint `tracks`) bypass Stage 1, write `brief.md`, skip grounding (`skip_grounding: "auto"`), and launch at `t=0.1s`.
   - **Uncapped RAM-Only Scaling:** Default `max_wall_minutes: None` and explicit `max_rounds`/`judges_count` have zero ceilings. Launches 2 to 50+ (200+) workers with `0.0s` stagger for waves `<= 8`, batching only when free RAM < `2.0 GB` on large waves, with 8-10 group synthesis (`> 18` disjoint, `> 10` otherwise).
   - **Direct Disjoint Builders & Anti-Spin:** Keep `execution_mode="auto"` on multi-file projects (never force `"compete"`). Pin exact DOM IDs, CSS state classes, and JSON keys in `shared_contracts` so isolated builders never drift. With disjoint `owned_scope` (Git or non-Git + atomic pre-run backup), builders edit ONLY their own files directly on disk with 1 fast syntax check (zero `do_not_touch` reads, zero scratch clones); Lead Integrator verifies glue and runs full build/tests/silent QA ONCE.

2. **Optimal Hybrid Contractor Memos, Optional `brief.md` & Lossless Disk Tracks:**
   - Every sub-agent receives a plain-text Contractor Memo with Must-Haves, Verification Checks, Look-Dev, and Scoped Contracts inlined on Turn 1 (`runs/<run_id>/brief.md` stays optional deep reference; lossless handoffs live in `runs/<run_id>/tracks/track_X.md`, `group_p<pass>_g<idx>.md`, `champion_r<n>.md`).
   - Mid-run user messages in the chat are polled automatically before synthesis and improvement rounds (`Live User Follow-Up Steering`).

3. **Anti-Hang Watchdog, 0-Token Probes, Independent Jury & Automatic Rollback:**
   - Active stall watchdog monitors real transcript progress and enforces per-agent/per-command timeouts; if a worker freezes silently, it cancels cleanly, retries once, or lets Lead Integrator take over the missing module without blocking peers.
   - Local silent preflight probes run with bounded process-tree timeouts to verify syntax, diff digests, secrets, dash hygiene, visual artifacts, headless web health (Playwright if installed), and media loudness (`-14 LUFS` via FFmpeg if installed) at 0 token cost.
   - Judges return 3 real sub-scores (`Engineering`, `Design`, `Polish`) with fair severity calibration (`-1 pt` minor polish, max `-3`; hard caps reserved for real blockers).
   - Git tree checkpoints (and local file backups outside Git repos) guarantee automatic rollback on regressions and clean cancellation (`status: "cancelled"`).

4. **Universal Zero-Config Ecosystem Auto-Discovery:**
   - Dynamically discovers installed skills (global, plugins, project-local) and MCP servers with zero hardcoded paths or mandatory external dependencies.

## Standard Launch (`run_workflow`)

In the **exact same assistant turn** (`t=0s`, never wait or defer for the workflow result):
1. Emit an uncollapsed Swarm-style launch plan in the main chat:

```markdown
**Objective:** <1 concise sentence stating the reformulated goal>
- **<Role 1>:** <owned scope and deliverable>
- **<Role 2>:** <owned scope and deliverable>
- **Lead Integrator & Jury:** <unified build, tests, visual QA, and audit>

[Open FoxSwarm](sidecar://foxswarm/foxswarm/)
```

2. Call `run_workflow` in that same turn, resolving `ScriptPath` to the sibling `scripts/foxswarm_workflow.py` inside this skill's own directory (same folder as this `SKILL.md`), ALWAYS supplying crisp `goal_title` (4-8 words) and `goal_subtitle` (`<= 14` words):

```python
run_workflow(
    ScriptPath="<path-to-this-skill>/scripts/foxswarm_workflow.py",
    Description="FoxSwarm: <short summary>",
    Args={
        "task": "<complete request>",
        "goal_title": "<4 to 8 word reformulated goal>",
        "goal_subtitle": "<1 crisp line <= 14 words>",
        "studios": "auto",               # video_motion, 3d_webgl, games, apps_web_ui, ai_visuals_brand, code_strategy
        "execution_mode": "auto",        # ALWAYS keep "auto" on multi-file projects (never force "compete")
        "apply_to_workspace": True,      # True on any real file/code workspace
        "requires_concrete_proof": True, # enforces verified proof
        "require_visual_proof": True,    # auto-enabled on visual studios + workspace
        "visual_ab": "auto",             # greenfield-only silent A/B pixel comparison
        "strict_world_benchmark": True,  # hard caps on real blockers only
        "git_safety": True,              # non-destructive Git + non-Git rollback
        "save_memory": True,             # portable ~/.gemini/foxswarm/memory lessons
        "use_trajectory": True,          # recent conversation context + live follow-ups
        "model": "inherit",              # flagship model across all stages
        # Fast-Start (optional): pass sharpened_task, must_haves, verification_checks, and >= 2 disjoint tracks
        # "tracks": [{"name": "API", "strategy": "...", "owned_scope": "api/", "do_not_touch": "ui/", "deliverable_contract": "..."}, ...],
        # "shared_contracts": ["..."], "must_haves": ["..."], "verification_checks": ["..."], "look_dev": "...", "skip_grounding": "auto",
    },
)
```
