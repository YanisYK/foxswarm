/**
 * FoxSwarm - Ultra-Fast Antigravity Sidecar Backend.
 *
 * Preloads the lightweight ~5 KB HTML shell, static CSS/JS, and 12 cached WebP sprites
 * into RAM once at startup (0 disk I/O per open, 0 KB MCP SDK bloat -> < 30 ms load).
 * Supports both native Antigravity Sidecar (`sidecar_sdk`) and standalone QA (`--standalone`).
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addJuryNote,
  BRAIN_DIR,
  closeSummariesDb,
  computeSnapshotDelta,
  deleteJuryNote,
  ensureSqliteReady,
  getAgentChat,
  getConversationTitle,
  getRunSnapshot,
  getUiPrefs,
  isInsideDir,
  isValidConvId,
  isValidRunId,
  listRuns,
  LruCache,
  MAX_CONCURRENT_JURY_UPLOADS,
  readArtifactByteRange,
  readSafeArtifact,
  resolveRootConversationId,
  resolveRunsDirs as resolveCoreRunsDirs,
  resolveRunsForConversation,
  resolveSafeArtifactFile,
  setUiPrefs,
} from '../../shared/backend_core.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(__dirname, '..', '..');
const uiDir = join(pluginRoot, 'ui');
const assetsDir = join(pluginRoot, 'assets');
const mascotsDir = join(assetsDir, 'mascots');

// Preload all static assets into RAM once at startup for instant (< 1 ms) serving
function buildStaticAssets(injectPreload) {
  const shellRaw = readFileSync(join(uiDir, 'shell.html'), 'utf8');
  const cssBuf = readFileSync(join(uiDir, 'styles.css'));
  const graphBuf = readFileSync(join(uiDir, 'graph.js'));
  const appBuf = readFileSync(join(uiDir, 'app.js'));
  const hash = createHash('sha1').update(shellRaw).update(cssBuf).update(graphBuf).update(appBuf);

  const mascotEntries = [];
  const videoKeys = [];
  if (existsSync(mascotsDir)) {
    for (const f of readdirSync(mascotsDir).sort()) {
      if (!f.endsWith('.webp') && !f.endsWith('.webm')) continue;
      const buf = readFileSync(join(mascotsDir, f));
      hash.update(f).update(buf);
      mascotEntries.push([`/mascots/${f}`, buf, f.endsWith('.webm') ? 'video/webm' : 'image/webp']);
      if (f.endsWith('.webm') && f.startsWith('px_')) {
        videoKeys.push(f.slice(3, -5));
      }
    }
  }
  const ver = hash.digest('hex').slice(0, 8);
  const etag = `"${ver}"`;

  const safeInlineJson = (val) => JSON.stringify(val).replace(/</g, '\\u003c');
  const bootScript = `window.__ARENA_ASSET_VER__=${safeInlineJson(ver)};window.__ARENA_VIDEO_MASCOTS__=${safeInlineJson(videoKeys)};`;
  const bootScriptHash = createHash('sha256').update(bootScript, 'utf8').digest('base64');
  const indexCsp = [
    "default-src 'self'",
    `script-src 'self' 'sha256-${bootScriptHash}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(injectPreload ? [] : ["frame-ancestors 'none'"]),
  ].join('; ');
  const indexHeaders = injectPreload
    ? { 'Content-Security-Policy': indexCsp }
    : { 'Content-Security-Policy': indexCsp, 'X-Frame-Options': 'DENY' };
  const svgSandboxHeaders = { 'Content-Security-Policy': "default-src 'none'; sandbox" };

  const headTags = [
    injectPreload ? '<script src="/preload.js"></script>' : '',
    `<script>${bootScript}</script>`,
    `<link rel="stylesheet" href="/styles.css?v=${ver}">`,
  ]
    .filter(Boolean)
    .join('\n  ');
  const bodyTags = `<script src="/graph.js?v=${ver}"></script>\n  <script src="/app.js?v=${ver}"></script>`;

  const indexHtml = shellRaw
    .replace('<!-- HEAD_ASSETS -->', () => headTags)
    .replace('<!-- BODY_SCRIPTS -->', () => bodyTags);
  const indexBuf = Buffer.from(indexHtml, 'utf8');

  const logoPath = join(assetsDir, 'logo.svg');
  const logoBuf = existsSync(logoPath)
    ? readFileSync(logoPath)
    : Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>', 'utf8');

  const map = new Map([
    ['/', { body: indexHtml, bodyBuf: indexBuf, etag, contentType: 'text/html; charset=utf-8', cache: 'no-cache', headers: indexHeaders }],
    ['/styles.css', { body: cssBuf, bodyBuf: cssBuf, etag, contentType: 'text/css; charset=utf-8', cache: 'public, max-age=31536000, immutable' }],
    ['/graph.js', { body: graphBuf, bodyBuf: graphBuf, etag, contentType: 'application/javascript; charset=utf-8', cache: 'public, max-age=31536000, immutable' }],
    ['/app.js', { body: appBuf, bodyBuf: appBuf, etag, contentType: 'application/javascript; charset=utf-8', cache: 'public, max-age=31536000, immutable' }],
    ['/logo.svg', { body: logoBuf, bodyBuf: logoBuf, etag, contentType: 'image/svg+xml', cache: 'public, max-age=86400', headers: svgSandboxHeaders }],
    ['/favicon.ico', { body: logoBuf, bodyBuf: logoBuf, etag, contentType: 'image/svg+xml', cache: 'public, max-age=86400', headers: svgSandboxHeaders }],
  ]);

  for (const [route, buf, mime] of mascotEntries) {
    map.set(route, {
      body: buf,
      bodyBuf: buf,
      etag,
      contentType: mime,
      cache: 'public, max-age=31536000, immutable',
    });
  }
  return map;
}

const SIDECAR_RANGE_SLICE_BYTES = 4 * 1024 * 1024;
const MAX_JURY_NOTE_BODY_BYTES = 72 * 1024 * 1024;
const MAX_JURY_DELETE_BODY_BYTES = 64 * 1024;
const MAX_PREFS_BODY_BYTES = 16 * 1024;
const RUN_DELTA_MAX_RUNS = 16;
const RUN_DELTA_HISTORY_PER_RUN = 4;
const _runSnapshotHistory = new LruCache(RUN_DELTA_MAX_RUNS);

function normalizeEtagParam(raw) {
  return String(raw || '').trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

function getCachedRunSnapshot(runKey, etag) {
  if (!runKey || !etag) return null;
  const perRun = _runSnapshotHistory.get(runKey);
  return perRun ? perRun.get(etag) || null : null;
}

function recordRunSnapshotHistory(runKey, etag, fullSnap) {
  if (!runKey || !etag || !fullSnap) return;
  let perRun = _runSnapshotHistory.get(runKey);
  if (!perRun) {
    perRun = new LruCache(RUN_DELTA_HISTORY_PER_RUN);
    _runSnapshotHistory.set(runKey, perRun);
  }
  perRun.set(etag, fullSnap);
}

function parseByteRangeHeader(rangeHeader, totalSize) {
  if (typeof rangeHeader !== 'string' || !Number.isFinite(totalSize) || totalSize <= 0) {
    return { ok: false };
  }
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return { ok: false };
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return { ok: false };

  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isInteger(start) || start < 0 || start >= totalSize) return { ok: false };
    if (!rawEnd) {
      end = totalSize - 1;
    } else {
      end = Number(rawEnd);
      if (!Number.isInteger(end) || end < start) return { ok: false };
      end = Math.min(end, totalSize - 1);
    }
  }
  return { ok: true, start, end };
}

function handleJuryNoteApi(action, payload, activeSseStreams = null) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const result =
    action === 'delete'
      ? deleteJuryNote(String(data.runId || '').trim(), String(data.noteId || data.id || '').trim())
      : addJuryNote(String(data.runId || '').trim(), {
          text: data.text,
          timecode: data.timecode,
          attachments: data.attachments,
        });
  if (result.ok && activeSseStreams) {
    broadcastSseUpdate(activeSseStreams, 'jury_notes.jsonl');
  }
  const status = Number(result.status) || (result.ok ? 200 : 400);
  const { status: _omit, ...bodyObj } = result;
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(bodyObj),
  };
}

function parseBoolPref(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === '1' || v === 'true' || v === true) return true;
  if (v === '0' || v === 'false' || v === false) return false;
  return undefined;
}

function handlePrefsUpdateApi(payload, activeSseStreams = null) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const patch = {};
  const s = parseBoolPref(data.showSubagents);
  const f = parseBoolPref(data.focusMode);
  const h = parseBoolPref(data.hideInactive);
  if (s !== undefined) patch.showSubagents = s;
  if (f !== undefined) patch.focusMode = f;
  if (h !== undefined) patch.hideInactive = h;
  if (data.graphView === 'steps' || data.graphView === 'network') {
    patch.graphView = data.graphView;
  }
  const isUpdate = Object.keys(patch).length > 0;
  const prefs = isUpdate ? setUiPrefs(patch) : getUiPrefs();
  if (isUpdate && activeSseStreams) {
    broadcastSseUpdate(activeSseStreams, 'ui_prefs.json');
  }
  return {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ prefs }),
  };
}

function isRunAllowedForConv(runId, defaultConvId) {
  const scopedConv = String(defaultConvId || '').trim();
  if (!scopedConv) return true;
  if (!runId) return false;
  if (runId === 'demo_live_studio') return true;
  if (!isValidConvId(scopedConv)) return false;
  const rootConv = resolveRootConversationId(scopedConv) || scopedConv;
  if (
    runId === `chat_${scopedConv}` ||
    runId === `chat_${rootConv}` ||
    runId === `live_${scopedConv}` ||
    runId === `live_${rootConv}`
  ) {
    return true;
  }
  const allowedRuns = resolveRunsForConversation(scopedConv);
  return allowedRuns.some((r) => r?.run_id === runId);
}

function handleApiRoute(pathname, params, defaultConvId = '', reqHeaders = null, activeSseStreams = null) {
  if (pathname === '/api/health') {
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: '{"ok":true,"service":"foxswarm"}',
    };
  }
  if (pathname === '/api/prefs') {
    // Strictly read-only on GET; mutations must use POST /api/prefs with JSON body
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ prefs: getUiPrefs() }),
    };
  }
  if (pathname === '/api/runs') {
    const pinnedConv = String(defaultConvId || '').trim();
    const hasExplicitConv =
      Object.prototype.hasOwnProperty.call(params, 'convId') ||
      Object.prototype.hasOwnProperty.call(params, 'conversationId');
    const rawConvId = pinnedConv
      ? pinnedConv
      : hasExplicitConv
        ? String(params.convId || params.conversationId || '').trim()
        : '';
    const convId = isValidConvId(rawConvId) ? rawConvId : '';
    const rootConvId = convId ? resolveRootConversationId(convId) : '';
    const strict =
      params.strict === '1' ||
      params.strict === 'true' ||
      Boolean(pinnedConv) ||
      hasExplicitConv;
    const runs = strict
      ? convId
        ? resolveRunsForConversation(convId)
        : []
      : listRuns(rootConvId || convId);
    const chatTitle =
      (rootConvId ? getConversationTitle(rootConvId) : '') ||
      (runs[0]?.chat_title || '') ||
      (convId ? getConversationTitle(convId) : '');
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        runs,
        conversationId: convId || null,
        rootConversationId: rootConvId || null,
        chatTitle: chatTitle || null,
        scoped: Boolean(strict),
        uiPrefs: getUiPrefs(),
      }),
    };
  }
  if (pathname === '/api/run') {
    const runId = String(params.runId || '').trim();
    if (!runId) {
      return {
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"run_not_found"}',
      };
    }
    if (defaultConvId && !isRunAllowedForConv(runId, defaultConvId)) {
      return {
        status: 403,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"forbidden_run"}',
      };
    }
    const clientEtag = normalizeEtagParam(params.etag);
    const sinceEtag = normalizeEtagParam(params.sinceEtag);
    const rawStep = params.demoStep;
    const demoStep =
      rawStep !== undefined && rawStep !== null && rawStep !== '' && Number.isFinite(Number(rawStep))
        ? Number(rawStep)
        : null;
    const snap = getRunSnapshot(runId, { demoStep });
    if (!snap) {
      return {
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"run_not_found"}',
      };
    }
    const prefs = getUiPrefs();
    const compositeEtag = `${snap.etag || ''}|p${prefs.updatedAt || 0}`;
    if (clientEtag && snap.etag && clientEtag === compositeEtag) {
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: '{"unchanged":true}',
        headers: { ETag: `"${compositeEtag}"` },
      };
    }
    const historyKey = String(runId || snap.run_id || '');
    const prevFull = sinceEtag ? getCachedRunSnapshot(historyKey, sinceEtag) : null;
    const fullSnap = { ...snap, etag: compositeEtag, ui_prefs: prefs };
    recordRunSnapshotHistory(historyKey, compositeEtag, fullSnap);
    if (sinceEtag && prevFull && prevFull.etag === sinceEtag) {
      const delta = computeSnapshotDelta(prevFull, fullSnap);
      if (delta) {
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(delta),
          headers: { ETag: `"${compositeEtag}"` },
        };
      }
    }
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(fullSnap),
      headers: { ETag: `"${compositeEtag}"` },
    };
  }
  if (pathname === '/api/chat') {
    const reqRunId = String(params.runId || '').trim();
    if (defaultConvId && !isRunAllowedForConv(reqRunId, defaultConvId)) {
      return {
        status: 403,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"forbidden_run"}',
      };
    }
    const chat = getAgentChat(
      reqRunId,
      String(params.agentId || '').trim(),
      String(params.convId || '').trim()
    );
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(chat),
    };
  }
  if (pathname === '/api/artifact') {
    const reqRunId = String(params.runId || '').trim();
    if (defaultConvId && !isRunAllowedForConv(reqRunId, defaultConvId)) {
      return {
        status: 403,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"forbidden_run"}',
        headers: { 'X-Content-Type-Options': 'nosniff' },
      };
    }
    const reqArtifactId = String(params.artifactId || '').trim();
    const meta = resolveSafeArtifactFile(reqRunId, reqArtifactId);
    if (!meta) {
      return {
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"artifact_not_found"}',
        headers: { 'X-Content-Type-Options': 'nosniff' },
      };
    }
    const baseArtHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Accept-Ranges': 'bytes',
    };
    const rangeHeader =
      (reqHeaders && (reqHeaders.range || reqHeaders.Range)) ||
      (typeof params.range === 'string' ? params.range : '');
    if (rangeHeader) {
      const parsed = parseByteRangeHeader(String(rangeHeader), meta.size);
      if (!parsed.ok) {
        return {
          status: 416,
          contentType: 'application/json; charset=utf-8',
          body: '{"error":"range_not_satisfiable"}',
          headers: {
            ...baseArtHeaders,
            'Content-Range': `bytes */${meta.size}`,
          },
        };
      }
      const end = Math.min(parsed.end, parsed.start + SIDECAR_RANGE_SLICE_BYTES - 1);
      const sliceBuf = readArtifactByteRange(meta.realPath, parsed.start, end);
      if (!sliceBuf || sliceBuf.length === 0) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: '{"error":"artifact_not_found"}',
          headers: { 'X-Content-Type-Options': 'nosniff' },
        };
      }
      const actualEnd = parsed.start + sliceBuf.length - 1;
      return {
        status: 206,
        contentType: meta.mime,
        body: sliceBuf,
        headers: {
          ...baseArtHeaders,
          'Content-Range': `bytes ${parsed.start}-${actualEnd}/${meta.size}`,
          'Content-Length': String(sliceBuf.length),
        },
      };
    }
    if (meta.isVideo && meta.size > SIDECAR_RANGE_SLICE_BYTES) {
      const end = Math.min(meta.size - 1, SIDECAR_RANGE_SLICE_BYTES - 1);
      const sliceBuf = readArtifactByteRange(meta.realPath, 0, end);
      if (!sliceBuf || sliceBuf.length === 0) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: '{"error":"artifact_not_found"}',
          headers: { 'X-Content-Type-Options': 'nosniff' },
        };
      }
      return {
        status: 206,
        contentType: meta.mime,
        body: sliceBuf,
        headers: {
          ...baseArtHeaders,
          'Content-Range': `bytes 0-${sliceBuf.length - 1}/${meta.size}`,
          'Content-Length': String(sliceBuf.length),
        },
      };
    }
    const art = readSafeArtifact(reqRunId, reqArtifactId, { includeDataUri: false, resolvedMeta: meta });
    if (!art) {
      return {
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: '{"error":"artifact_not_found"}',
        headers: { 'X-Content-Type-Options': 'nosniff' },
      };
    }
    return {
      status: 200,
      contentType: art.mime,
      body: art.buffer,
      headers: baseArtHeaders,
    };
  }
  return null;
}

const DEFAULT_STANDALONE_HOST = '127.0.0.1';
const DEFAULT_STANDALONE_PORT = 4389;
const DEMO_RUN_PATH = '/?run=demo_live_studio';

const STANDALONE_USAGE = `Usage: node sidecars/foxswarm/main.mjs --standalone [options]

