# FoxSwarm v1.4.0 Benchmarks & Verification Report

Reproducible test, bundle, latency, preflight, and checkpoint measurements for FoxSwarm `v1.4.0`. Every number below comes from direct local execution against the repository, with zero fabricated scores and zero recycled legacy claims.

> **Measurement Scope & Provenance**: This document separates two verified datasets so you can inspect exactly what ran on `v1.4.0` versus earlier isolated micro-benchmarks:
> - **Section 1 (Live `v1.4.0` Suite, 2026-12-27, commit `6d3390b`)**: Executed live on the current `main` tree after PR `#47` for Node.js tests (`141/141`), full Python `unittest` discovery (`125/125`), local evaluation fixtures (`E1`-`E7`, `7/7`), offline bundle byte size, Python module footprint, mascot inventory, and `SKILL.md` line count.
> - **Section 2 (Isolated Latency, Preflight, Web-Probe & Quota-Resume Micro-Benchmarks, 2026-12-22, commit `02b271f`)**: Executed in isolated temporary sandboxes against a read-only checkout on the same host (`Windows 11 AMD64`, `12` logical cores, `Node.js v24.16.0`, `Python 3.12.10`) using dummy fixtures and no external network calls.

---

## 1. Live `v1.4.0` Codebase & Verification Suite (`6d3390b`)

### 1.1 Environment & Footprint Snapshot

| Dimension | Observed Value (`6d3390b`) | Release Guard / Budget |
| :--- | :--- | :--- |
| Host OS & CPU | Windows 11 (`AMD64`), `12` logical CPU cores | Cross-platform CI (`ubuntu-latest` + `windows-latest`) |
| Runtimes | Node.js `v24.16.0`, Python `3.12.10` (`-B`) | Node `>= 22.5.0`, Python `3.12+` |
| Release Version | `1.4.0` (`plugin.json`, `package.json`, `skills/foxswarm/SKILL.md`, `CHANGELOG.md`) | Strict manifest parity enforced in CI |
| `skills/foxswarm/SKILL.md` Length | `94` lines (`100%` English, `0` BOM, `0` long dashes) | Strictly `< 95` lines |
| Node Runtime Dependencies | `2` (`@modelcontextprotocol/ext-apps`, `@modelcontextprotocol/sdk`) | Zero frontend framework runtime |
| Python Core Footprint (`foxswarm_*.py`) | `14` modules, `25,957` lines total | Pure Python stdlib at runtime (`0` runtime third-party deps) |
| Python Test Suites (`test_*.py`) | `7` test modules (`125` `unittest` cases) | Discovered automatically via `unittest discover` |
| Offline MCP App Bundle (`ui/foxswarm.html`) | **`1,156,568` bytes** (`1.10 MiB`) | Strictly `< 4 MiB` (`4,194,304` bytes), `23` WebP sprites, `0` WebM base64 |
| Pixel Mascot Assets (`assets/mascots/`) | `34` files (`11` `.webm`, `12` awake `.webp`, `11` `_sleep.webp`) | Exact `34`-file inventory verified by CI |

### 1.2 Live Test & Evaluation Suite Execution

All three commands ran directly against the `v1.4.0` release tree (based on commit `6d3390b`) on 2026-12-27 (`PYTHONUTF8=1` on Windows). Reported durations below come directly from the test runners under concurrent host activity; single-process runs on an idle machine complete faster.

| Suite | Exact Command | Observed Result | Runner Duration |
| :--- | :--- | :--- | :--- |
| **Node.js Backend, UI Invariants & Jury Cap Display** | `node --test tests/backend_core.test.mjs tests/jury_cap_display.test.mjs` | **`141 / 141` PASS** (`38` suites, `0` fail, `0` skipped, exit `0`) | `39,233.62 ms` |
| **Python Core, Guards, Attribution, Path-Scope & Toolkit** | `python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"` | **`125 / 125` PASS** (`7` test files, `OK`, exit `0`) | `210.907 s` |
| **Local Evaluation Fixtures (`E1`-`E7`)** | `python -B skills/foxswarm/scripts/foxswarm_eval_fixtures.py` | **`7 / 7` PASS** (exit `0`, no model calls, no host writes) | `97.43 ms` in-proc `p50` (`1,094.62 ms` CLI wall) |

