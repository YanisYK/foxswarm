/**
 * FoxSwarm - Instant Dual-Transport Runtime Bridge.
 *
 * - Sidecar mode: detects `window.sidecar` synchronously (0 ms latency, ZERO MCP timeout),
 *   uses `window.sidecar.fetch`, and exposes native `window.sidecar.ui.toggleConversation(convId)`
 *   so clicking any sub-agent opens its real Antigravity conversation just like Swarm.
 * - MCP App mode (Left Sidebar Full-Screen / SEP-1865 iframe): connects via `@modelcontextprotocol/ext-apps`.
 */

import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

function extractToolPayload(result) {
  if (!result || typeof result !== 'object') return null;
  const textPart = Array.isArray(result.content)
    ? result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
    : null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    if (result.isError) {
      return {
        ok: false,
        ...(textPart?.text ? { message: textPart.text } : {}),
        ...result.structuredContent,
      };
    }
    return result.structuredContent;
  }
  if (result.isError) {
    return { ok: false, error: textPart?.text || 'mcp_tool_error', message: textPart?.text || 'MCP tool error' };
  }
  if (textPart) {
    try {
      const parsed = JSON.parse(textPart.text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

const MCP_TOOL_TIMEOUT_MS = 15000;
const CONV_ID_RE = /^[0-9a-f-]{8,64}$/i;
const MAX_CACHED_RUN_SNAPSHOTS = 12;
const UNSAFE_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeMediaUrl(url, kind = 'any') {
  if (typeof url !== 'string') return false;
  const raw = url.trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return false;
  const k = String(kind || 'any').toLowerCase();
  if (/^(?:https?:|\/\/|javascript:|vbscript:|file:|ftp:|blob:)/i.test(raw)) {
    return false;
  }
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || raw.includes('\\') || raw.includes('..')) return false;
    if (/^\/api\/artifact(?:\?|$)/i.test(raw)) return true;
    if (/^\/mascots\/[a-z0-9._-]+(?:\?[^\s#]*)?$/i.test(raw)) {
      if (k === 'image') return /\.(?:webp|png|jpe?g|gif|avif)(?:\?|$)/i.test(raw);
      if (k === 'video') return /\.(?:webm|mp4)(?:\?|$)/i.test(raw);
      return /\.(?:webp|png|jpe?g|gif|avif|webm|mp4)(?:\?|$)/i.test(raw);
    }
    return false;
  }
  if (/^data:/i.test(raw)) {
    if (/^data:image\/svg\+xml/i.test(raw)) return false;
    const imgRe = /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif);base64,[a-z0-9+/=\s]+$/i;
    const vidRe = /^data:video\/(?:mp4|webm|quicktime|ogg);base64,[a-z0-9+/=\s]+$/i;
    if (k === 'image') return imgRe.test(raw);
    if (k === 'video') return vidRe.test(raw);
    return imgRe.test(raw) || vidRe.test(raw);
  }
  return false;
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
}

function cloneSnapshotValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => (item === undefined ? null : cloneSnapshotValue(item)));
  }
  const out = {};
  for (const k of Object.keys(val)) {
    if (UNSAFE_PATCH_KEYS.has(k)) continue;
    const v = val[k];
    if (v !== undefined) out[k] = cloneSnapshotValue(v);
  }
  return out;
}