Preview the FoxSwarm monitor in a browser, without the Antigravity App.

Options:
  --port <number>   Port to listen on (default: ${DEFAULT_STANDALONE_PORT}, 0 picks a free port)
  --host <address>  IP address to bind, or localhost (default: ${DEFAULT_STANDALONE_HOST}).
                    Any other address lets other devices read your runs and chats.
  --demo            Also print the URL of the built-in demo run
  -h, --help        Show this help and exit`;

/** Host as browsers write it in a URL or a Host header: IPv6 shortened and in brackets. */
function formatUrlHost(host) {
  return isIP(host) === 6 ? new URL(`http://[${host}]`).hostname : host;
}

function isLoopbackHost(host) {
  return host === 'localhost' || formatUrlHost(host) === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
}

function isWildcardHost(host) {
  return host === '0.0.0.0' || formatUrlHost(host) === '[::]';
}

/** Extra Host header values accepted when bound beyond the default. Names stay refused, which blocks DNS rebinding. */
function allowedHostsFor(host) {
  if (!isWildcardHost(host)) return new Set([formatUrlHost(host)]);
  const addresses = Object.values(networkInterfaces()).flat().filter(Boolean).map((a) => a.address);
  return new Set(addresses.filter((a) => !a.includes('%')).map(formatUrlHost));
}