The `141` Node tests split cleanly across [tests/backend_core.test.mjs](../tests/backend_core.test.mjs) (`134` tests across `37` suites) and [tests/jury_cap_display.test.mjs](../tests/jury_cap_display.test.mjs) (`7` tests in `1` suite). The `125` Python `unittest` cases span `test_eval_fixtures.py`, `test_foxswarm.py`, `test_harness_guards.py`, `test_lesson_attribution.py`, `test_personal_path_scope.py`, `test_probes_portability.py`, and `test_toolkit.py`.

### 1.3 Live Evaluation Gates Output (`E1`-`E7`)

Exact output observed from `python -B skills/foxswarm/scripts/foxswarm_eval_fixtures.py` on commit `6d3390b`:

| Gate | Status | Baseline (Before) | Result (After) |
| :--- | :--- | :--- | :--- |
| `E1 Memory Hygiene` | `PASS` | `0%` unapproved/markers | `0%` leaked, `3/3` valid kept |
| `E2 Attribution Lifecycle` | `PASS` | FIFO `12/12` no quarantine | `confounded=candidate`, `2` harm=`quarantined`, `auto` cold=`shadow`/warm=`enforce`, replay exact |
| `E3 Blind Selector Stability` | `PASS` | Unblinded labels | `0%` flip rate, deterministic `A/B` |
| `E4 Ledger & Cache Identity` | `PASS` | Silent overwrites | Duplicates flagged, `SHA-256[:16]` sensitive |
| `E5 Judge Calibration` | `PASS` | `None->0` coercion | `ungraded=None`, clamp `0..100` |
| `E6 Resume Checkpoint` | `PASS` | Missing `best_git_tree` | `best_git_tree/files` persisted |
| `E7 Auto-Wiring Defaults` | `PASS` | Manual `BLIND_IDS=0` & static shadow | Auto attribution wired, `BLIND_IDS=1` default, `STRICT_EXPERIENCE=0` optional |

### 1.4 Coverage Growth (`v1.3.0` to `v1.4.0`)

| Metric | `v1.3.0` (`02b271f`) | `v1.4.0` (`6d3390b`) | Delta |
| :--- | :--- | :--- | :--- |
| Node.js automated tests | `123` committed (`133` working tree) | **`141`** (`38` suites) | `+18` vs committed (`+8` vs `v1.3.0` draft) |
| Python `unittest` cases | `96` committed (`98` working tree) | **`125`** (`7` files) | `+29` vs committed (`+27` vs `v1.3.0` draft) |
| Local evaluation gates (`E1`-`E7`) | `7 / 7` PASS | **`7 / 7` PASS** | Stable |
| Python core modules (`foxswarm_*.py`) | `13` (`24,588` lines) | **`14`** (`25,957` lines) | `+1` (`foxswarm_toolkit.py`), `+1,369` lines |
| Offline bundle (`ui/foxswarm.html`) | `964,982 B` (`0.92 MiB`) at `02b271f` | **`1,156,568 B`** (`1.10 MiB`) | `+191,586 B` (strictly `< 4 MiB` cap) |

---

## 2. Isolated Runtime, Security-Probe & Quota-Resume Micro-Benchmarks (`02b271f` Baseline)

The four micro-benchmarks below were measured on 2026-12-22 against commit `02b271f` in isolated temporary sandboxes (empty temp run/brain/prefs directories, dummy synthetic fixtures, read-only repository verified unchanged via `git status --porcelain`). They characterize Sidecar HTTP/RAM transport, deterministic preflight caps, headless web probing, and SHA-256 quota checkpoints; they were not re-timed on `6d3390b`.

### 2.1 Standalone Sidecar Latency, ETag Hit & `sinceEtag` Delta

Measured against `node sidecars/foxswarm/main.mjs --standalone --port <ephemeral>` with isolated `FOXSWARM_RUNS_DIR`, `FOXSWARM_BRAIN_DIR`, and `FOXSWARM_PREFS_FILE`. Cold Sidecar process boot to `GET /api/health` HTTP `200`: **`560.85 ms`**.

