# Troubleshooting & FAQ

This guide covers the most common setup, runtime, and UI issues when installing or developing FoxSwarm for Google Antigravity.

---

## 1. FoxSwarm Does Not Appear in Antigravity

1. Confirm the repository is cloned directly inside Antigravity's plugins directory so `plugin.json` is at the root of the plugin folder:

```bash
~/.gemini/config/plugins/foxswarm/plugin.json
```

2. Install the MCP server dependencies from inside the plugin folder:

```bash
cd ~/.gemini/config/plugins/foxswarm
npm install
```

3. Open **Plugins Manager** in Antigravity, reload plugins (or restart Antigravity), and verify **FoxSwarm** is enabled.

---

## 2. Node.js or Python Version Errors

FoxSwarm requires:

- **Node.js `>= 22.5`** (required for the Sidecar Aux Pane, built-in `node:sqlite`, and MCP App server)
- **Python `>= 3.10`** (powers `skills/foxswarm/scripts/foxswarm_workflow.py` and the 0-token preflight probes)
- **Bun** (optional; required only when rebuilding `ui/foxswarm.html` via `node ui/build_ui.mjs`)

Check your active versions:

```bash
node -v
python --version
bun --version   # optional, needed only to rebuild ui/foxswarm.html
```

If you run the full local test suite, install the two optional Python test packages used by visual and YAML checks:

```bash
python -m pip install pyyaml pillow
```

---

## 3. Side Panel or Full-Screen Monitor Looks Blank or Stale

- **Reload the Aux Pane**: close and reopen the **FoxSwarm** side panel after updating files or pulling a new release.
- **Test the standalone local preview** to isolate UI rendering from Antigravity host transport:

```bash
node sidecars/foxswarm/main.mjs --standalone --port 4389
```

Then open `http://127.0.0.1:4389` in your browser. If port `4389` is already in use, pick any free port with `--port <number>`.

- **Rebuild the single-file offline bundle** (requires Bun on `PATH`) whenever you modify `ui/shell.html`, `ui/styles.css`, `ui/app.js`, `ui/graph.js`, or `ui/bridge_entry.mjs`:

```bash
node ui/build_ui.mjs
```

---

## 4. Resetting Local Run History or Learned Domain Memory

FoxSwarm stores all run snapshots, event logs, and domain lessons locally under `~/.gemini/foxswarm/`:

```text
~/.gemini/foxswarm/
├── runs/              # Per-run snapshots, live_events.jsonl, and latest_run.json
└── memory/            # Persisted domain lessons (lessons_learned.md)
```

To start with a completely clean monitor state without affecting your repository code, remove the `runs/` folder under `~/.gemini/foxswarm/` and reopen the FoxSwarm side panel.

---

## 5. Optional Skills or MCP Servers Are Not Auto-Detected

FoxSwarm works out of the box with zero external dependencies. Optional accelerators (such as `playwright`, `context7`, `mobbin`, `60fps`, `remotion`, `blender`, or `sonarqube`) are discovered dynamically in Stage 0 from:

1. Project-local skills (`<workspace>/.agent/skills` or `<workspace>/.gemini/skills`)
2. Enabled Antigravity plugins (`~/.gemini/config/plugins/<plugin>/skills`)
3. Global skills (`~/.gemini/config/skills`) and configured MCP servers (`~/.gemini/config/mcp_config.json`)

If an installed skill or MCP server is not picked up, check that its parent plugin is enabled (not marked `disabled: true` in `plugin.json`) and that its `SKILL.md` file has valid YAML frontmatter.

---

## 6. Verifying Your Local Installation

Run both automated suites from the repository root:

```bash
node --test tests/backend_core.test.mjs
python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"
```

## Harness2-Inspired Feature Flags & Instant Rollback (v1.3.0)

Every `v1.3.0` reliability guard can be toggled or rolled back with one environment variable (no file edits or schema migrations required):

| Environment Variable | Default | Effect / Rollback |
| --- | --- | --- |
| `FOXSWARM_HARNESS_GUARDS` | `1` | Set to `0` to bypass durable-lesson verdict-leakage and experience validation guards. |
| `FOXSWARM_STRICT_EXPERIENCE` | `0` | Set to `1` to require structured `cue`, `lesson`, and `evidence` fields on durable lessons. |
| `FOXSWARM_BLIND_IDS` | `0` | Set to `1` to enable deterministic anonymized `A..Z` candidate labels in evaluation calls. |
| `LESSON_ATTRIBUTION_MODE` | `shadow` | `off` ignores `lessons_events.jsonl` and `lessons_store.json` completely; `enforce` enables Beta-LCB ranked compact bullet injection. |
| `FOXSWARM_GROUP_SYNTH_THRESHOLD` | `6` (`10` disjoint) | Override with `10` (or `18`) to restore pre-`v1.3.0` Stage 2 Group Synthesis thresholds. |

To rebuild `lessons_store.json` deterministically from the append-only event log (including time-travel inspection):

```bash
python -B skills/foxswarm/scripts/foxswarm_lesson_attribution.py --memory-dir ~/.gemini/foxswarm/memory --as-of 42
```

If a test fails or you hit an unexpected issue, open a report using the [Bug Report template](../.github/ISSUE_TEMPLATE/bug_report.yml) or ask a question in [GitHub Discussions](https://github.com/YanisYK/foxswarm/discussions).