function parseStandaloneArgs(argv) {
  const valueOf = (flag) => {
    const idx = argv.indexOf(flag);
    const value = idx === -1 ? undefined : argv[idx + 1];
    return value === undefined || value.startsWith('-') ? undefined : value.trim();
  };
  const rawPort = valueOf('--port');
  const port = rawPort ? Number(rawPort) : DEFAULT_STANDALONE_PORT;
  const rawHost = (valueOf('--host') ?? (argv.includes('--host') ? '' : DEFAULT_STANDALONE_HOST)).replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const hostOk = rawHost === 'localhost' || (isIP(rawHost) !== 0 && !rawHost.includes('%'));
  return {
    help: argv.includes('--help') || argv.includes('-h'),
    demo: argv.includes('--demo'),
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_STANDALONE_PORT,
    host: hostOk ? rawHost : DEFAULT_STANDALONE_HOST,
    invalidHost: hostOk ? null : rawHost,
  };
}

function isAllowedLocalHostHeader(hostHeader, expectedPort, extraHosts = null) {
  if (hostHeader === undefined) return true;
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return false;
  const m = trimmed.match(/^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d{1,5}))?$/);
  if (!m) return false;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(m[1]) && !extraHosts?.has(m[1])) return false;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
    if (expectedPort > 0 && p !== expectedPort) return false;
  }
  return true;
}

