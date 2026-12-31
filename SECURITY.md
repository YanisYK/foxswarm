# Security Policy

FoxSwarm is a local-first multi-agent orchestration and monitoring plugin for Antigravity. We treat security issues seriously and appreciate responsible private disclosure.

## Supported Versions

Security fixes are maintained for the current major release line:

| Version | Supported |
| ------- | --------- |
| 1.x     | Yes       |
| < 1.0   | No        |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Report suspected vulnerabilities privately using **GitHub Private Vulnerability Reporting**:

- Open a draft advisory at: <https://github.com/YanisYK/foxswarm/security/advisories/new>

To help maintainers triage and resolve your report quickly, please include:

1. **Affected component**: e.g. `sidecars/foxswarm/main.mjs`, `mcp/foxswarm_app_server.mjs`, `shared/backend_core.mjs`, `ui/`, or `skills/`.
2. **Version and environment**: FoxSwarm release tag or commit SHA, operating system, Node.js version, and execution mode (Antigravity Sidecar, Global MCP App, or `--standalone`).
3. **Reproduction steps**: Minimal steps, request payloads, or a proof of concept demonstrating the issue.
4. **Impact assessment**: What an attacker could read, modify, or execute, and under what preconditions.
5. **Suggested fix** (optional): Any patch ideas or hardening recommendations.

## Response Timeline

Maintainers aim to meet the following target response milestones:

- **Initial acknowledgment**: within 3 business days of submission.
- **Triage and severity assessment**: within 7 business days.
- **Remediation and coordinated disclosure**: prioritized by severity. We coordinate advisory publication and credit with the reporter once a fix is ready for release.

## Security Architecture

FoxSwarm is designed around a minimal local attack surface:

- **Local stdio MCP transport**: `mcp/foxswarm_app_server.mjs` communicates exclusively over local `stdio` and serves a self-contained offline HTML resource (`ui://foxswarm/app.html`) with zero external network fetches.
- **Loopback-only standalone HTTP server**: When launched with `--standalone`, `sidecars/foxswarm/main.mjs` binds to `127.0.0.1` unless `--host` names another address (it then prints a warning, since the monitor has no password), with Host/Origin validation that only accepts loopback and the machine's own bound addresses, never other names, and serves static assets from memory alongside read-only run inspection and streaming routes (`/api/health`, `/api/runs`, `/api/run`, `/api/stream` SSE, `/api/chat`, `/api/artifact` with HTTP `206` Range), local UI preference toggles (`/api/prefs`), and CSRF-protected Jury notes endpoints (`POST`/`DELETE /api/jury-note`).
- **Scoped artifact access**: Artifact endpoints (`readSafeArtifact` and `resolveSafeArtifactFile` in `shared/backend_core.mjs`) constrain reads to validated run artifacts rather than arbitrary filesystem paths, reject NTFS alternate data streams (ADS) and traversal/symlink escapes, and enforce strict `Content-Security-Policy` sandboxing on SVG previews.
- **Read-only Sidecar posture**: `sidecars/foxswarm/sidecar.json` configures `allows_user_interactions: false` so the monitor remains observational.

## Scope

### In Scope

- Path traversal or unauthorized local file disclosure through run, chat, or artifact lookup routes and MCP tool arguments.
- Cross-site scripting (XSS) or HTML injection in the monitor UI (`ui/`) when rendering agent prompts, transcripts, verdicts, or artifact previews.
- Command injection, unsafe subprocess execution, or SQL injection in `shared/backend_core.mjs`.
- Accidental network exposure beyond loopback (`127.0.0.1`) in Sidecar or standalone HTTP modes.
- Security vulnerabilities in direct runtime dependencies (`@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`).

### Out of Scope

- Vulnerabilities in the upstream Antigravity host application, Node.js runtime, or operating system (please report those directly to the respective vendor).
- Attack scenarios requiring existing arbitrary local code execution as the same OS user.
- Social engineering, phishing, or local denial-of-service findings without a privilege escalation or persistence impact.

## Safe Harbor

We support good-faith security research conducted on local clones and test environments that you own or control. If you follow this policy, avoid accessing or modifying third-party data, and give maintainers reasonable time to resolve issues before public disclosure, we will not pursue legal action against you for your research.
