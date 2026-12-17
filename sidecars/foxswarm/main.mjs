/**
 * FoxSwarm - Ultra-Fast Antigravity Sidecar Backend.
 *
 * Preloads the lightweight ~5 KB HTML shell, static CSS/JS, and 12 cached WebP sprites
 * into RAM once at startup (0 disk I/O per open, 0 KB MCP SDK bloat -> < 30 ms load).
 * Supports both native Antigravity Sidecar (`sidecar_sdk`) and standalone QA (`--standalone`).
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeSummariesDb,
  ensureSqliteReady,
  getAgentChat,
  getConversationTitle,
  getRunSnapshot,
  getUiPrefs,
  listRuns,
  readSafeArtifact,
  resolveRootConversationId,
  resolveRunsDirs as resolveCoreRunsDirs,
  resolveRunsForConversation,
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

  const headTags = [
    injectPreload ? '<script src="/preload.js"></script>' : '',
    `<script>window.__ARENA_ASSET_VER__=${JSON.stringify(ver)};window.__ARENA_VIDEO_MASCOTS__=${JSON.stringify(videoKeys)};</script>`,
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
    ['/', { body: indexHtml, bodyBuf: indexBuf, etag, contentType: 'text/html; charset=utf-8', cache: 'no-cache' }],
    ['/styles.css', { body: cssBuf, bodyBuf: cssBuf, etag, contentType: 'text/css; charset=utf-8', cache: 'public, max-age=31536000, immutable' }],
    ['/graph.js', { body: graphBuf, bodyBuf: graphBuf, etag, contentType: 'application/javascript; charset=utf-8', cache: 'public, max-age=31536000, immutable' }],
    ['/app.js', { body: appBuf, bodyBuf: appBuf, etag, contentType: 'application/javascript; charset=utf-8', cache: 'public, max-age=31536000, immutable' }],
    ['/logo.svg', { body: logoBuf, bodyBuf: logoBuf, etag, contentType: 'image/svg+xml', cache: 'public, max-age=86400' }],
    ['/favicon.ico', { body: logoBuf, bodyBuf: logoBuf, etag, contentType: 'image/svg+xml', cache: 'public, max-age=86400' }],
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

function handleApiRoute(pathname, params, defaultConvId = '') {
  if (pathname === '/api/health') {
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: '{"ok":true,"service":"foxswarm"}',
    };
  }
  if (pathname === '/api/prefs') {
    const parseBoolParam = (v) => {
      if (v === undefined || v === null || v === '') return undefined;
      return v === '1' || v === 'true' || v === true;
    };
    const patch = {};
    const s = parseBoolParam(params.showSubagents);
    const f = parseBoolParam(params.focusMode);
    const h = parseBoolParam(params.hideInactive);
    if (s !== undefined) patch.showSubagents = s;
    if (f !== undefined) patch.focusMode = f;
    if (h !== undefined) patch.hideInactive = h;
    if (params.graphView === 'steps' || params.graphView === 'network') {
      patch.graphView = params.graphView;
    }
    const prefs = Object.keys(patch).length > 0 ? setUiPrefs(patch) : getUiPrefs();
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ prefs }),
    };
  }
  if (pathname === '/api/runs') {
    const hasExplicitConv =
      Object.prototype.hasOwnProperty.call(params, 'convId') ||
      Object.prototype.hasOwnProperty.call(params, 'conversationId');
    const convId = hasExplicitConv
      ? String(params.convId || params.conversationId || '').trim()
      : String(defaultConvId || '').trim();
    const rootConvId = convId ? resolveRootConversationId(convId) : '';
    const strict =
      params.strict === '1' ||
      params.strict === 'true' ||
      Boolean(defaultConvId) ||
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
    const runId = params.runId || '';
    const clientEtag = params.etag || '';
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
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ ...snap, etag: compositeEtag, ui_prefs: prefs }),
      headers: { ETag: `"${compositeEtag}"` },
    };
  }
  if (pathname === '/api/chat') {
    const chat = getAgentChat(params.runId || '', params.agentId || '', params.convId || '');
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(chat),
    };
  }
  if (pathname === '/api/artifact') {
    const art = readSafeArtifact(params.runId || '', params.artifactId || '', { includeDataUri: false });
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
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    };
  }
  return null;
}

function isAllowedLocalHostHeader(hostHeader, expectedPort) {
  if (hostHeader === undefined) return true;
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return false;
  const m = trimmed.match(/^(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/);
  if (!m) return false;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
    if (expectedPort > 0 && p !== expectedPort) return false;
  }
  return true;
}

function isAllowedLocalOriginHeader(originHeader, expectedPort) {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isAllowedLocalHostHeader(parsed.host, expectedPort);
  } catch {
    return false;
  }
}

const SSE_DEBOUNCE_MS = 120;
const SSE_PING_MS = 25000;
const MAX_SSE_CLIENTS = 16;
const MAX_SSE_WATCHERS = 4;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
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
  if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId) || runId === '.' || runId.includes('..')) return null;
  for (const base of runsDirs) {
    const abs = resolve(base, runId);
    if (abs.startsWith(base.endsWith(sep) ? base : `${base}${sep}`) && isDir(abs)) return abs;
  }
  return null;
}

function resolveSseWatchDirs(params = {}) {
  const runsDirs = resolveSseRunsDirs();
  const targets = new Set(runsDirs.slice(0, 2));
  const runId = typeof params.runId === 'string' ? params.runId.trim() : '';
  const direct = resolveChildRunDir(runsDirs, runId);
  if (direct) targets.add(direct);
  else {
    const convId = (typeof params.convId === 'string' ? params.convId.trim() : '') || (runId.startsWith('chat_') || runId.startsWith('live_') ? runId.slice(5) : '');
    try {
      for (const r of convId ? resolveRunsForConversation(convId) : listRuns()) {
        const dir = resolveChildRunDir(runsDirs, String(r?.run_id || '').trim());
        if (dir) { targets.add(dir); break; }
      }
    } catch {}
  }
  return Array.from(targets).slice(0, MAX_SSE_WATCHERS);
}

function handleSseStream(req, res, params, method, activeStreams) {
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

  let closed = false, debounce = null, ping = null, pending = 'change';
  const watchers = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeStreams.delete(cleanup);
    if (debounce) { clearTimeout(debounce); debounce = null; }
    if (ping) { clearInterval(ping); ping = null; }
    for (const w of watchers.splice(0)) { try { w.close(); } catch {} }
    try { if (!res.writableEnded && !res.destroyed) res.end(); } catch {}
  };
  const send = (ev, data) => {
    if (closed || res.destroyed || res.writableEnded) return false;
    try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); return true; } catch { cleanup(); return false; }
  };

  activeStreams.add(cleanup);
  req.once('close', cleanup);
  req.once('aborted', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);
  if (req.destroyed || res.destroyed) { cleanup(); return; }
  try { res.write('retry: 3000\n'); } catch { cleanup(); return; }
  if (!send('ping', { ts: Date.now(), ok: true })) return;

  for (const dir of resolveSseWatchDirs(params)) {
    try {
      const w = watch(dir, { persistent: false }, (ev, file) => {
        if (closed) return;
        pending = typeof file === 'string' && file ? file : ev || 'change';
        if (debounce) return;
        debounce = setTimeout(() => { debounce = null; if (!closed) send('update', { ts: Date.now(), reason: pending }); }, SSE_DEBOUNCE_MS);
        debounce.unref?.();
      });
      w.on('error', () => { try { w.close(); } catch {} });
      watchers.push(w);
    } catch {}
  }
  ping = setInterval(() => { send('ping', { ts: Date.now() }); }, SSE_PING_MS);
  ping.unref?.();
}

async function runStandalone(port) {
  await ensureSqliteReady();
  const staticMap = buildStaticAssets(false);
  // Warm run index cache immediately on startup
  listRuns();
  const activeSseStreams = new Set();

  let boundPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 4389;
  const server = createServer((req, res) => {
    if (!isAllowedLocalHostHeader(req.headers?.host, boundPort)) {
      res.writeHead(400, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end('{"error":"invalid_host"}');
      return;
    }

    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end('{"error":"method_not_allowed"}');
      return;
    }

    const rawUrl = typeof req.url === 'string' && req.url.length > 0 ? req.url : '/';
    const rawPathPart = rawUrl.split('?')[0];
    const baseOrigin = `http://127.0.0.1:${boundPort || 4389}`;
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

    if (staticMap.has(url.pathname)) {
      const asset = staticMap.get(url.pathname);
      const ifNoneMatch = req.headers?.['if-none-match'];
      if (ifNoneMatch && asset.etag && String(ifNoneMatch).trim() === asset.etag) {
        res.writeHead(304, {
          ETag: asset.etag,
          'Cache-Control': asset.cache,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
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
      });
      res.end(method === 'HEAD' ? undefined : payload);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const fetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
      if (fetchSite === 'cross-site' || !isAllowedLocalOriginHeader(req.headers?.origin, boundPort)) {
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
      const params = {};
      for (const [k, v] of url.searchParams.entries()) params[k] = v;
      if (url.pathname === '/api/stream') {
        handleSseStream(req, res, params, method, activeSseStreams);
        return;
      }
      try {
        const out = handleApiRoute(url.pathname, params);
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

  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;

  const shutdown = () => {
    for (const fn of Array.from(activeSseStreams)) { try { fn(); } catch {} }
    closeSummariesDb();
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await new Promise((resolve) => {
    server.listen(boundPort, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object' && addr.port) {
        boundPort = addr.port;
      }
      console.log(`[foxswarm] standalone listening on http://127.0.0.1:${boundPort}`);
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
          },
        })
    );
  }

  for (const route of ['/api/health', '/api/prefs', '/api/runs', '/api/run', '/api/chat', '/api/artifact']) {
    app.api(
      route,
      (data) => {
        try {
          const out = handleApiRoute(route, data || {}, app.config?.conversationId || '');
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

  await app.run();
}

const isStandalone = process.argv.includes('--standalone');
if (isStandalone) {
  const portIdx = process.argv.indexOf('--port');
  const parsedPort = portIdx !== -1 && process.argv[portIdx + 1] ? Number(process.argv[portIdx + 1]) : 4389;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4389;
  runStandalone(port).catch((err) => {
    console.error('[foxswarm] fatal standalone error:', err);
    process.exit(1);
  });
} else {
  runAntigravitySidecar().catch((err) => {
    console.error('[foxswarm] fatal sidecar error:', err);
    process.exit(1);
  });
}