function isAllowedLocalOriginHeader(originHeader, expectedPort, extraHosts = null) {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (expectedPort > 0) {
      const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      if (effectivePort !== expectedPort) return false;
    }
    return isAllowedLocalHostHeader(parsed.host, expectedPort, extraHosts);
  } catch {
    return false;
  }
}

const SSE_DEBOUNCE_MS = 120;
const SSE_PING_MS = 25000;
const MAX_SSE_CLIENTS = 16;
const MAX_SSE_WATCHERS = 6;
const MAX_SSE_SHARED_DIRS = 24;
const isDir = (p) => { try { return existsSync(p) && statSync(p).isDirectory(); } catch { return false; } };

function resolveSseRunsDirs() {
  const e = process.env;
  const candidates = [
    ...resolveCoreRunsDirs(),
    e.FOXSWARM_HOME && join(e.FOXSWARM_HOME, 'runs'),
    e.ARENA_HOME && join(e.ARENA_HOME, 'runs'),
    join((typeof e.GEMINI_HOME === 'string' && e.GEMINI_HOME.trim()) || join(homedir(), '.gemini'), 'arena', 'runs'),
  ].filter((v) => typeof v === 'string' && v.trim());
  const seen = new Set();
  return candidates
    .map((p) => resolve(p.trim()))
    .filter((abs) => !seen.has(abs) && isDir(abs) && seen.add(abs));
}

function resolveChildRunDir(runsDirs, runId) {
  if (!isValidRunId(runId)) return null;
  for (const base of runsDirs) {
    const abs = resolve(base, runId);
    if (isDir(abs) && isInsideDir(base, abs)) return abs;
  }
  return null;
}

function resolveSseWatchPlan(params = {}, runsDirsOverride = null) {
  const runsDirs = Array.isArray(runsDirsOverride) ? runsDirsOverride : resolveSseRunsDirs();
  const targets = new Set(runsDirs.slice(0, 2));
  const pinnedDirs = new Set();
  const pendingConvDirs = new Map();
  const runId = typeof params.runId === 'string' ? params.runId.trim() : '';
  const rawConv =
    (typeof params.convId === 'string' ? params.convId.trim() : '') ||
    (typeof params.conversationId === 'string' ? params.conversationId.trim() : '') ||
    (runId.startsWith('chat_') || runId.startsWith('live_') ? runId.slice(5) : '');
  let convId = isValidConvId(rawConv) ? rawConv : '';
  const direct = resolveChildRunDir(runsDirs, runId);
  if (direct) {
    targets.add(direct);
    if (!convId) {
      try {
        const matched = listRuns().find((r) => r?.run_id === runId);
        const pCid = String(matched?.parent_conversation_id || '').trim();
        if (isValidConvId(pCid)) convId = pCid;
      } catch {}
    }
  } else {
    try {
      for (const r of convId ? resolveRunsForConversation(convId) : listRuns()) {
        const dir = resolveChildRunDir(runsDirs, String(r?.run_id || '').trim());
        if (dir) { targets.add(dir); break; }
      }
    } catch {}
  }
  if (convId && isDir(BRAIN_DIR)) {
    const rootConvId = resolveRootConversationId(convId);
    const convCandidates = [...new Set([rootConvId, convId].filter((id) => isValidConvId(id)))];
    for (const cid of convCandidates) {
      const logsDir = join(BRAIN_DIR, cid, '.system_generated', 'logs');
      if (isDir(logsDir) && isInsideDir(BRAIN_DIR, logsDir)) {
        targets.add(logsDir);
        pinnedDirs.add(logsDir);
      } else {
        const sysGenDir = join(BRAIN_DIR, cid, '.system_generated');
        const convDir = join(BRAIN_DIR, cid);
        const watchAnc = isDir(sysGenDir) && isInsideDir(BRAIN_DIR, sysGenDir)
          ? sysGenDir
          : isDir(convDir) && isInsideDir(BRAIN_DIR, convDir)
            ? convDir
            : '';
        if (watchAnc) {
          targets.add(watchAnc);
          pinnedDirs.add(watchAnc);
          pendingConvDirs.set(watchAnc, { sysGenDir, logsDir });
        }
      }
    }
  }
  const ordered = Array.from(targets).slice(0, MAX_SSE_WATCHERS);
  return { dirs: ordered, pinnedDirs, pendingConvDirs };
}

function broadcastSseUpdate(activeStreams, reason = 'change') {
  if (!activeStreams) return;
  for (const client of Array.from(activeStreams)) {
    try {
      client.notify?.(reason);
    } catch {}
  }
}