function applySnapshotDelta(baseSnap, deltaPayload) {
  if (!isPlainObject(baseSnap) || !isPlainObject(deltaPayload)) return null;
  if (deltaPayload.delta !== true) return null;
  if (typeof deltaPayload.base_etag !== 'string' || !deltaPayload.base_etag) return null;
  if (typeof deltaPayload.etag !== 'string' || !deltaPayload.etag) return null;
  if (typeof baseSnap.etag !== 'string' || baseSnap.etag !== deltaPayload.base_etag) return null;
  const patch = deltaPayload.patch;
  if (!isPlainObject(patch)) return null;

  const out = cloneSnapshotValue(baseSnap);

  if (patch.unset !== undefined) {
    if (!Array.isArray(patch.unset)) return null;
    for (const k of patch.unset) {
      if (typeof k !== 'string' || !k || UNSAFE_PATCH_KEYS.has(k)) return null;
      delete out[k];
    }
  }
  if (patch.set !== undefined) {
    if (!isPlainObject(patch.set)) return null;
    for (const k of Object.keys(patch.set)) {
      if (UNSAFE_PATCH_KEYS.has(k)) return null;
      const v = patch.set[k];
      if (v === undefined) delete out[k];
      else out[k] = cloneSnapshotValue(v);
    }
  }
  if (patch.agents !== undefined) {
    if (!isPlainObject(patch.agents)) return null;
    const baseAgents = Array.isArray(out.agents) ? out.agents : [];
    const byId = new Map();
    for (const ag of baseAgents) {
      if (isPlainObject(ag) && typeof ag.id === 'string' && ag.id) byId.set(ag.id, ag);
    }
    if (patch.agents.remove !== undefined) {
      if (!Array.isArray(patch.agents.remove)) return null;
      for (const id of patch.agents.remove) {
        if (typeof id !== 'string' || !id) return null;
        byId.delete(id);
      }
    }
    if (patch.agents.upsert !== undefined) {
      if (!Array.isArray(patch.agents.upsert)) return null;
      for (const row of patch.agents.upsert) {
        if (!isPlainObject(row) || typeof row.id !== 'string' || !row.id) return null;
        byId.set(row.id, cloneSnapshotValue(row));
      }
    }
    const nextAgents = [];
    const seen = new Set();
    if (patch.agents.order !== undefined) {
      if (!Array.isArray(patch.agents.order)) return null;
      for (const id of patch.agents.order) {
        if (typeof id !== 'string' || !id || seen.has(id) || !byId.has(id)) return null;
        seen.add(id);
        nextAgents.push(byId.get(id));
      }
    } else {
      for (const orig of baseAgents) {
        const id = orig?.id;
        if (typeof id === 'string' && id && !seen.has(id) && byId.has(id)) {
          seen.add(id);
          nextAgents.push(byId.get(id));
        }
      }
      if (Array.isArray(patch.agents.upsert)) {
        for (const row of patch.agents.upsert) {
          if (row && typeof row.id === 'string' && !seen.has(row.id) && byId.has(row.id)) {
            seen.add(row.id);
            nextAgents.push(byId.get(row.id));
          }
        }
      }
    }
    out.agents = nextAgents;
  }

  out.etag = deltaPayload.etag;
  return out;
}