| Operation | Samples | Payload | `min` | `p50` | `p95` | `max` | Observed Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET /` RAM HTML Shell (Keep-Alive) | `20` | `20,411 B` | `0.302 ms` | **`0.343 ms`** | **`0.452 ms`** | `0.530 ms` | Preloaded RAM `Map`, zero disk I/O |
| `GET /` RAM HTML Shell (Cold TCP) | `20` | `20,411 B` | `0.852 ms` | **`6.831 ms`** | **`23.973 ms`** | `26.357 ms` | Under `30 ms` budget on fresh TCP socket |
| 5-Asset RAM Core Bundle (Keep-Alive) | `20` | `660,866 B` | `1.159 ms` | **`1.426 ms`** | **`1.813 ms`** | `1.972 ms` | `/`, `/styles.css`, `/graph.js`, `/app.js`, `/logo.svg` |
| `GET /api/run?...&etag=` Hit (Keep-Alive) | `20` | **`18 B`** | `0.499 ms` | **`0.644 ms`** | **`0.802 ms`** | `1.281 ms` | Returns `{"unchanged":true}` in `< 1 ms` |
| `GET /api/run?...&etag=` Hit (Cold TCP) | `20` | `18 B` | `0.965 ms` | `1.533 ms` | `23.257 ms` | `24.375 ms` | Fresh TCP socket per poll |
| `GET /api/run?...&sinceEtag=` Delta | `1` | `3,248 B` vs `6,196 B` | - | **`22.309 ms`** | - | - | **`47.58%` byte reduction** after `1` live event |
| Headless Chromium Cold Open (`--headless=new`) | `10` | Full Sidecar UI | `113.50 ms` | **`136.02 ms`** | `332.79 ms` | `457.27 ms` | `DOMContentLoaded` `p50 = 35.13 ms` |

### 2.2 Local Preflight Probes, Score Caps & `GIT_INDEX_FILE` Rollback

Measured inside an isolated temporary Git repository with `4` disjoint files (`api/auth.ts`, `api/webhooks.ts`, `src/client.ts`, `config/billing.toml`). Round 1 injected `3` synthetic defects: a non-live dummy string matching `SECRET_LEAK_PATTERNS` (`google_api_key`), a cross-module export mismatch (`verifyWebhookSignature` imported by `src/client.ts` while `api/webhooks.ts` exported `verifyBillingWebhook`), and a malformed TOML string in `config/billing.toml`.

| Phase / Micro-Benchmark | Observed Time | Verification Outcome |
| :--- | :--- | :--- |
| `check_cross_module_contracts()` alone (pure stdlib) | **`40.919 ms`** | Caught missing TS export `verifyWebhookSignature` (`< 1 s`) |
| `probe_config_syntax_files()` alone (`tomllib`) | **`41.117 ms`** | Caught malformed TOML at line `2`, column `16` without exposing host paths |
| Full `run_local_preflight_probes()` (Round 1 defective) | **`595.718 ms`** | Flagged `1` secret hit, `1` contract drift, `1` TOML error (no model calls) |
| `enforce_dual_caps()` on raw judge score `92/100` | **`0.044 ms`** | **Hard-capped `92 -> 75`** (`anti_pattern_cap_75`, `static_syntax_cap_75`, `contract_drift_cap_75`, `3` blockers) |
| `snapshot_git_tree()` (`GIT_INDEX_FILE`) | **`272.534 ms`** | Captured isolated tree snapshot without modifying `.git/index` or `HEAD` |
| `restore_git_tree()` (`GIT_INDEX_FILE`) | **`358.656 ms`** | `restore_ok=true`, `HEAD` unchanged, user `.git/index` SHA-256 unchanged, stray untracked file removed |
| Round 2 patched fixture preflight (cold -> warm cache) | **`36.461 ms`** -> **`17.138 ms`** | `5` cache hits, `0` secrets, `0` drift, `0` TOML errors, `0` caps (`92 -> 92` uncapped) |

### 2.3 Headless Web Deliverable Probe (`420x900` & `1280x800`)

Measured with `foxswarm_core.probe_web_deliverable_headless()` over local loopback (`127.0.0.1`) in headless Chromium against `3` isolated HTML checkout fixtures, passing probe results into `enforce_dual_caps()` with a raw judge score of `92/100`.

| Fixture Scenario | Elapsed Time | Findings at `420x900` / `1280x800` | Score Cap Enforced |
| :--- | :--- | :--- | :--- |
| **Broken Runtime + Mobile Overflow** (`checkout_broken.html`) | `1,683.63 ms` | `1` console error, `1` page error, `+248px` horizontal overflow at `420px` (`668px > 420px`) | **`92 -> 75`** (`web_runtime_cap_75`, `web_overflow_cap_80`) |
| **Overflow Only** (`checkout_overflow_only.html`) | `1,694.96 ms` | `0` console/page errors, `+188px` horizontal overflow at `420px` (`608px > 420px`) | **`92 -> 80`** (`web_overflow_cap_80`) |
| **Clean Responsive Checkout** (`checkout_clean.html`, cold) | `1,642.70 ms` | `0` console errors, `0` page errors, `0px` overflow at `420px` & `1280px` | **`92 -> 92`** (`0` caps) |
| **Clean Responsive Checkout** (warm fingerprint cache) | **`0.225 ms`** | Instant `(realpath, mtime_ns, size)` cache hit | **`92 -> 92`** (`0` caps) |

### 2.4 16-Track `paused_quota` SHA-256 Resume Skip

Measured with a synthetic `16`-track parallel run paused on `HTTP 429 RESOURCE_EXHAUSTED` after `11` completed tracks (`61,503` bytes on disk) and `5` pending tracks, saved via `foxswarm_quota.build_resume_checkpoint()` and `save_resume_checkpoint()`.

| Operation | Samples | Observed Time | Verification Outcome |
| :--- | :--- | :--- | :--- |
| Atomic `save_resume_checkpoint()` (`mkstemp` + `fsync` + `os.replace`) | `1` | **`17.823 ms`** | Valid schema v1 checkpoint written cleanly |
| `verify_completed_tracks()` SHA-256 check (`11` files, `61.5 KB`) | `20` | **`p50 = 5.374 ms`**, **`p95 = 6.039 ms`** (`min 5.256 ms`, `max 6.557 ms`) | **`11 / 11` verified & skipped (`68.75%` preserved, `0` repeated model calls)**; `5` pending |
| `python -B skills/foxswarm/scripts/foxswarm_resume.py --list-paused` | `1` | `235.99 ms` | Exit `0`, paused run discovered |
| `python -B skills/foxswarm/scripts/foxswarm_resume.py --status` | `1` | `217.34 ms` | Exit `0`, `integrity_ok=true`, `11` verified, `5` pending |
| `python -B skills/foxswarm/scripts/foxswarm_resume.py --export-args` | `1` | `207.35 ms` | Exit `0`, emits `resume_args` + native `schedule_tool_call` handoff |
| Tamper Integrity Check (`+1` byte appended to `tracks/track_05.md`) | `1` | Instant | `10` verified, **`1` flagged for re-run** (modified track never silently skipped) |

---

## 3. Reproduce Locally

### Prerequisites

- **Node.js `>= 22.5.0`** (required for built-in `node:sqlite`) and `npm install` completed at repository root.
- **Python `3.12+`**. Runtime orchestration uses the Python standard library only; running the full CI test suite additionally uses `pyyaml` and `pillow` (`python -m pip install pyyaml pillow`).
- On **Windows**, set `PYTHONUTF8=1` before running Python test discovery so UTF-8 fixture logs decode consistently.

### Run the Live Verification Commands

```bash
# 1. Node.js backend, UI invariant & Jury cap display tests (141 tests, 38 suites)
node --test tests/backend_core.test.mjs tests/jury_cap_display.test.mjs