function handleArtifactStream(req, res, params, method) {
  const sec = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Accept-Ranges': 'bytes',
  };
  const meta = resolveSafeArtifactFile(String(params.runId || '').trim(), String(params.artifactId || '').trim());
  if (!meta) {
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.end(method === 'HEAD' ? undefined : '{"error":"artifact_not_found"}');
    return;
  }

  const totalSize = meta.size;
  const rangeHeader = req.headers?.range;
  let status = 200;
  let start = 0;
  let end = Math.max(0, totalSize - 1);
  const headers = {
    ...sec,
    'Content-Type': meta.mime,
  };

  if (rangeHeader !== undefined) {
    const parsed = parseByteRangeHeader(String(rangeHeader), totalSize);
    if (!parsed.ok) {
      res.writeHead(416, {
        ...sec,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Range': `bytes */${totalSize}`,
      });
      res.end(method === 'HEAD' ? undefined : '{"error":"range_not_satisfiable"}');
      return;
    }
    status = 206;
    start = parsed.start;
    end = parsed.end;
    headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    headers['Content-Length'] = end - start + 1;
  } else {
    headers['Content-Length'] = totalSize;
  }

  res.writeHead(status, headers);
  if (method === 'HEAD' || totalSize === 0) {
    res.end();
    return;
  }

  if (meta.isVideo) {
    try {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
    } catch {}
  }

  const stream = createReadStream(meta.realPath, { start, end });
  const closeStream = () => {
    try {
      stream.destroy();
    } catch {}
  };
  const onResClose = () => { if (!res.writableEnded) closeStream(); };
  req.once('aborted', closeStream);
  res.once('close', onResClose);
  stream.once('close', () => {
    req.off('aborted', closeStream);
    res.off('close', onResClose);
  });
  stream.on('error', () => {
    closeStream();
    try {
      if (!res.headersSent) {
        res.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch {}
  });
  stream.pipe(res);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finishErr = (status, error) => {
      if (settled) return;
      settled = true;
      rejectPromise({ status, error });
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        try { req.pause(); } catch {}
        finishErr(413, 'payload_too_large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolvePromise({});
        return;
      }
      try {
        const text = Buffer.concat(chunks, total).toString('utf8').trim();
        if (!text) {
          resolvePromise({});
          return;
        }
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise({ status: 400, error: 'invalid_json' });
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise({ status: 400, error: 'invalid_json' });
      }
    });
    req.on('error', () => finishErr(400, 'request_aborted'));
    req.on('aborted', () => finishErr(400, 'request_aborted'));
    req.on('close', () => { if (!req.complete) finishErr(400, 'request_aborted'); });
  });
}

function createSseWatcherHub({
  debounceMs = SSE_DEBOUNCE_MS,
  maxDirs = MAX_SSE_SHARED_DIRS,
  maxClientDirs = MAX_SSE_WATCHERS,
} = {}) {
  // Ref-counted Shared SSE Watcher Hub: Map<dir, { watcher, refCount, clients, timer }>
  const dirs = new Map();
  const rootDirs = new Set();
  const pendingReasons = new Map();
  let closed = false;

  const disposeDir = (dir) => {
    const entry = dirs.get(dir);
    if (!entry) return;
    dirs.delete(dir);
    rootDirs.delete(dir);
    pendingReasons.delete(dir);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    try { entry.watcher?.close(); } catch {}
    for (const client of Array.from(entry.clients)) {
      client.watchedDirs?.delete(dir);
    }
    entry.clients.clear();
    entry.refCount = 0;
  };

  const unsubscribe = (dir, client) => {
    if (!dir || !client) return;
    client.watchedDirs?.delete(dir);
    const entry = dirs.get(dir);
    if (!entry) return;
    entry.clients.delete(client);
    entry.refCount = entry.clients.size;
    if (entry.refCount <= 0) disposeDir(dir);
  };

  const isPinnedByAnyClient = (dir) => {
    const entry = dirs.get(dir);
    if (!entry) return false;
    for (const c of entry.clients) {
      if (c?.pinnedDirs?.has(dir)) return true;
    }
    return false;
  };

  const promotePendingToLogs = (fromDir, targetClient, logsDir) => {
    targetClient.pendingConvDirs.delete(fromDir);
    targetClient.pinnedDirs?.delete(fromDir);
    unsubscribe(fromDir, targetClient);
    targetClient.pinnedDirs?.add(logsDir);
    subscribe(logsDir, targetClient, false);
    try { targetClient.notify?.('transcript.jsonl'); } catch {}
  };

  const subscribe = (dir, client, isRootRunDir = false) => {
    if (closed || !dir || !client || client.isClosed?.() || !isDir(dir)) return false;
    if (!client.watchedDirs) client.watchedDirs = new Set();
    if (client.watchedDirs.has(dir)) {
      if (isRootRunDir) rootDirs.add(dir);
      return true;
    }
    if (client.watchedDirs.size >= maxClientDirs) {
      const evictClientDir =
        Array.from(client.watchedDirs).find((d) => !rootDirs.has(d) && !client.pinnedDirs?.has(d)) ||
        Array.from(client.watchedDirs).find((d) => !rootDirs.has(d));
      if (!evictClientDir) return false;
      unsubscribe(evictClientDir, client);
    }

    const existing = dirs.get(dir);
    if (existing) {
      if (isRootRunDir) rootDirs.add(dir);
      existing.clients.add(client);
      existing.refCount = existing.clients.size;
      client.watchedDirs.add(dir);
      dirs.delete(dir);
      dirs.set(dir, existing);
      return true;
    }

    if (dirs.size >= maxDirs) {
      const evictDir =
        Array.from(dirs.keys()).find((d) => !rootDirs.has(d) && !isPinnedByAnyClient(d)) ||
        Array.from(dirs.keys()).find((d) => !rootDirs.has(d));
      if (!evictDir) return false;
      disposeDir(evictDir);
    }

    const entry = { watcher: null, refCount: 0, clients: new Set(), timer: null };
    try {
      const w = watch(dir, { persistent: false }, (ev, file) => {
        if (closed || dirs.get(dir) !== entry) return;
        if (rootDirs.has(dir) && typeof file === 'string' && isValidRunId(file)) {
          const child = resolve(dir, file);
          if (isDir(child) && isInsideDir(dir, child)) {
            for (const subClient of Array.from(entry.clients)) {
              if (!subClient.isClosed?.()) subscribe(child, subClient, false);
            }
          }
        }
        for (const subClient of Array.from(entry.clients)) {
          const pendingSpec = subClient?.pendingConvDirs?.get(dir);
          if (!pendingSpec || subClient.isClosed?.()) continue;
          const { sysGenDir, logsDir } = pendingSpec;
          if (logsDir && isDir(logsDir) && isInsideDir(BRAIN_DIR, logsDir)) {
            promotePendingToLogs(dir, subClient, logsDir);
          } else if (sysGenDir && dir !== sysGenDir && isDir(sysGenDir) && isInsideDir(BRAIN_DIR, sysGenDir)) {
            subClient.pendingConvDirs.delete(dir);
            subClient.pinnedDirs?.delete(dir);
            unsubscribe(dir, subClient);
            subClient.pendingConvDirs.set(sysGenDir, pendingSpec);
            subClient.pinnedDirs?.add(sysGenDir);
            subscribe(sysGenDir, subClient, false);
            if (!closed && !subClient.isClosed?.() && logsDir && isDir(logsDir) && isInsideDir(BRAIN_DIR, logsDir)) {
              promotePendingToLogs(sysGenDir, subClient, logsDir);
            }
          }
        }
        if (closed || dirs.get(dir) !== entry) return;
        pendingReasons.set(dir, typeof file === 'string' && file ? file : ev || 'change');
        if (entry.timer) return;
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (closed || dirs.get(dir) !== entry) return;
          const reason = pendingReasons.get(dir) || 'change';
          pendingReasons.delete(dir);
          for (const subClient of Array.from(entry.clients)) {
            try { subClient.notify?.(reason); } catch {}
          }
        }, debounceMs);
        entry.timer.unref?.();
      });
      w.on('error', () => {
        if (dirs.get(dir) === entry) disposeDir(dir);
      });
      entry.watcher = w;
      entry.clients.add(client);
      entry.refCount = entry.clients.size;
      dirs.set(dir, entry);
      if (isRootRunDir) rootDirs.add(dir);
      client.watchedDirs.add(dir);
      return true;
    } catch {
      return false;
    }
  };

  const unsubscribeClient = (client) => {
    if (!client?.watchedDirs) return;
    for (const dir of Array.from(client.watchedDirs)) unsubscribe(dir, client);
  };

  const closeAll = () => {
    closed = true;
    for (const dir of Array.from(dirs.keys())) disposeDir(dir);
    dirs.clear();
    rootDirs.clear();
    pendingReasons.clear();
  };

  return { dirs, subscribe, unsubscribe, unsubscribeClient, closeAll };
}

