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
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const textPart = Array.isArray(result.content)
    ? result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
    : null;
  if (result.isError) {
    return { error: textPart?.text || 'mcp_tool_error' };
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

function createBridge() {
  let mode = 'http';
  let mcpApp = null;
  let hostCapabilities = null;
  let onExternalRunSelected = null;
  let onTeardownCallback = null;
  const activeSseUnsubs = new Set();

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
    let app = null;
    try {
      app = new App({ name: 'FoxSwarm', version: '1.1.0' }, {});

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
        try {
          if (typeof onTeardownCallback === 'function') {
            await onTeardownCallback();
          }
        } catch {
          // Ensure host unmount always receives a clean teardown result
        }
        mcpApp = null;
        hostCapabilities = null;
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
    }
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
    if (mode === 'offline') return null;
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return null;
      const mcpArgs = { runId: safeRunId };
      if (opts.etag) mcpArgs.etag = String(opts.etag);
      if (opts.demoStep !== undefined && opts.demoStep !== null && opts.demoStep !== '') {
        const parsedStep = Number(opts.demoStep);
        if (Number.isFinite(parsedStep)) mcpArgs.demoStep = parsedStep;
      }
      const res = await callMcpTool('foxswarm_get_run', mcpArgs);
      return extractToolPayload(res);
    }
    const qs = new URLSearchParams({ runId: safeRunId });
    if (opts.etag) qs.set('etag', String(opts.etag));
    if (opts.demoStep !== undefined && opts.demoStep !== null && opts.demoStep !== '') {
      const parsedStep = Number(opts.demoStep);
      if (Number.isFinite(parsedStep)) qs.set('demoStep', String(parsedStep));
    }
    const r = await getHttpFetch()(`/api/run?${qs.toString()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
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
      return extractToolPayload(res) || { events: [] };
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
        return data?.dataUri || '';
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
        return {
          url: String(data?.dataUri || ''),
          stream_only: false,
          name: String(data?.name || data?.filename || ''),
          mime: String(data?.mime || ''),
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
    try {
      data = await r.json();
    } catch {}
    if (!r.ok) {
      return data && typeof data === 'object'
        ? { ok: false, status: r.status, ...data }
        : { ok: false, status: r.status, error: `http_${r.status}` };
    }
    return data && typeof data === 'object' ? data : { ok: true };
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
    let r = await getHttpFetch()(`/api/jury-note?${qs.toString()}`, reqInit);
    if (r.status === 405) {
      r = await getHttpFetch()('/api/jury-note/delete', {
        ...reqInit,
        method: 'POST',
      });
    }
    let data = null;
    try {
      data = await r.json();
    } catch {}
    if (!r.ok) {
      return data && typeof data === 'object'
        ? { ok: false, status: r.status, ...data }
        : { ok: false, status: r.status, error: `http_${r.status}` };
    }
    return data && typeof data === 'object' ? data : { ok: true, deleted: true, id: safeNoteId };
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
    const r = await getHttpFetch()('/api/prefs', { cache: 'no-store' });
    if (!r.ok) return null;
    const data = await r.json();
    return data?.prefs || null;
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
    const p = new URLSearchParams();
    if (typeof patch.showSubagents === 'boolean') p.set('showSubagents', patch.showSubagents ? '1' : '0');
    if (typeof patch.focusMode === 'boolean') p.set('focusMode', patch.focusMode ? '1' : '0');
    if (typeof patch.hideInactive === 'boolean') p.set('hideInactive', patch.hideInactive ? '1' : '0');
    if (patch.graphView === 'steps' || patch.graphView === 'network') p.set('graphView', patch.graphView);
    const r = await getHttpFetch()(`/api/prefs?${p.toString()}`, { cache: 'no-store' });
    if (!r.ok) return null;
    const data = await r.json();
    return data?.prefs || null;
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
    if (mode !== 'http' || typeof EventSource !== 'function' || typeof cb !== 'function') return () => {};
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
  };
}

if (typeof window !== 'undefined') {
  window.ArenaBridge = createBridge();
}