function createBridge() {
  let mode = 'http';
  let mcpApp = null;
  let hostCapabilities = null;
  let onExternalRunSelected = null;
  let onTeardownCallback = null;
  let initPromise = null;
  let pagehideBound = false;
  const activeSseUnsubs = new Set();
  const runSnapshotCache = new Map();

  function getCachedRun(runId) {
    if (!runId || !runSnapshotCache.has(runId)) return null;
    const entry = runSnapshotCache.get(runId);
    runSnapshotCache.delete(runId);
    runSnapshotCache.set(runId, entry);
    return entry;
  }

  function setCachedRun(runId, snap) {
    if (!runId || !isPlainObject(snap)) return;
    const etag = typeof snap.etag === 'string' && snap.etag ? snap.etag : '';
    if (!etag) {
      runSnapshotCache.delete(runId);
      return;
    }
    if (runSnapshotCache.has(runId)) runSnapshotCache.delete(runId);
    runSnapshotCache.set(runId, { etag, snap: cloneSnapshotValue(snap) });
    while (runSnapshotCache.size > MAX_CACHED_RUN_SNAPSHOTS) {
      runSnapshotCache.delete(runSnapshotCache.keys().next().value);
    }
  }

  const getHttpFetch = () =>
    window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;

  function canCallServerTools() {
    if (mode !== 'mcp-app' || !mcpApp) return false;
    if (hostCapabilities && !hostCapabilities.serverTools) return false;
    return true;
  }

  async function callMcpTool(name, args, timeoutMs = MCP_TOOL_TIMEOUT_MS) {
    if (!canCallServerTools()) return null;
    const appRef = mcpApp;
    let timer = null;
    const callPromise = appRef.callServerTool({ name, arguments: args });
    callPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`mcp_tool_timeout:${name}`)), timeoutMs);
    });
    try {
      return await Promise.race([callPromise, timeoutPromise]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  function applyMcpHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    try {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
    } catch {}
    try {
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    } catch {}
    try {
      if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
    } catch {}
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const insets = ctx.safeAreaInsets;
      if (insets && typeof insets === 'object') {
        const rootStyle = document.documentElement?.style;
        if (rootStyle) {
          for (const side of ['top', 'right', 'bottom', 'left']) {
            const val = Number(insets[side]);
            if (Number.isFinite(val) && val >= 0) {
              rootStyle.setProperty(`--safe-area-inset-${side}`, `${val}px`);
            }
          }
        }
      }
      if (ctx.theme === 'light' || ctx.theme === 'dark') {
        window.__ARENA_HOST_THEME__ = ctx.theme;
        document.documentElement.setAttribute('data-theme', ctx.theme);
      }
      if (typeof window.__ARENA_SYNC_THEME__ === 'function') {
        window.__ARENA_SYNC_THEME__();
      }
    }
  }

  async function init(callbacks = {}) {
    onExternalRunSelected = callbacks.onRunSelected || null;
    onTeardownCallback = typeof callbacks.onTeardown === 'function' ? callbacks.onTeardown : null;

    if (mode === 'mcp-app' && mcpApp) {
      return { mode: 'mcp-app', hostCapabilities };
    }
    if (initPromise) {
      return initPromise;
    }

    // Instant path 1: Antigravity Sidecar runtime already injected via /preload.js (0 ms!)
    if (typeof window !== 'undefined' && window.sidecar) {
      mode = 'http';
      return { mode: 'http' };
    }

    // Detect bundled MCP App or non-sidecar SEP-1865 iframe BEFORE http:/https: short-circuit
    const isBundledMcpApp =
      typeof window !== 'undefined' && Boolean(window.ARENA_MASCOTS) && !window.sidecar;
    let isNonSidecarIframe = false;
    if (typeof window !== 'undefined' && !window.sidecar) {
      try {
        isNonSidecarIframe = Boolean(window.parent) && window.parent !== window;
      } catch {
        isNonSidecarIframe = true;
      }
    }

    // Instant path 2: Local standalone HTTP server (0 ms!)
    const isHttpOrigin =
      typeof window !== 'undefined' &&
      (window.location?.protocol === 'http:' || window.location?.protocol === 'https:');
    if (isHttpOrigin && !isBundledMcpApp && !isNonSidecarIframe) {
      mode = 'http';
      return { mode: 'http' };
    }

    // Path 3: Antigravity / SEP-1865 MCP App iframe (postMessage)
    initPromise = (async () => {
      let app = null;
      try {
        app = new App({ name: 'FoxSwarm', version: '1.3.0' }, {});

        app.onhostcontextchanged = (ctx) => {
          applyMcpHostContext(ctx);
        };

        app.ontoolinput = (params) => {
          const rawRunId = params?.arguments?.runId;
          if (typeof rawRunId === 'string' && rawRunId.trim() && typeof onExternalRunSelected === 'function') {
            onExternalRunSelected(rawRunId.trim(), { run_id: rawRunId.trim(), explicit: true });
          }
        };

        app.ontoolresult = (result) => {
          const payload = extractToolPayload(result);
          if (payload?.run_id && typeof onExternalRunSelected === 'function') {
            onExternalRunSelected(payload.run_id, payload);
          }
        };

        app.ontoolcancelled = () => {};

        app.onteardown = async () => {
          for (const fn of Array.from(activeSseUnsubs)) { try { fn(); } catch {} }
          activeSseUnsubs.clear();
          runSnapshotCache.clear();
          try {
            if (typeof onTeardownCallback === 'function') {
              await onTeardownCallback();
            }
          } catch {
            // Ensure host unmount always receives a clean teardown result
          }
          mcpApp = null;
          hostCapabilities = null;
          initPromise = null;
          mode = 'offline';
          return {};
        };

        let connectTimer = null;
        const connectPromise = app.connect();
        connectPromise.catch(() => {});
        const timeoutPromise = new Promise((_, reject) => {
          connectTimer = setTimeout(() => reject(new Error('mcp_connect_timeout')), 5000);
        });
        try {
          await Promise.race([connectPromise, timeoutPromise]);
        } finally {
          if (connectTimer !== null) clearTimeout(connectTimer);
        }

        hostCapabilities = app.getHostCapabilities?.() || null;
        applyMcpHostContext(app.getHostContext?.());

        mcpApp = app;
        mode = 'mcp-app';
        return { mode: 'mcp-app', hostCapabilities };
      } catch {
        try {
          app?.close?.();
        } catch {}
        mcpApp = null;
        hostCapabilities = null;
        mode = 'offline';
        return { mode };
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  }

  async function listRuns(opts = {}) {
    const hasSidecar = typeof window !== 'undefined' && Boolean(window.sidecar);
    const convId =
      opts && Object.prototype.hasOwnProperty.call(opts, 'convId')
        ? String(opts.convId || '')
        : hasSidecar
          ? String(window.sidecar.conversationId || '')
          : '';
    const strict = Boolean(opts?.strict);
    if (mode === 'offline') return [];
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return [];
      const res = await callMcpTool('foxswarm_list_runs', { convId, strict });
      const data = extractToolPayload(res);
      if (typeof window !== 'undefined') {
        window.__ARENA_CHAT_TITLE__ = data?.chatTitle || '';
        if (data?.uiPrefs) {
          window.__ARENA_UI_PREFS__ = data.uiPrefs;
        }
      }
      return data?.runs || [];
    }
    const p = new URLSearchParams();
    if (strict) {
      p.set('strict', '1');
      p.set('convId', convId);
    } else if (convId) {
      p.set('convId', convId);
    }
    const url = p.toString() ? `/api/runs?${p.toString()}` : '/api/runs';
    const r = await getHttpFetch()(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (typeof window !== 'undefined') {
      window.__ARENA_CHAT_TITLE__ = data.chatTitle || '';
      if (data.uiPrefs) window.__ARENA_UI_PREFS__ = data.uiPrefs;
    }
    return data.runs || [];
  }

  async function getRun(runId, opts = {}) {
    const safeRunId = String(runId || '');
    const normOpts = typeof opts === 'string' ? { etag: opts } : opts && typeof opts === 'object' ? opts : {};
    if (mode === 'offline') return null;
    if (mode === 'mcp-app' && !canCallServerTools()) return null;

    const cached = getCachedRun(safeRunId);
    const hasDemoStep =
      normOpts.demoStep !== undefined &&
      normOpts.demoStep !== null &&
      normOpts.demoStep !== '' &&
      Number.isFinite(Number(normOpts.demoStep));
    const demoStepNum = hasDemoStep ? Number(normOpts.demoStep) : null;

    const fetchPayload = async (useSinceEtag, useEtag) => {
      if (mode === 'mcp-app') {
        const mcpArgs = { runId: safeRunId };
        if (useEtag && normOpts.etag) mcpArgs.etag = String(normOpts.etag);
        if (useSinceEtag && cached?.etag && !normOpts.noDelta) mcpArgs.sinceEtag = cached.etag;
        if (hasDemoStep) mcpArgs.demoStep = demoStepNum;
        const res = await callMcpTool('foxswarm_get_run', mcpArgs);
        const data = extractToolPayload(res);
        if (res?.isError) {
          if (data?.error === 'not_found' || data?.status === 404) {
            runSnapshotCache.delete(safeRunId);
          }
          throw new Error(data?.message || data?.error || 'mcp_tool_error');
        }
        return data;
      }
      const qs = new URLSearchParams({ runId: safeRunId });
      if (useEtag && normOpts.etag) qs.set('etag', String(normOpts.etag));
      if (useSinceEtag && cached?.etag && !normOpts.noDelta) qs.set('sinceEtag', cached.etag);
      if (hasDemoStep) qs.set('demoStep', String(demoStepNum));
      const r = await getHttpFetch()(`/api/run?${qs.toString()}`, { cache: 'no-store' });
      if (!r.ok) {
        if (r.status === 404) runSnapshotCache.delete(safeRunId);
        throw new Error(`HTTP ${r.status}`);
      }
      return await r.json();
    };

    const payload = await fetchPayload(true, true);
    if (!payload || typeof payload !== 'object') return payload;
    if (payload.unchanged === true) {
      if (!normOpts.etag && cached?.snap) return cloneSnapshotValue(cached.snap);
      return payload;
    }
    if (payload.delta === true) {
      const merged = cached?.snap ? applySnapshotDelta(cached.snap, payload) : null;
      if (merged) {
        setCachedRun(safeRunId, merged);
        return merged;
      }
      runSnapshotCache.delete(safeRunId);
      const fullPayload = await fetchPayload(false, false);
      if (isPlainObject(fullPayload) && fullPayload.delta !== true && fullPayload.unchanged !== true) {
        setCachedRun(safeRunId, fullPayload);
      }
      return fullPayload;
    }
    setCachedRun(safeRunId, payload);
    return payload;
  }

  async function getChat(runId, agentId, convId) {
    const safeRunId = String(runId || '');
    const safeAgentId = String(agentId || '');
    const safeConvId = String(convId || '');
    if (mode === 'offline') return { events: [] };
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return { events: [] };
      const res = await callMcpTool('foxswarm_get_chat', {
        runId: safeRunId,
        agentId: safeAgentId,
        convId: safeConvId,
      });
      const data = extractToolPayload(res);
      return data && Array.isArray(data.events) ? data : { events: [], ...(data?.error ? { error: data.error } : {}) };
    }
    const qs = new URLSearchParams({ runId: safeRunId, agentId: safeAgentId, convId: safeConvId });
    const r = await getHttpFetch()(`/api/chat?${qs.toString()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  }

  async function getArtifactUrl(runId, artifactId) {
    const safeRunId = String(runId || '');
    const safeArtifactId = String(artifactId || '');
    if (!safeRunId || !safeArtifactId || mode === 'offline') return '';
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return '';
      try {
        const res = await callMcpTool('foxswarm_get_artifact', {
          runId: safeRunId,
          artifactId: safeArtifactId,
        });
        const data = extractToolPayload(res);
        if (data?.stream_only) return '';
        const rawUri = String(data?.dataUri || '').trim();
        return isSafeMediaUrl(rawUri, 'any') ? rawUri : '';
      } catch {
        return '';
      }
    }
    const qs = new URLSearchParams({ runId: safeRunId, artifactId: safeArtifactId });
    return `/api/artifact?${qs.toString()}`;
  }

  async function getArtifactInfo(runId, artifactId) {
    const safeRunId = String(runId || '');
    const safeArtifactId = String(artifactId || '');
    if (!safeRunId || !safeArtifactId || mode === 'offline') {
      return { url: '', stream_only: false, name: '', mime: '' };
    }
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return { url: '', stream_only: false, name: '', mime: '' };
      try {
        const res = await callMcpTool('foxswarm_get_artifact', {
          runId: safeRunId,
          artifactId: safeArtifactId,
        });
        const data = extractToolPayload(res);
        if (data?.stream_only) {
          return {
            url: '',
            stream_only: true,
            name: String(data.name || data.filename || ''),
            mime: String(data.mime || ''),
          };
        }
        const rawUri = String(data?.dataUri || '').trim();
        const safeUri = isSafeMediaUrl(rawUri, 'any') ? rawUri : '';
        const blockedUnsafe = Boolean(rawUri && !safeUri);
        return {
          url: safeUri,
          stream_only: false,
          name: String(data?.name || data?.filename || ''),
          mime: String(data?.mime || ''),
          ...(data?.error ? { error: String(data.error) } : blockedUnsafe ? { error: 'unsafe_media_url' } : {}),
          ...(Number.isFinite(Number(data?.size)) ? { size: Number(data.size) } : {}),
          ...(Number.isFinite(Number(data?.maxBytes)) ? { maxBytes: Number(data.maxBytes) } : {}),
        };
      } catch {
        return { url: '', stream_only: false, name: '', mime: '' };
      }
    }
    const qs = new URLSearchParams({ runId: safeRunId, artifactId: safeArtifactId });
    return {
      url: `/api/artifact?${qs.toString()}`,
      stream_only: false,
      name: '',
      mime: '',
    };
  }

  async function sendJuryNote(runIdOrPayload, maybePayload = null) {
    const isObjFirst = Boolean(runIdOrPayload && typeof runIdOrPayload === 'object');
    const src = isObjFirst
      ? runIdOrPayload
      : maybePayload && typeof maybePayload === 'object'
        ? maybePayload
        : { text: typeof maybePayload === 'string' ? maybePayload : '' };
    const safeRunId = String(isObjFirst ? src.runId : runIdOrPayload || '').trim();
    if (mode === 'offline' || !safeRunId) {
      return { ok: false, error: mode === 'offline' ? 'offline' : 'invalid_run_id' };
    }
    const body = {
      runId: safeRunId,
      text: typeof src.text === 'string' ? src.text : '',
    };
    if (typeof src.timecode === 'string' && src.timecode.trim()) {
      body.timecode = src.timecode.trim();
    }
    if (Array.isArray(src.attachments) && src.attachments.length > 0) {
      body.attachments = src.attachments.map((att) => ({
        name: String(att?.name || 'attachment'),
        mime: String(att?.mime || ''),
        dataBase64: String(att?.dataBase64 || att?.data_base64 || ''),
      }));
    }
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return { ok: false, error: 'mcp_unavailable' };
      try {
        const res = await callMcpTool('foxswarm_send_jury_note', body, 30000);
        return extractToolPayload(res) || { ok: false, error: 'mcp_tool_error' };
      } catch (err) {
        return { ok: false, error: String(err?.message || 'mcp_tool_error') };
      }
    }
    try {
      const r = await getHttpFetch()('/api/jury-note', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-FoxSwarm-CSRF': '1',
        },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      let data = null;
      try { data = await r.json(); } catch {}
      if (!r.ok) {
        return data && typeof data === 'object'
          ? { ok: false, status: r.status, ...data }
          : { ok: false, status: r.status, error: `http_${r.status}` };
      }
      return data && typeof data === 'object' ? data : { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || 'network_error') };
    }
  }

  async function deleteJuryNote(runIdOrPayload, maybeNoteId = '') {
    const isObjFirst = Boolean(runIdOrPayload && typeof runIdOrPayload === 'object');
    const safeRunId = String(isObjFirst ? runIdOrPayload.runId : runIdOrPayload || '').trim();
    const safeNoteId = String(
      isObjFirst ? runIdOrPayload.noteId || runIdOrPayload.id : maybeNoteId || ''
    ).trim();
    if (mode === 'offline' || !safeRunId || !safeNoteId) {
      return { ok: false, error: mode === 'offline' ? 'offline' : 'invalid_args' };
    }
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return { ok: false, error: 'mcp_unavailable' };
      try {
        const res = await callMcpTool('foxswarm_delete_jury_note', {
          runId: safeRunId,
          noteId: safeNoteId,
        });
        return extractToolPayload(res) || { ok: false, error: 'mcp_tool_error' };
      } catch (err) {
        return { ok: false, error: String(err?.message || 'mcp_tool_error') };
      }
    }
    const qs = new URLSearchParams({ runId: safeRunId, noteId: safeNoteId });
    const reqInit = {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'X-FoxSwarm-CSRF': '1',
      },
      body: JSON.stringify({ runId: safeRunId, noteId: safeNoteId }),
      cache: 'no-store',
    };
    try {
      let r = await getHttpFetch()(`/api/jury-note?${qs.toString()}`, reqInit);
      if (r.status === 405 || r.status === 501) {
        r = await getHttpFetch()('/api/jury-note/delete', {
          ...reqInit,
          method: 'POST',
        });
      }
      let data = null;
      try { data = await r.json(); } catch {}
      if (!r.ok) {
        return data && typeof data === 'object'
          ? { ok: false, status: r.status, ...data }
          : { ok: false, status: r.status, error: `http_${r.status}` };
      }
      return data && typeof data === 'object' ? data : { ok: true, deleted: true, id: safeNoteId };
    } catch (err) {
      return { ok: false, error: String(err?.message || 'network_error') };
    }
  }

  async function getPrefs() {
    if (mode === 'offline') return null;
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return null;
      try {
        const res = await callMcpTool('foxswarm_prefs', {});
        return extractToolPayload(res)?.prefs || null;
      } catch {
        return null;
      }
    }
    try {
      const r = await getHttpFetch()('/api/prefs', { cache: 'no-store' });
      if (!r.ok) return null;
      const data = await r.json();
      return data?.prefs || null;
    } catch {
      return null;
    }
  }

  async function setPrefs(patch = {}) {
    if (mode === 'offline') return null;
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return null;
      try {
        const res = await callMcpTool('foxswarm_prefs', patch);
        return extractToolPayload(res)?.prefs || null;
      } catch {
        return null;
      }
    }
    const body = {};
    if (typeof patch.showSubagents === 'boolean') body.showSubagents = patch.showSubagents;
    if (typeof patch.focusMode === 'boolean') body.focusMode = patch.focusMode;
    if (typeof patch.hideInactive === 'boolean') body.hideInactive = patch.hideInactive;
    if (patch.graphView === 'steps' || patch.graphView === 'network') body.graphView = patch.graphView;
    try {
      const r = await getHttpFetch()('/api/prefs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-FoxSwarm-CSRF': '1',
        },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      if (!r.ok) return null;
      const data = await r.json();
      return data?.prefs || null;
    } catch {
      return null;
    }
  }

  function canOpenNativeConversation() {
    return Boolean(typeof window !== 'undefined' && window.sidecar?.ui?.toggleConversation);
  }

  function openNativeConversation(convId) {
    if (typeof convId !== 'string') return false;
    const trimmed = convId.trim();
    if (!trimmed || !CONV_ID_RE.test(trimmed) || !canOpenNativeConversation()) return false;
    try {
      window.sidecar.ui.toggleConversation(trimmed);
      return true;
    } catch {
      return false;
    }
  }

  function subscribe(opts = {}, onEvent) {
    const cb = typeof opts === 'function' ? opts : onEvent;
    const o = typeof opts === 'function' ? {} : opts || {};
    if (
      mode !== 'http' ||
      (typeof window !== 'undefined' && Boolean(window.sidecar)) ||
      typeof EventSource !== 'function' ||
      typeof cb !== 'function'
    ) {
      return () => {};
    }
    const qs = new URLSearchParams();
    if (o.runId) qs.set('runId', String(o.runId).trim());
    if (o.convId) qs.set('convId', String(o.convId).trim());
    let es = null, disposed = false, opened = false, errs = 0;
    const emit = (ev) => { if (!disposed) try { cb(ev); } catch {} };
    try { es = new EventSource(qs.toString() ? `/api/stream?${qs}` : '/api/stream'); }
    catch (error) { emit({ type: 'error', closed: true, error }); return () => {}; }
    const onMsg = (e) => {
      opened = true; errs = 0;
      const t = e.type === 'message' ? 'update' : e.type;
      let data = {};
      if (t !== 'open' && e?.data) { try { data = JSON.parse(e.data); } catch { data = { raw: e.data }; } }
      emit(t === 'open' ? { type: 'open' } : { type: t, data });
    };
    const onErr = () => {
      if (disposed) return;
      const closed = es.readyState === 2 || (!opened && ++errs >= 3);
      emit({ type: 'error', closed });
      if (closed) unsubscribe();
    };
    const evs = ['open', 'ping', 'update', 'message'];
    function unsubscribe() {
      if (disposed) return;
      disposed = true;
      activeSseUnsubs.delete(unsubscribe);
      if (!es) return;
      for (const k of evs) try { es.removeEventListener(k, onMsg); } catch {}
      try { es.removeEventListener('error', onErr); es.close(); } catch {}
      es = null;
    }
    for (const k of evs) es.addEventListener(k, onMsg);
    es.addEventListener('error', onErr);
    activeSseUnsubs.add(unsubscribe);
    if (!pagehideBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      pagehideBound = true;
      window.addEventListener('pagehide', () => {
        for (const fn of Array.from(activeSseUnsubs)) { try { fn(); } catch {} }
        activeSseUnsubs.clear();
      });
    }
    return unsubscribe;
  }

  return {
    init,
    listRuns,
    getRun,
    getChat,
    getArtifactUrl,
    getArtifactInfo,
    sendJuryNote,
    deleteJuryNote,
    getPrefs,
    setPrefs,
    subscribe,
    canOpenNativeConversation,
    openNativeConversation,
    getMode: () => mode,
    getHostCapabilities: () => hostCapabilities,
    canCallServerTools,
    isSafeMediaUrl,
  };
}

if (typeof window !== 'undefined') {
  window.ArenaBridge = createBridge();
}