function handleSseStream(req, res, params, method, activeStreams, watcherHub) {
  const sec = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' };
  const hdr = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...sec };
  if (method === 'HEAD') { res.writeHead(200, hdr); res.end(); return; }
  if (activeStreams.size >= MAX_SSE_CLIENTS) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '5', ...sec });
    res.end('{"error":"too_many_streams"}');
    return;
  }
  try { req.setTimeout?.(0); res.setTimeout?.(0); req.socket?.setTimeout?.(0); req.socket?.setNoDelay?.(true); req.socket?.setKeepAlive?.(true, 15000); } catch {}
  res.writeHead(200, hdr);
  res.flushHeaders?.();

  let closed = false, ping = null;
  const runsDirs = resolveSseRunsDirs();
  const rootRunsSet = new Set(runsDirs);
  let clientHandle = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (clientHandle) {
      activeStreams.delete(clientHandle);
      watcherHub?.unsubscribeClient(clientHandle);
    }
    if (ping) { clearInterval(ping); ping = null; }
    req.off('aborted', cleanup);
    res.off('close', cleanup);
    res.off('error', cleanup);
    try { if (!res.writableEnded && !res.destroyed) res.end(); } catch {}
  };
  const send = (ev, data) => {
    if (closed || res.destroyed || res.writableEnded) return false;
    try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); return true; } catch { cleanup(); return false; }
  };
  const notify = (reason = 'change') => {
    if (closed) return;
    send('update', { ts: Date.now(), reason });
  };
  const watchPlan = resolveSseWatchPlan(params, runsDirs);
  clientHandle = {
    cleanup,
    notify,
    isClosed: () => closed,
    watchedDirs: new Set(),
    pinnedDirs: watchPlan.pinnedDirs,
    pendingConvDirs: watchPlan.pendingConvDirs,
  };

  activeStreams.add(clientHandle);
  req.once('aborted', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);
  if (req.aborted || res.destroyed) { cleanup(); return; }
  for (const dir of watchPlan.dirs) {
    if (closed) break;
    watcherHub?.subscribe(dir, clientHandle, rootRunsSet.has(dir));
  }
  if (closed) return;
  try { res.write('retry: 3000\n'); } catch { cleanup(); return; }
  if (!send('ping', { ts: Date.now(), ok: true })) return;
  ping = setInterval(() => { send('ping', { ts: Date.now() }); }, SSE_PING_MS);
  ping.unref?.();
}

