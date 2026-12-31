# Contributing to FoxSwarm

Thank you for contributing to FoxSwarm. All participants are expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md). For vulnerability reports, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Before You Start

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) to understand the repository layout, module boundaries, and single-file UI build pipeline.
- Read [docs/WORKFLOW_STAGES.md](docs/WORKFLOW_STAGES.md) before modifying orchestrator stages, scoring, or Jury evaluation behavior.
- Search existing issues and pull requests to avoid duplicate work.

## Opening an Issue

Use the structured templates in [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/) (or start from the [GitHub issue chooser](https://github.com/YanisYK/foxswarm/issues/new/choose)) when reporting bugs or proposing changes:

- **Bug reports** ([bug_report.yml](.github/ISSUE_TEMPLATE/bug_report.yml)): include minimal reproduction steps, OS, Node.js and Python versions, and relevant log output.
- **Feature proposals** ([feature_request.yml](.github/ISSUE_TEMPLATE/feature_request.yml)): describe the problem, proposed behavior, and scope before starting a large implementation.
- **Security reports**: never post sensitive details in public issues; follow [SECURITY.md](SECURITY.md).

## Local Setup

Prerequisites: Node.js >= 22.5 (required for built-in `node:sqlite`), Python >= 3.10 (3.12+ matches CI), and [Bun](https://bun.sh) (required when rebuilding `ui/foxswarm.html` via `node ui/build_ui.mjs`).

```bash
git clone https://github.com/YanisYK/foxswarm.git
cd foxswarm
npm install
python -m pip install pyyaml pillow
```

### Previewing the Monitor

Preview the monitor in a browser, without the Antigravity App. No local run is needed with `--demo`:

```bash
node sidecars/foxswarm/main.mjs --standalone --demo
```

| Flag | Effect |
| :--- | :--- |
| `--port <number>` | Port to listen on (default `4389`, `0` picks a free port). An invalid port falls back to `4389`. |
| `--host <address>` | IP address to bind, or `localhost` (default `127.0.0.1`). Any other address lets other devices read your runs and chats, so a warning is printed. |
| `--demo` | Also print the URL of the built-in demo run (`/?run=demo_live_studio`), to inspect every monitor tab. |
| `-h`, `--help` | Show the usage and exit. |

## Development Workflow

1. Create a focused branch off `main`.
2. Edit files within the appropriate module (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)):
   - UI sources live under `ui/` (`shell.html`, `styles.css`, `app.js`, `graph.js`, `bridge_entry.mjs`).
   - Shared backend logic lives in `shared/backend_core.mjs`.
   - Orchestrator and Jury scripts live under `skills/foxswarm/`.
3. Rebuild the bundled single-file UI (requires Bun on `PATH`) after any change under `ui/`:

```bash
node ui/build_ui.mjs
```

4. Run the automated verification suites before opening a pull request:

```bash
node --test tests/backend_core.test.mjs
python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"
```

## Code and Documentation Standards

- **Portability**: keep `skills/foxswarm/` zero-dependency and portable across Windows, macOS, and Linux. Never hardcode local user paths, machine-specific directories, or credentials.
- **UI and bundle invariants**: preserve all static UI and bundle invariants checked by `tests/backend_core.test.mjs`, and commit the rebuilt UI bundle whenever `ui/` sources change.
- **Copy and punctuation**: write public documentation, UI copy, and logs in clear English using standard punctuation (`:`, `,`, `.`, `·`, or `-`). Do not use em-dashes or en-dashes.
- **Configuration and links**: keep all YAML files under `.github/` parseable with `pyyaml`, and ensure relative Markdown links across `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, and `docs/` resolve cleanly.

## Pull Request Checklist

Pull requests follow [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) and are validated automatically by [.github/workflows/ci.yml](.github/workflows/ci.yml). Before requesting review, confirm that:

- [ ] Scope is focused on one cohesive change aligned with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- [ ] `node ui/build_ui.mjs` (with Bun installed) was run if any file under `ui/` changed.
- [ ] `node --test tests/backend_core.test.mjs` passes locally.
- [ ] `python -B -m unittest discover -s skills/foxswarm/scripts -p "test_*.py"` passes locally.
- [ ] All YAML files under `.github/` are valid and all relative Markdown links resolve.
- [ ] Zero hardcoded user paths, secrets, em-dashes, or en-dashes were introduced.
- [ ] User-facing changes are noted in [CHANGELOG.md](CHANGELOG.md) when applicable, and verification output is included in the PR description.
