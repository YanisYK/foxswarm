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

function createBridge() {
  let mode = 'http';
  let mcpApp = null;
  let hostCapabilities = null;
  let onExternalRunSelected = null;
  let onTeardownCallback = null;

  const getHttpFetch = () =>
    window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;

  function canCallServerTools() {
    if (mode !== 'mcp-app' || !mcpApp) return false;
    if (hostCapabilities && !hostCapabilities.serverTools) return false;
    return true;
  }

  function applyMcpHostContext(ctx) {
    if (!ctx) return;
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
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
    try {
      const app = new App({ name: 'FoxSwarm', version: '1.0.0' }, {});

      app.onhostcontextchanged = (ctx) => {
        applyMcpHostContext(ctx);
      };

      app.ontoolresult = (result) => {
        const payload = extractToolPayload(result);
        if (payload?.run_id && typeof onExternalRunSelected === 'function') {
          onExternalRunSelected(payload.run_id, payload);
        }
      };

      app.onteardown = async () => {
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
      const res = await mcpApp.callServerTool({
        name: 'foxswarm_list_runs',
        arguments: { convId, strict },
      });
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
    if (mode === 'offline') return null;
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return null;
      const mcpArgs = { runId };
      if (opts.etag) mcpArgs.etag = opts.etag;
      if (opts.demoStep !== undefined && opts.demoStep !== null && opts.demoStep !== '') {
        mcpArgs.demoStep = Number(opts.demoStep);
      }
      const res = await mcpApp.callServerTool({
        name: 'foxswarm_get_run',
        arguments: mcpArgs,
      });
      return extractToolPayload(res);
    }
    const qs = new URLSearchParams({ runId });
    if (opts.etag) qs.set('etag', opts.etag);
    if (opts.demoStep !== undefined && opts.demoStep !== null && opts.demoStep !== '') {
      qs.set('demoStep', String(opts.demoStep));
    }
    const r = await getHttpFetch()(`/api/run?${qs.toString()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  }

  async function getChat(runId, agentId, convId) {
    if (mode === 'offline') return { events: [] };
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return { events: [] };
      const res = await mcpApp.callServerTool({
        name: 'foxswarm_get_chat',
        arguments: { runId, agentId: agentId || '', convId: convId || '' },
      });
      return extractToolPayload(res);
    }
    const qs = new URLSearchParams({ runId, agentId: agentId || '', convId: convId || '' });
    const r = await getHttpFetch()(`/api/chat?${qs.toString()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  }

  async function getArtifactUrl(runId, artifactId) {
    if (mode === 'offline') return '';
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return '';
      const res = await mcpApp.callServerTool({
        name: 'foxswarm_get_artifact',
        arguments: { runId, artifactId },
      });
      const data = extractToolPayload(res);
      return data?.dataUri || '';
    }
    const qs = new URLSearchParams({ runId, artifactId });
    return `/api/artifact?${qs.toString()}`;
  }

  async function getPrefs() {
    if (mode === 'offline') return null;
    if (mode === 'mcp-app') {
      if (!canCallServerTools()) return null;
      const res = await mcpApp.callServerTool({ name: 'foxswarm_prefs', arguments: {} });
      return extractToolPayload(res)?.prefs || null;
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
      const res = await mcpApp.callServerTool({ name: 'foxswarm_prefs', arguments: patch });
      return extractToolPayload(res)?.prefs || null;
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
    if (!convId || !canOpenNativeConversation()) return false;
    window.sidecar.ui.toggleConversation(convId);
    return true;
  }

  return {
    init,
    listRuns,
    getRun,
    getChat,
    getArtifactUrl,
    getPrefs,
    setPrefs,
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