async function runStandalone({ port, host, demo }) {
  await ensureSqliteReady();
  const staticMap = buildStaticAssets(false);
  // Warm run index cache immediately on startup
  listRuns();
  const activeSseStreams = new Set();
  const sseWatcherHub = createSseWatcherHub();
  let activeJuryNoteUploads = 0;

  let boundPort = port;
  const urlHost = isWildcardHost(host) ? DEFAULT_STANDALONE_HOST : formatUrlHost(host);
  const server = createServer((req, res) => {
    // Read per request: a wildcard bind also covers addresses the machine gets later.
    const allowedHosts = allowedHostsFor(host);
    if (!isAllowedLocalHostHeader(req.headers?.host, boundPort, allowedHosts)) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end('{"error":"invalid_host"}');
      return;
    }

    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST' && method !== 'DELETE') {
      res.writeHead(405, {
        Allow: 'GET, HEAD, POST, DELETE',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end('{"error":"method_not_allowed"}');
      return;
    }

    const rawUrl = typeof req.url === 'string' && req.url.length > 0 ? req.url : '/';
    const rawPathPart = rawUrl.split('?')[0];
    const baseOrigin = new URL(`http://${urlHost}:${boundPort || DEFAULT_STANDALONE_PORT}`).origin;
    let url;
    try {
      if (
        rawUrl.length > 4096 ||
        rawUrl.startsWith('//') ||
        rawUrl.includes('\0') ||
        /%00/i.test(rawUrl) ||
        /[\\]|%5c|\.\.|%2e%2e/i.test(rawPathPart)
      ) {
        throw new TypeError('invalid_request_target');
      }
      url = new URL(rawUrl, baseOrigin);
      if (url.origin !== baseOrigin) {
        throw new TypeError('origin_mismatch');
      }
    } catch {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end('{"error":"bad_request"}');
      return;
    }

    const isPrefsEndpoint = url.pathname === '/api/prefs';
    const isJuryNoteEndpoint = url.pathname === '/api/jury-note';
    const isJuryDeleteEndpoint = url.pathname === '/api/jury-note/delete';
    if (isPrefsEndpoint) {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        res.writeHead(405, {
          Allow: 'GET, HEAD, POST',
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end('{"error":"method_not_allowed"}');
        return;
      }
    } else if (isJuryNoteEndpoint) {
      if (method !== 'POST' && method !== 'DELETE') {
        res.writeHead(405, {
          Allow: 'POST, DELETE',
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(method === 'HEAD' ? undefined : '{"error":"method_not_allowed"}');
        return;
      }
    } else if (isJuryDeleteEndpoint) {
      if (method !== 'POST') {
        res.writeHead(405, {
          Allow: 'POST',
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(method === 'HEAD' ? undefined : '{"error":"method_not_allowed"}');
        return;
      }
    } else if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end('{"error":"method_not_allowed"}');
      return;
    }

    if (staticMap.has(url.pathname)) {
      const asset = staticMap.get(url.pathname);
      const ifNoneMatch = req.headers?.['if-none-match'];
      if (ifNoneMatch && asset.etag && String(ifNoneMatch).trim().replace(/^W\//, '') === asset.etag) {
        res.writeHead(304, {
          ETag: asset.etag,
          'Cache-Control': asset.cache,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          ...(asset.headers || {}),
        });
        res.end();
        return;
      }
      const payload = asset.bodyBuf || asset.body;
      res.writeHead(200, {
        'Content-Type': asset.contentType,
        'Content-Length': Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(payload, 'utf8'),
        ETag: asset.etag,
        'Cache-Control': asset.cache,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...(asset.headers || {}),
      });
      res.end(method === 'HEAD' ? undefined : payload);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const isMutation = method === 'POST' || method === 'DELETE';
      const fetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
      const badFetchSite = fetchSite === 'cross-site' || (isMutation && fetchSite === 'same-site');
      const badOrigin = !isAllowedLocalOriginHeader(req.headers?.origin, boundPort, allowedHosts);
      const badReferer =
        isMutation &&
        req.headers?.referer !== undefined &&
        !isAllowedLocalOriginHeader(req.headers.referer, boundPort, allowedHosts);
      if (badFetchSite || badOrigin || badReferer) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Resource-Policy': 'same-origin',
        });
        res.end(method === 'HEAD' ? undefined : '{"error":"forbidden_origin"}');
        return;
      }
      if (isMutation && req.headers?.['x-foxswarm-csrf'] !== '1') {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Resource-Policy': 'same-origin',
        });
        res.end('{"error":"csrf_required"}');
        return;
      }
      const params = {};
      for (const [k, v] of url.searchParams.entries()) params[k] = v;
      if (url.pathname === '/api/stream') {
        handleSseStream(req, res, params, method, activeSseStreams, sseWatcherHub);
        return;
      }
      if (url.pathname === '/api/artifact') {
        handleArtifactStream(req, res, params, method);
        return;
      }
      if (isPrefsEndpoint && method === 'POST') {
        const ct = String(req.headers?.['content-type'] || '').trim().toLowerCase();
        if (!ct.startsWith('application/json')) {
          res.writeHead(415, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Resource-Policy': 'same-origin',
          });
          res.end('{"error":"unsupported_media_type"}');
          return;
        }
        const declaredLen = Number(req.headers?.['content-length'] || 0);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_PREFS_BODY_BYTES) {
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Resource-Policy': 'same-origin',
            Connection: 'close',
          });
          res.end('{"error":"payload_too_large"}');
          return;
        }
        readJsonBody(req, MAX_PREFS_BODY_BYTES)
          .then((body) => {
            const out = handlePrefsUpdateApi(body || {}, activeSseStreams);
            const payload = Buffer.from(String(out.body ?? ''), 'utf8');
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(out.status || 200, {
              'Content-Type': out.contentType,
              'Content-Length': payload.length,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Cross-Origin-Resource-Policy': 'same-origin',
              ...(out.headers || {}),
            });
            res.end(payload);
          })
          .catch((err) => {
            if (res.writableEnded || res.destroyed) return;
            const status = Number(err?.status) || 400;
            const code = typeof err?.error === 'string' ? err.error : 'bad_request';
            const payload = Buffer.from(JSON.stringify({ error: code }), 'utf8');
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': payload.length,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Cross-Origin-Resource-Policy': 'same-origin',
              ...(status === 413 ? { Connection: 'close' } : {}),
            });
            res.end(payload);
          });
        return;
      }
      if (isJuryNoteEndpoint || isJuryDeleteEndpoint) {
        const ct = String(req.headers?.['content-type'] || '').trim().toLowerCase();
        const hasBodyHint =
          Number(req.headers?.['content-length'] || 0) > 0 ||
          Boolean(req.headers?.['transfer-encoding']);
        if (method === 'POST' ? !ct.startsWith('application/json') : hasBodyHint && !ct.startsWith('application/json')) {
          res.writeHead(415, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Resource-Policy': 'same-origin',
          });
          res.end('{"error":"unsupported_media_type"}');
          return;
        }
        const action = isJuryDeleteEndpoint || method === 'DELETE' ? 'delete' : 'create';
        const maxBody = action === 'create' ? MAX_JURY_NOTE_BODY_BYTES : MAX_JURY_DELETE_BODY_BYTES;
        const declaredLen = Number(req.headers?.['content-length'] || 0);
        if (Number.isFinite(declaredLen) && declaredLen > maxBody) {
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Resource-Policy': 'same-origin',
            Connection: 'close',
          });
          res.end('{"ok":false,"error":"payload_too_large"}');
          return;
        }
        let uploadSlotAcquired = false;
        if (action === 'create') {
          if (activeJuryNoteUploads >= MAX_CONCURRENT_JURY_UPLOADS) {
            res.writeHead(429, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Retry-After': '2',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Cross-Origin-Resource-Policy': 'same-origin',
            });
            res.end('{"ok":false,"error":"too_many_concurrent_uploads"}');
            return;
          }
          activeJuryNoteUploads += 1;
          uploadSlotAcquired = true;
          try {
            req.setTimeout?.(60000);
          } catch {}
        }
        const releaseUploadSlot = () => {
          if (!uploadSlotAcquired) return;
          uploadSlotAcquired = false;
          activeJuryNoteUploads = Math.max(0, activeJuryNoteUploads - 1);
        };
        readJsonBody(req, maxBody)
          .then((body) => {
            const mergedPayload = { ...params, ...(body || {}) };
            const out = handleJuryNoteApi(action, mergedPayload, activeSseStreams);
            const payload = Buffer.from(String(out.body ?? ''), 'utf8');
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(out.status || 200, {
              'Content-Type': out.contentType,
              'Content-Length': payload.length,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Cross-Origin-Resource-Policy': 'same-origin',
              ...(out.headers || {}),
            });
            res.end(payload);
          })
          .catch((err) => {
            if (res.writableEnded || res.destroyed) return;
            const status = Number(err?.status) || 400;
            const code = typeof err?.error === 'string' ? err.error : 'bad_request';
            const payload = Buffer.from(JSON.stringify({ ok: false, error: code }), 'utf8');
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': payload.length,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Cross-Origin-Resource-Policy': 'same-origin',
              ...(status === 413 ? { Connection: 'close' } : {}),
            });
            res.end(payload);
          })
          .finally(releaseUploadSlot);
        return;
      }
      try {
        const out = handleApiRoute(url.pathname, params, '', req.headers, activeSseStreams);
        if (out) {
          const payload = Buffer.isBuffer(out.body) ? out.body : Buffer.from(String(out.body ?? ''), 'utf8');
          res.writeHead(out.status || 200, {
            'Content-Type': out.contentType,
            'Content-Length': payload.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Resource-Policy': 'same-origin',
            ...(out.headers || {}),
          });
          res.end(method === 'HEAD' ? undefined : payload);
          return;
        }
      } catch {
        res.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(method === 'HEAD' ? undefined : '{"error":"internal_error"}');
        return;
      }
    }

    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(method === 'HEAD' ? undefined : 'Not found');
  });

  server.requestTimeout = 60000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;

  const closeSseResources = () => {
    for (const client of Array.from(activeSseStreams)) { try { client.cleanup?.(); } catch {} }
    sseWatcherHub.closeAll();
  };
  server.once('close', closeSseResources);

  const shutdown = () => {
    closeSseResources();
    closeSummariesDb();
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(boundPort, host, () => {
      server.off('error', reject);
      const addr = server.address();
      if (addr && typeof addr === 'object' && addr.port) {
        boundPort = addr.port;
      }
      const base = `http://${urlHost}:${boundPort}`;
      console.log(`[foxswarm] standalone listening on ${base}`);
      if (demo) console.log(`[foxswarm] demo run: ${base}${DEMO_RUN_PATH}`);
      if (!isLoopbackHost(host)) {
        console.warn(`[foxswarm] warning: bound to ${host}, outside loopback. Any device that can reach this address can read your runs and chats, without a password.`);
      }
      resolve();
    });
  });
}