# 2. Full Python orchestrator, guards, attribution, path-scope & toolkit suites (125 tests)
PYTHONUTF8=1 python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"

# 3. Local evaluation fixtures E1-E7 (7 gates, no model calls, no host writes)
python -B skills/foxswarm/scripts/foxswarm_eval_fixtures.py

# 4. Offline MCP App bundle byte size (must stay < 4,194,304 bytes)
node -e "const fs = require('node:fs'); const b = fs.statSync('ui/foxswarm.html').size; console.log(b, 'bytes', (b / 1048576).toFixed(2), 'MiB');"

# 5. Standalone Sidecar server on a local port (stop with Ctrl+C)
node sidecars/foxswarm/main.mjs --standalone --port 4389
```

On Windows PowerShell, set `$env:PYTHONUTF8 = "1"` before command `#2`.

### Common Failure Modes

- **Missing `pyyaml` or `pillow`**: `test_foxswarm.py` tests YAML config parsing and visual diff sheets. Install both packages with `python -m pip install pyyaml pillow` if `ModuleNotFoundError` appears.
- **Port `4389` already in use**: Pass any free local port with `--port <number>` (for example, `--port 4399`).
- **Node version `< 22.5.0`**: `shared/backend_core.mjs` imports built-in `node:sqlite`; upgrade Node.js to `22.5.0` or newer.

---

## Related Documentation

- [Architecture & System Design](ARCHITECTURE.md)
- [Workflow Stages & Orchestration](WORKFLOW_STAGES.md)
- [Troubleshooting](TROUBLESHOOTING.md)
- [Changelog](../CHANGELOG.md)
- [Evaluation Fixture Runner](../skills/foxswarm/scripts/foxswarm_eval_fixtures.py)
- [Quota Resume Helper](../skills/foxswarm/scripts/foxswarm_resume.py)