async function runAntigravitySidecar() {
  await ensureSqliteReady();
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const staticMap = buildStaticAssets(true);
  // Pre-warm run index cache at sidecar startup so the very first UI open is instant
  listRuns();

  for (const [route, asset] of staticMap.entries()) {
    app.page(
      route,
      () =>
        new Response(asset.body, {
          contentType: asset.contentType,
          headers: {
            'Cache-Control': asset.cache,
            'X-Content-Type-Options': 'nosniff',
            ETag: asset.etag,
            ...(asset.headers || {}),
          },
        })
    );
  }

  for (const route of ['/api/health', '/api/prefs', '/api/runs', '/api/run', '/api/chat', '/api/artifact']) {
    app.api(
      route,
      (data, req) => {
        try {
          const out = handleApiRoute(route, data || {}, app.config?.conversationId || '', req?.headers || null);
          if (!out) {
            return new Response('{"error":"not_found"}', {
              contentType: 'application/json; charset=utf-8',
              status: 404,
              headers: {
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              },
            });
          }
          return new Response(out.body, {
            contentType: out.contentType,
            status: out.status || 200,
            headers: {
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              ...(out.headers || {}),
            },
          });
        } catch {
          return new Response('{"error":"internal_error"}', {
            contentType: 'application/json; charset=utf-8',
            status: 500,
            headers: {
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
      },
      'GET'
    );
  }

  app.api(
    '/api/prefs',
    (data) => {
      try {
        const out = handlePrefsUpdateApi(data || {});
        return new Response(out.body, {
          contentType: out.contentType,
          status: out.status || 200,
          headers: {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...(out.headers || {}),
          },
        });
      } catch {
        return new Response('{"error":"internal_error"}', {
          contentType: 'application/json; charset=utf-8',
          status: 500,
          headers: {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
    },
    'POST'
  );

  for (const [route, httpMethod, action] of [
    ['/api/jury-note', 'POST', 'create'],
    ['/api/jury-note', 'DELETE', 'delete'],
    ['/api/jury-note/delete', 'POST', 'delete'],
  ]) {
    app.api(
      route,
      (data) => {
        try {
          const defaultConvId = app.config?.conversationId || '';
          const reqRunId = String(data?.runId || '').trim();
          if (defaultConvId && !isRunAllowedForConv(reqRunId, defaultConvId)) {
            return new Response('{"ok":false,"error":"forbidden_run"}', {
              contentType: 'application/json; charset=utf-8',
              status: 403,
              headers: {
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              },
            });
          }
          const out = handleJuryNoteApi(action, data || {});
          return new Response(out.body, {
            contentType: out.contentType,
            status: out.status || 200,
            headers: {
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              ...(out.headers || {}),
            },
          });
        } catch {
          return new Response('{"error":"internal_error"}', {
            contentType: 'application/json; charset=utf-8',
            status: 500,
            headers: {
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
      },
      httpMethod
    );
  }

  const shutdown = () => {
    closeSummariesDb();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await app.run();
}

const cliArgs = parseStandaloneArgs(process.argv.slice(2));
const isStandalone = process.argv.includes('--standalone');
if (cliArgs.help) {
  console.log(STANDALONE_USAGE);
} else if (isStandalone) {
  const { port, host, demo, invalidHost } = cliArgs;
  if (invalidHost !== null) {
    console.warn(`[foxswarm] warning: --host needs an IP address or localhost, got "${invalidHost}": using ${host}.`);
  }
  runStandalone({ port, host, demo }).catch((err) => {
    console.error('[foxswarm] fatal standalone error:', err);
    process.exit(1);
  });
} else {
  runAntigravitySidecar().catch((err) => {
    console.error('[foxswarm] fatal sidecar error:', err);
    process.exit(1);
  });
}
