/**
 * FoxSwarm - Monochrome Apple / Swarm Native Controller.
 *
 * Key guarantees:
 * 1. STRICT per-conversation scoping: reads `window.sidecar.conversationId` (or `?conversationId=`)
 *    with `strict=1`. Chats with no FoxSwarm run show the calm sleeping golden Fox empty state
 *    and NEVER display agents from another conversation.
 * 2. Dedicated sleeping pixel-art sprites (`px_<key>_sleep.webp`) whenever an agent or judge
 *    is sleeping/inactive (zero artificial HTML "Zzz" overlay boxes!).
 * 3. Generously spaced Apple/Swarm sub-agents list + collapsible "Inactive" section.
 * 4. Option A Jury: clean 2-column quality card ("Output quality") with real evolution
 *    and 3 dynamic pillar bars (Engineering, Design, Polish) + chronological verdict timeline.
 * 5. Clean monochrome "Open chat" link opening the real Antigravity conversation.
 */
(function () {
  'use strict';

  const qs = new URLSearchParams(
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
      window.location.search
  );
  const forcedTheme = qs.get('theme');
  if (forcedTheme === 'light' || forcedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', forcedTheme);
  }

  let _themeCtx = null;
  let _themeBooted = false;
  let _applyingThemeClass = false;
  let _lastProbeColor = '';

  function externalRootClassKey() {
    const cls = document.documentElement.getAttribute('class') || '';
    return cls
      .split(/\s+/)
      .filter((c) => c && c !== 'is-kbd-nav' && c !== 'theme-switching')
      .sort()
      .join(' ');
  }

  let _lastExternalRootClasses = externalRootClassKey();

  function rgbFromCssColor(c) {
    if (!c || typeof c !== 'string') return null;
    try {
      if (!_themeCtx) {
        const cv = document.createElement('canvas');
        cv.width = 1;
        cv.height = 1;
        _themeCtx = cv.getContext('2d', { willReadFrequently: true });
      }
      if (_themeCtx) {
        _themeCtx.clearRect(0, 0, 1, 1);
        _themeCtx.fillStyle = '#000000';
        _themeCtx.fillStyle = c;
        _themeCtx.fillRect(0, 0, 1, 1);
        const d = _themeCtx.getImageData(0, 0, 1, 1).data;
        if (d[3] > 0) return [d[0] / 255, d[1] / 255, d[2] / 255];
      }
    } catch {
      // fallback to numeric parser below
    }
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return null;
    if (/^oklch|^oklab/i.test(c)) {
      const l = nums[0] > 1 ? nums[0] / 100 : nums[0];
      return [l, l, l];
    }
    const scale = c.startsWith('color(') ? 1 : 255;
    return nums.slice(0, 3).map((v) => v / scale);
  }

  function linearizeChannel(v) {
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  function applyResolvedTheme(nextTheme) {
    const root = document.documentElement;
    const prev = root.getAttribute('data-theme');
    if (prev === nextTheme) return;
    if (_themeBooted) {
      _applyingThemeClass = true;
      root.classList.add('theme-switching');
      root.setAttribute('data-theme', nextTheme);
      _applyingThemeClass = false;
      requestAnimationFrame(() => {
        _applyingThemeClass = true;
        root.classList.remove('theme-switching');
        _applyingThemeClass = false;
      });
    } else {
      root.setAttribute('data-theme', nextTheme);
    }
  }

  function syncHostTheme() {
    if (_applyingThemeClass) return;
    if (forcedTheme === 'light' || forcedTheme === 'dark') return;
    if (window.__ARENA_HOST_THEME__ === 'light' || window.__ARENA_HOST_THEME__ === 'dark') {
      applyResolvedTheme(window.__ARENA_HOST_THEME__);
      return;
    }
    const probe = document.createElement('span');
    probe.style.cssText =
      'position:absolute;visibility:hidden;color:var(--background, var(--color-background-primary, #111215))';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const curTheme = document.documentElement.getAttribute('data-theme');
    if (c && c === _lastProbeColor && (curTheme === 'light' || curTheme === 'dark')) {
      return;
    }
    _lastProbeColor = c || '';
    const rgb = rgbFromCssColor(c);
    if (!rgb) return;
    const lum =
      0.2126 * linearizeChannel(rgb[0]) +
      0.7152 * linearizeChannel(rgb[1]) +
      0.0722 * linearizeChannel(rgb[2]);
    applyResolvedTheme(lum > 0.179 ? 'light' : 'dark');
  }
  syncHostTheme();
  _themeBooted = true;
  window.__ARENA_SYNC_THEME__ = syncHostTheme;
  let _themeSyncTimer = 0;
  function scheduleHostThemeSync() {
    if (_themeSyncTimer) return;
    _themeSyncTimer = setTimeout(() => {
      _themeSyncTimer = 0;
      syncHostTheme();
    }, 50);
  }
  const themeObserver = new MutationObserver((mutations) => {
    let shouldSync = false;
    for (const m of mutations) {
      if (m.attributeName === 'style') {
        shouldSync = true;
        break;
      }
      if (m.attributeName === 'class') {
        const nextClasses = externalRootClassKey();
        if (nextClasses !== _lastExternalRootClasses) {
          _lastExternalRootClasses = nextClasses;
          shouldSync = true;
          break;
        }
      }
    }
    if (shouldSync) scheduleHostThemeSync();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });

  const $ = (id) => document.getElementById(id);

  function currentConversationId() {
    if (typeof window !== 'undefined' && window.sidecar && 'conversationId' in window.sidecar) {
      return String(window.sidecar.conversationId || '').trim();
    }
    const liveSearch =
      (typeof window !== 'undefined' &&
        typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
        window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
      (typeof window !== 'undefined' && window.location ? window.location.search : '');
    const liveQs = new URLSearchParams(liveSearch);
    return String(liveQs.get('conversationId') || qs.get('conversationId') || '').trim();
  }

  function isStrictConversationScope(cid) {
    if (state.explicitRunParam) return false;
    const inSidecarHost = typeof window !== 'undefined' && Boolean(window.sidecar);
    return inSidecarHost || Boolean(cid);
  }

  const VALID_MASCOT_KEYS = new Set([
    'directeur',
    'studios',
    'ancrage',
    'codeur',
    'designer',
    'visuel_ab',
    'fusionneur',
    'juge_tech',
    'juge_mondial',
    'juge_design',
    'avocat_diable',
    'repos',
  ]);

  function safeMascotKey(key) {
    const raw = typeof key === 'string' ? key.trim() : '';
    return VALID_MASCOT_KEYS.has(raw) ? raw : 'directeur';
  }

  function mascotSrc(key, sleeping = false) {
    const safeKey = safeMascotKey(key);
    const k = sleeping && safeKey !== 'repos' ? `${safeKey}_sleep` : safeKey;
    if (
      window.ARENA_MASCOTS &&
      Object.prototype.hasOwnProperty.call(window.ARENA_MASCOTS, k) &&
      window.ARENA_MASCOTS[k]
    ) {
      return window.ARENA_MASCOTS[k];
    }
    if (
      window.ARENA_MASCOTS &&
      Object.prototype.hasOwnProperty.call(window.ARENA_MASCOTS, safeKey) &&
      window.ARENA_MASCOTS[safeKey]
    ) {
      return window.ARENA_MASCOTS[safeKey];
    }
    const ver = window.__ARENA_ASSET_VER__
      ? `?v=${encodeURIComponent(String(window.__ARENA_ASSET_VER__))}`
      : '';
    return `/mascots/px_${k}.webp${ver}`;
  }

  function mascotVideoSrc(key, sleeping = false) {
    if (sleeping || !key) return '';
    const raw = typeof key === 'string' ? key.trim() : '';
    if (!VALID_MASCOT_KEYS.has(raw) || raw === 'repos') return '';
    if (
      window.ARENA_MASCOT_VIDEOS &&
      Object.prototype.hasOwnProperty.call(window.ARENA_MASCOT_VIDEOS, raw) &&
      window.ARENA_MASCOT_VIDEOS[raw]
    ) {
      return window.ARENA_MASCOT_VIDEOS[raw];
    }
    if (Array.isArray(window.__ARENA_VIDEO_MASCOTS__) && window.__ARENA_VIDEO_MASCOTS__.includes(raw)) {
      const ver = window.__ARENA_ASSET_VER__
        ? `?v=${encodeURIComponent(String(window.__ARENA_ASSET_VER__))}`
        : '';
      return `/mascots/px_${raw}.webm${ver}`;
    }
    return '';
  }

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

  function mascotMediaHtml(m, alt, opts = {}) {
    const allowVideo = opts.allowVideo !== false && !prefersReducedMotion();
    const vid = m && typeof m.videoSrc === 'string' && isSafeMediaUrl(m.videoSrc, 'video') ? m.videoSrc : '';
    const img = m && typeof m.src === 'string' && isSafeMediaUrl(m.src, 'image') ? m.src : '';
    if (allowVideo && vid) {
      return `<video src="${esc(vid)}" poster="${esc(img)}" autoplay loop muted playsinline disablepictureinpicture aria-label="${esc(alt)}"></video>`;
    }
    return `<img src="${esc(img)}" alt="${esc(alt)}">`;
  }

  if (!window.ArenaBridge) {
    const httpFetch = () => (window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch);
    const MAX_HTTP_DELTA_RUNS = 12;
    const UNSAFE_DELTA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const httpRunSnapCache = new Map();
    const isPlainObj = (v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const proto = Object.getPrototypeOf(v);
      return proto === Object.prototype || proto === null;
    };
    const cloneSnapVal = (v) => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map((it) => (it === undefined ? null : cloneSnapVal(it)));
      const out = {};
      for (const k of Object.keys(v)) {
        if (!UNSAFE_DELTA_KEYS.has(k) && v[k] !== undefined) out[k] = cloneSnapVal(v[k]);
      }
      return out;
    };
    const applyHttpDelta = (baseSnap, deltaPayload) => {
      if (!isPlainObj(baseSnap) || !isPlainObj(deltaPayload) || deltaPayload.delta !== true) return null;
      if (typeof deltaPayload.base_etag !== 'string' || !deltaPayload.base_etag) return null;
      if (typeof deltaPayload.etag !== 'string' || !deltaPayload.etag) return null;
      if (baseSnap.etag !== deltaPayload.base_etag || !isPlainObj(deltaPayload.patch)) return null;
      const out = cloneSnapVal(baseSnap);
      const patch = deltaPayload.patch;
      if (patch.unset !== undefined) {
        if (!Array.isArray(patch.unset)) return null;
        for (const k of patch.unset) {
          if (typeof k !== 'string' || !k || UNSAFE_DELTA_KEYS.has(k)) return null;
          delete out[k];
        }
      }
      if (patch.set !== undefined) {
        if (!isPlainObj(patch.set)) return null;
        for (const k of Object.keys(patch.set)) {
          if (UNSAFE_DELTA_KEYS.has(k)) return null;
          if (patch.set[k] === undefined) delete out[k];
          else out[k] = cloneSnapVal(patch.set[k]);
        }
      }
      if (patch.agents !== undefined) {
        if (!isPlainObj(patch.agents)) return null;
        const baseAgents = Array.isArray(out.agents) ? out.agents : [];
        const byId = new Map();
        for (const ag of baseAgents) {
          if (isPlainObj(ag) && typeof ag.id === 'string' && ag.id) byId.set(ag.id, ag);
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
            if (!isPlainObj(row) || typeof row.id !== 'string' || !row.id) return null;
            byId.set(row.id, cloneSnapVal(row));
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
    };
    const getCachedSnap = (rid) => {
      if (!rid || !httpRunSnapCache.has(rid)) return null;
      const entry = httpRunSnapCache.get(rid);
      httpRunSnapCache.delete(rid);
      httpRunSnapCache.set(rid, entry);
      return entry;
    };
    const setCachedSnap = (rid, snap) => {
      if (!rid || !isPlainObj(snap)) return;
      const etag = typeof snap.etag === 'string' && snap.etag ? snap.etag : '';
      if (!etag) {
        httpRunSnapCache.delete(rid);
        return;
      }
      httpRunSnapCache.delete(rid);
      httpRunSnapCache.set(rid, { etag, snap: cloneSnapVal(snap) });
      while (httpRunSnapCache.size > MAX_HTTP_DELTA_RUNS) {
        httpRunSnapCache.delete(httpRunSnapCache.keys().next().value);
      }
    };
    window.ArenaBridge = {
      async init() {
        return { mode: 'http' };
      },
      async listRuns(opts = {}) {
        const cid =
          opts && Object.prototype.hasOwnProperty.call(opts, 'convId')
            ? String(opts.convId || '')
            : currentConversationId();
        const strict = Boolean(opts?.strict);
        const p = new URLSearchParams();
        if (strict) {
          p.set('strict', '1');
          p.set('convId', cid);
        } else if (cid) {
          p.set('convId', cid);
        }
        const url = p.toString() ? `/api/runs?${p.toString()}` : '/api/runs';
        const r = await httpFetch()(url, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const json = await r.json();
        window.__ARENA_CHAT_TITLE__ = json.chatTitle || '';
        if (json.uiPrefs) window.__ARENA_UI_PREFS__ = json.uiPrefs;
        return json.runs || [];
      },
      async getRun(runId, opts = {}) {
        const safeRunId = String(runId || '');
        const cached = getCachedSnap(safeRunId);
        const p = new URLSearchParams({ runId: safeRunId });
        if (opts.etag) p.set('etag', opts.etag);
        if (cached?.etag && !opts.noDelta) p.set('sinceEtag', cached.etag);
        const hasDemoStep =
          opts.demoStep !== undefined &&
          opts.demoStep !== null &&
          opts.demoStep !== '' &&
          Number.isFinite(Number(opts.demoStep));
        if (hasDemoStep) {
          p.set('demoStep', String(Number(opts.demoStep)));
        }
        const r = await httpFetch()(`/api/run?${p.toString()}`, { cache: 'no-store' });
        if (!r.ok) {
          if (r.status === 404) httpRunSnapCache.delete(safeRunId);
          throw new Error(`HTTP ${r.status}`);
        }
        const payload = await r.json();
        if (!payload || typeof payload !== 'object') return payload;
        if (payload.unchanged === true) return payload;
        if (payload.delta === true) {
          const merged = cached?.snap ? applyHttpDelta(cached.snap, payload) : null;
          if (merged) {
            setCachedSnap(safeRunId, merged);
            return merged;
          }
          httpRunSnapCache.delete(safeRunId);
          const fb = new URLSearchParams({ runId: safeRunId });
          if (hasDemoStep) fb.set('demoStep', String(Number(opts.demoStep)));
          const rFull = await httpFetch()(`/api/run?${fb.toString()}`, { cache: 'no-store' });
          if (!rFull.ok) throw new Error(`HTTP ${rFull.status}`);
          const fullPayload = await rFull.json();
          if (isPlainObj(fullPayload) && fullPayload.delta !== true && fullPayload.unchanged !== true) {
            setCachedSnap(safeRunId, fullPayload);
          }
          return fullPayload;
        }
        setCachedSnap(safeRunId, payload);
        return payload;
      },
      async getChat(runId, agentId, convId) {
        const p = new URLSearchParams({ runId, agentId: agentId || '', convId: convId || '' });
        const r = await httpFetch()(`/api/chat?${p.toString()}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
      },
      async getArtifactUrl(runId, artifactId) {
        const p = new URLSearchParams({ runId, artifactId });
        return `/api/artifact?${p.toString()}`;
      },
      async sendJuryNote(runIdOrPayload, maybePayload) {
        const payload =
          typeof runIdOrPayload === 'object' && runIdOrPayload !== null
            ? runIdOrPayload
            : { ...(maybePayload || {}), runId: runIdOrPayload };
        const r = await httpFetch()('/api/jury-note', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-FoxSwarm-CSRF': '1' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        });
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(json?.message || json?.error || `HTTP ${r.status}`);
        return json;
      },
      async deleteJuryNote(runIdOrPayload, maybeNoteId) {
        const payload =
          typeof runIdOrPayload === 'object' && runIdOrPayload !== null
            ? runIdOrPayload
            : { runId: runIdOrPayload, noteId: maybeNoteId };
        const reqInit = {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', 'X-FoxSwarm-CSRF': '1' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        };
        let r = await httpFetch()('/api/jury-note', reqInit);
        if (r.status === 405) {
          r = await httpFetch()('/api/jury-note/delete', { ...reqInit, method: 'POST' });
        }
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(json?.message || json?.error || `HTTP ${r.status}`);
        return json;
      },
      async getPrefs() {
        const r = await httpFetch()('/api/prefs', { cache: 'no-store' });
        if (!r.ok) return null;
        const json = await r.json();
        return json?.prefs || null;
      },
      async setPrefs(patch = {}) {
        const body = {};
        if (typeof patch.showSubagents === 'boolean') body.showSubagents = patch.showSubagents;
        if (typeof patch.focusMode === 'boolean') body.focusMode = patch.focusMode;
        if (typeof patch.hideInactive === 'boolean') body.hideInactive = patch.hideInactive;
        if (patch.graphView === 'steps' || patch.graphView === 'network') body.graphView = patch.graphView;
        const r = await httpFetch()('/api/prefs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-FoxSwarm-CSRF': '1' },
          body: JSON.stringify(body),
          cache: 'no-store',
        });
        if (!r.ok) return null;
        const json = await r.json();
        return json?.prefs || null;
      },
      subscribe(opts = {}, onEvent) {
        const cb = typeof opts === 'function' ? opts : onEvent;
        const o = typeof opts === 'function' ? {} : opts || {};
        if (
          (typeof window !== 'undefined' && Boolean(window.sidecar)) ||
          typeof EventSource !== 'function' ||
          typeof cb !== 'function'
        ) {
          return () => {};
        }
        const p = new URLSearchParams();
        if (o.runId) p.set('runId', String(o.runId).trim());
        if (o.convId) p.set('convId', String(o.convId).trim());
        let es = null, disposed = false, opened = false, errs = 0;
        const emit = (ev) => { if (!disposed) try { cb(ev); } catch {} };
        try { es = new EventSource(p.toString() ? `/api/stream?${p}` : '/api/stream'); }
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
          if (!es) return;
          for (const k of evs) try { es.removeEventListener(k, onMsg); } catch {}
          try { es.removeEventListener('error', onErr); es.close(); } catch {}
          es = null;
        }
        for (const k of evs) es.addEventListener(k, onMsg);
        es.addEventListener('error', onErr);
        return unsubscribe;
      },
      canOpenNativeConversation() {
        return Boolean(window.sidecar?.ui?.toggleConversation);
      },
      openNativeConversation(convId) {
        if (!convId || !window.sidecar?.ui?.toggleConversation) return false;
        window.sidecar.ui.toggleConversation(convId);
        return true;
      },
      getMode() {
        return 'http';
      },
      getHostCapabilities() {
        return null;
      },
      canCallServerTools() {
        return false;
      },
      isSafeMediaUrl,
    };
  }

  const PREFS_STORAGE_KEY = 'foxswarm_ui_prefs_v1';

  function readLocalPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  function writeLocalPrefs(prefs) {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // ignore storage quota or sandbox restrictions
    }
  }

  const initialLocalPrefs = readLocalPrefs();
  const state = {
    runs: [],
    runId: qs.get('run') || null,
    demoStep: qs.get('demoStep'),
    explicitRunParam: Boolean(qs.get('run')),
    lastConvId: currentConversationId(),
    tab: ['overview', 'members', 'graph', 'jury'].includes(qs.get('tab'))
      ? qs.get('tab')
      : qs.get('tab') === 'board'
        ? 'members'
        : 'overview',
    overviewFilter: 'all',
    overviewGroupsOpen: {},
    juryHistoryOpen: false,
    juryHistoryRunOpen: {},
    showSubagents: Boolean(initialLocalPrefs?.showSubagents),
    hideInactive: Boolean(initialLocalPrefs?.hideInactive),
    graphView: initialLocalPrefs?.graphView === 'network' ? 'network' : 'steps',
    prefsUpdatedAt: Number(initialLocalPrefs?.updatedAt || 0),
    tasksOpen: null, // null = smart default (open when <= 5 tasks, compact collapsed bar when > 5)
    snap: null,
    lastEtag: '',
    lastGoalSig: '',
    lastGroupsHtml: '',
    lastGroupsStructSig: '',
    lastMembersHtml: '',
    lastMembersStructSig: '',
    lastJuryHistorySig: '',
    lastJuryCurveHtml: '',
    lastJuryTimelineHtml: '',
    refreshSeq: 0,
    previewSeq: 0,
    focusAgent: null,
    displayedFocusAgent: null,
    displayedFocusPayload: null,
    focusExpanded: false,
    focusPointerInside: false,
    focusViaPointer: false,
    openAgentId: null,
    openJudgeIdx: null,
    chatCache: new Map(),
    pollTick: 0,
    baseElapsed: 0,
    refreshInFlight: false,
    seenFinalRenderRev: '',
    selectedFinalRenderId: '',
    finalRenderUrlCache: new Map(),
    finalRenderMediaSeq: 0,
    lastFinalRenderKey: '',
    lastFinalRenderSwitchSig: '',
    lastJuryNotesSig: '',
    lastPendingAttsSig: '',
    juryPendingAttachments: [],
    juryPinnedTimecode: '',
    jurySending: false,
    juryDeletingIds: new Set(),
    lightboxOpen: false,
    lightboxReturnFocusEl: null,
    dirtyTabs: { overview: false, members: false, graph: false, jury: false },
    tabFirstMount: { overview: true, members: true, graph: true, jury: true },
    runSwitcherOpen: false,
    userPinnedRunId: null,
    lastAnnouncedRunStatus: '',
  };

  let _lastAnnouncedMsg = '';
  function announceStatus(msg) {
    const el = $('liveAnnouncer');
    const clean = stripLongDashes(String(msg || '').trim());
    if (!el || !clean || clean === _lastAnnouncedMsg) return;
    _lastAnnouncedMsg = clean;
    el.textContent = clean;
  }

  function prefersReducedMotion() {
    return Boolean(typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatClockHHMM(isoOrMs) {
    if (!isoOrMs) return '';
    const dt = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
    if (Number.isNaN(dt.getTime())) return '';
    try {
      return dt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      return `${hh}:${mm}`;
    }
  }

  function formatHistoryTimestamp(isoOrMs) {
    if (!isoOrMs) return '';
    const dt = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
    if (Number.isNaN(dt.getTime())) return '';
    const hhmm = formatClockHHMM(dt.getTime());
    const now = new Date();
    const sameDay =
      dt.getFullYear() === now.getFullYear() &&
      dt.getMonth() === now.getMonth() &&
      dt.getDate() === now.getDate();
    if (sameDay) return hhmm;
    try {
      const datePart = dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      return hhmm ? `${datePart} · ${hhmm}` : datePart;
    } catch {
      return hhmm;
    }
  }

  function agentClock(ag) {
    return formatClockHHMM(ag?.finished_at || ag?.updated_at || ag?.started_at);
  }

  function formatMMSS(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
  }

  function cleanTitle(raw) {
    let t = String(raw || 'FoxSwarm Session')
      .replace(/^AUTHORITATIVE ARCHITECTURE[^:]*:\s*/i, '')
      .replace(/\s*\((?:MAX QUALITY ARENA|FOXSWARM)[^)]*\)/gi, '')
      .trim();
    const letters = t.replace(/[^A-Za-zÀ-ÿ]/g, '');
    const uppers = letters.replace(/[^A-ZÀ-Þ]/g, '').length;
    if (letters.length > 10 && uppers / letters.length > 0.72) {
      t = t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
    }
    if (!t) t = 'FoxSwarm Session';
    // Never hard-truncate in JS: let CSS text-overflow: ellipsis add "..." ONLY when needed!
    return t;
  }

  function isGoalCardPending(goal) {
    if (!goal || typeof goal !== 'object') return true;
    if (goal.is_pending === true) return true;
    const t = String(goal.title || '').trim();
    return !t || t === 'Defining goal for your request';
  }

  function displayChatTitle(snap, fallbackRun) {
    const t = snap?.chat_title || fallbackRun?.chat_title || window.__ARENA_CHAT_TITLE__ || '';
    if (t && String(t).trim()) return String(t).trim();
    const g = isGoalCardPending(snap?.goal_card) ? '' : String(snap?.goal_card?.title || '').trim();
    if (g && g !== 'FoxSwarm Session') return g;
    return cleanTitle(snap?.raw_task || fallbackRun?.raw_task || 'FoxSwarm Session');
  }

  function shortHeadline(snap) {
    if (snap?.status === 'cancelled') return 'Run cancelled';
    if (snap?.status === 'failed') return 'Run failed';
    if (snap?.status === 'paused_quota') return 'Paused for quota reset';
    const raw = String(snap?.live_bar?.headline_fr || snap?.live_headline_fr || '').trim();
    if (!raw) return snap?.status === 'running' ? 'Running…' : snap?.status === 'done' ? 'Run completed' : 'Idle';
    return raw.replace(/\s*\([^)]{8,}\)\s*$/g, '').trim();
  }

  function strHash(s) {
    let h = 7;
    const txt = String(s || '');
    for (let i = 0; i < txt.length; i++) h = (h * 31 + txt.charCodeAt(i)) >>> 0;
    return h;
  }

  function normalizeRoleForMascotHash(role, stageId = '') {
    const base = String(role || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
    if (!base) return String(stageId || '').toLowerCase().trim();
    let stripped = base;
    const prefixRe =
      /^(?:(?:r|w|v|g|f)\d+|round\s+\d+|wave\s+\d+|group\s+\d+|focused\s+specialist|parallel\s+module\s+builder|specialist|sub-?agent|track|piste)\s*(?:[\u00b7·:\-|]\s*)+/i;
    for (let i = 0; i < 4; i++) {
      const next = stripped.replace(prefixRe, '').trim();
      if (!next || next === stripped) break;
      stripped = next;
    }
    const generic = new Set([
      '',
      'agent',
      'specialist',
      'builder',
      'track',
      'piste',
      'sub-agent',
      'subagent',
      'worker',
      'task',
      'step',
    ]);
    const chosen = generic.has(stripped) ? base : stripped;
    return chosen.replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim() || base;
  }

  function isNonJudgeMascotStage(r, st, rawSt) {
    if (
      rawSt.includes('compete') ||
      rawSt.includes('focused') ||
      rawSt.includes('single') ||
      rawSt.includes('builder') ||
      rawSt.includes('specialist') ||
      rawSt.includes('semi') ||
      rawSt.includes('synth') ||
      rawSt.includes('improve') ||
      rawSt.includes('director') ||
      rawSt.includes('grounding') ||
      rawSt.includes('visual_ab') ||
      rawSt === 'stage_0' ||
      st === 's0_init' ||
      st === 's1_director' ||
      st === 's2_focused' ||
      st === 's2_single' ||
      st === 's2_builder' ||
      st === 'v4_2_tournoi' ||
      st === 's3_fusion_ab' ||
      st === 'v4_3_finale' ||
      r.includes('improv') ||
      /^[vwg]\d+\s*[\u00b7·]/.test(r) ||
      /^(?:focused\s+specialist|parallel\s+module\s+builder)\b/.test(r)
    ) {
      return true;
    }
    if (st === 's2_tournoi' && rawSt !== 'subagent' && rawSt !== 'subagent_pending') {
      return true;
    }
    return false;
  }

  function isJudgeMascotContext(r, st, rawSt) {
    if (isNonJudgeMascotStage(r, st, rawSt)) return false;
    const stageAll = `${st} ${rawSt}`;
    return (
      stageAll.includes('jury') ||
      stageAll.includes('audit') ||
      stageAll.includes('judge') ||
      stageAll.includes('stage_3') ||
      r.includes('juge') ||
      r.includes('judge') ||
      r.includes('avocat') ||
      r.includes('diable') ||
      r.includes('devil') ||
      r.includes('advocate') ||
      r.includes('benchmark mondial') ||
      r.includes('world benchmark')
    );
  }

  function resolveJudgeKeyFromRole(r) {
    if (r.includes('diable') || r.includes('avocat') || r.includes('devil') || r.includes('advocate')) {
      return 'avocat_diable';
    }
    if (r.includes('design') || r.includes('qualit') || r.includes('skill')) {
      return 'juge_design';
    }
    if (r.includes('benchmark') || r.includes('mondial') || r.includes('world')) {
      return 'juge_mondial';
    }
    return 'juge_tech';
  }

  function inferMascotKey(role, stageId = '', rawStage = '', agentId = '') {
    const r = String(role || '').toLowerCase().trim();
    const st = String(stageId || '').toLowerCase().trim();
    const rawSt = String(rawStage || '').toLowerCase().trim();
    const aid = String(agentId || '').toLowerCase().trim();

    if (
      aid === 'user_steering' ||
      r === 'user' ||
      aid === 'live_lead' ||
      rawSt === 'coordinator' ||
      rawSt === 'historical_coordinator'
    ) {
      return 'directeur';
    }
    if (r.includes('improv') || rawSt.includes('improve') || st.includes('improve')) {
      return 'codeur';
    }
    if (isJudgeMascotContext(r, st, rawSt)) {
      return resolveJudgeKeyFromRole(r);
    }
    if (
      r.includes('directeur') ||
      r.includes('director') ||
      r.includes('chef d') ||
      r.includes('orchestr') ||
      r.includes('coordinat') ||
      r.includes('affûteur') ||
      r.includes('affuteur') ||
      r.includes('sharpen')
    ) {
      return 'directeur';
    }
    if (
      r.includes('détecteur') ||
      r.includes('detecteur') ||
      r.includes('routeur') ||
      r.includes('router') ||
      r.includes('studios') ||
      st === 's0_init' ||
      rawSt === 'stage_0' ||
      aid === 'stage_0_core'
    ) {
      return 'studios';
    }
    if (
      r.includes('ancrage') ||
      r.includes('ground') ||
      r.includes('mobbin') ||
      r.includes('référence') ||
      r.includes('reference') ||
      r.includes('research') ||
      r.includes('explor') ||
      rawSt.includes('grounding')
    ) {
      return 'ancrage';
    }
    if (
      r.includes('sélecteur') ||
      r.includes('selecteur') ||
      r.includes('selector') ||
      r.includes('a/b') ||
      r.includes('visuel') ||
      r.includes('visual') ||
      r.includes('browser') ||
      rawSt.includes('visual_ab')
    ) {
      return 'visuel_ab';
    }
    if (
      r.includes('fusion') ||
      r.includes('finale') ||
      r.includes('champion') ||
      r.includes('demi-finaliste') ||
      r.includes('semifinal') ||
      r.includes('synth') ||
      r.includes('integrat') ||
      st.includes('fusion') ||
      st.includes('synth') ||
      rawSt.includes('synth') ||
      rawSt.includes('semi')
    ) {
      return 'fusionneur';
    }
    if (
      r.includes('architect') ||
      r.includes('code') ||
      r.includes('backend') ||
      r.includes('sqlite') ||
      r.includes('engine') ||
      r.includes('pipeline') ||
      r.includes('debug') ||
      r.includes('test') ||
      r.includes('engineer')
    ) {
      return 'codeur';
    }
    if (
      r.includes('motion') ||
      r.includes('design') ||
      r.includes('ressort') ||
      r.includes('spring') ||
      r.includes('ui') ||
      r.includes('craft')
    ) {
      return 'designer';
    }
    const pool = ['codeur', 'designer', 'ancrage', 'visuel_ab', 'studios'];
    return pool[strHash(normalizeRoleForMascotHash(role, stageId)) % pool.length];
  }

  function mascotMetaForKey(key) {
    switch (safeMascotKey(key)) {
      case 'directeur':
        return { tile: 'var(--ar-tile-gold)', shortRole: 'Orchestrator' };
      case 'studios':
        return { tile: 'var(--ar-tile-honey)', shortRole: 'Studios' };
      case 'ancrage':
        return { tile: 'var(--ar-tile-teal)', shortRole: 'Grounding' };
      case 'codeur':
        return { tile: 'var(--ar-tile-indigo)', shortRole: 'Architecture' };
      case 'designer':
        return { tile: 'var(--ar-tile-mint)', shortRole: 'Design' };
      case 'visuel_ab':
        return { tile: 'var(--ar-tile-silver)', shortRole: 'Visual A/B' };
      case 'fusionneur':
        return { tile: 'var(--ar-tile-cyan)', shortRole: 'Synthesizer' };
      case 'juge_tech':
        return { tile: 'var(--ar-tile-emerald)', shortRole: 'Technical Judge' };
      case 'juge_mondial':
        return { tile: 'var(--ar-tile-gold)', shortRole: 'World Benchmark' };
      case 'juge_design':
        return { tile: 'var(--ar-tile-sage)', shortRole: 'Design Judge' };
      case 'avocat_diable':
        return { tile: 'var(--ar-tile-coral)', shortRole: "Devil's Advocate" };
      case 'repos':
        return { tile: 'var(--ar-tile-sleep)', shortRole: 'Idle' };
      default:
        return { tile: 'var(--ar-tile-gold)', shortRole: 'Orchestrator' };
    }
  }

  function packMascot(key, tile, shortRole, sleeping) {
    return {
      key,
      src: mascotSrc(key, sleeping),
      videoSrc: mascotVideoSrc(key, sleeping),
      tile,
      shortRole,
    };
  }

  function packMascotByKey(key, sleeping = false, shortRoleOverride = '') {
    const safeKey = safeMascotKey(key);
    const meta = mascotMetaForKey(safeKey);
    const isSleep = Boolean(sleeping);
    const tile = isSleep ? 'var(--ar-tile-sleep)' : meta.tile;
    return packMascot(safeKey, tile, shortRoleOverride || meta.shortRole, isSleep);
  }

  // Dedicated sleeping vs awake living 2D animals (30 fps video + WebP fallback, zero HTML Zzz box!)
  function mascotForJudge(judgeNameOrObj, sleeping = false) {
    if (judgeNameOrObj && typeof judgeNameOrObj === 'object') {
      const explicit = typeof judgeNameOrObj.mascot_key === 'string' ? judgeNameOrObj.mascot_key.trim() : '';
      if (explicit && VALID_MASCOT_KEYS.has(explicit)) {
        return packMascotByKey(explicit, sleeping);
      }
      const raw = String(judgeNameOrObj.judge || judgeNameOrObj.role || judgeNameOrObj.name || '').toLowerCase().trim();
      return packMascotByKey(resolveJudgeKeyFromRole(raw), sleeping);
    }
    const j = String(judgeNameOrObj || '').toLowerCase().trim();
    return packMascotByKey(resolveJudgeKeyFromRole(j), sleeping);
  }

  function mascotForAgent(ag, sleeping = false) {
    const role = String(ag?.role || ag?.judge || ag?.name || '').toLowerCase().trim();
    const aid = String(ag?.id || '').toLowerCase().trim();
    const isSleep = Boolean((sleeping || ag?.status === 'pending') && !ag?.needs_user);

    if (aid === 'user_steering' || role === 'user') {
      return packMascot('directeur', isSleep ? 'var(--ar-tile-sleep)' : 'var(--ar-tile-gold)', 'User', false);
    }

    const explicit = typeof ag?.mascot_key === 'string' ? ag.mascot_key.trim() : '';
    if (explicit && VALID_MASCOT_KEYS.has(explicit)) {
      return packMascotByKey(explicit, isSleep);
    }

    const key = inferMascotKey(
      ag?.role || ag?.judge || ag?.name || '',
      ag?.stage_id || '',
      ag?.raw_stage || '',
      ag?.id || ''
    );
    return packMascotByKey(key, isSleep);
  }

  function cleanJudgeTitle(raw) {
    const low = String(raw || '').toLowerCase();
    if (low.includes('benchmark') && (low.includes('diable') || low.includes('avocat') || low.includes('devil') || low.includes('advocate'))) {
      return "World Benchmark & Devil's Advocate";
    }
    if (low.includes('diable') || low.includes('avocat') || low.includes('devil') || low.includes('advocate')) return "Devil's Advocate";
    if (low.includes('full jury') || low.includes('comprehensive')) return 'Full Jury Judge';
    if (low.includes('design') || low.includes('qualit') || low.includes('skill')) return 'Design & Skills Judge';
    if (low.includes('benchmark') || low.includes('mondial') || low.includes('world')) return 'World Benchmark Judge';
    if (low.includes('engineer') && (low.includes('proof') || low.includes('judge'))) return 'Engineering & Proof Judge';
    if (low.includes('tech') || low.includes('preuve') || low.includes('proof')) return 'Technical & Proof Judge';
    return String(raw || 'Judge').replace(/^R\d+\s*·\s*/i, '').trim();
  }

  function shortAgentName(role) {
    const raw = String(role || 'Agent');
    const low = raw.toLowerCase();
    if (low.includes('détecteur') || low.includes('routeur') || low.includes('router') || low.includes('studios')) return 'Studios';
    if (low.includes('chef d') || low.includes('orchestr')) return 'Lead';
    if (low.includes('directeur') || low.includes('director')) return 'Director';
    if (low.includes('ancrage') || low.includes('ground')) return 'Grounding';
    if (low.includes('architecte') || low.includes('architect')) return 'Architect';
    if (low.includes('motion') || low.includes('ressort') || low.includes('spring')) return 'Motion';
    if (low.includes('affûteur') || low.includes('affuteur') || low.includes('sharpen')) return 'Sharpen';
    if (low.includes('group synth') || low.includes('wave synth')) {
      const gm = raw.match(/\bG(\d+)\b/i) || raw.match(/(\d+)/);
      return gm ? `Group ${gm[1]}` : 'Group';
    }
    if (low.includes('demi-finaliste') || low.includes('semifinal')) {
      const wm = raw.match(/(\d+)/);
      return wm ? `Wave ${wm[1]}` : 'Wave';
    }
    if (low.includes('fusionneur') || low.includes('synthesiz') || low.includes('grande finale') || low.includes('grand finale')) return 'Champion';
    if (low.includes('sélecteur') || low.includes('selecteur') || low.includes('selector') || low.includes('visual a/b')) return 'Visual A/B';
    if (low.includes('full jury') || low.includes('comprehensive')) return 'Full Jury';
    if (low.includes('juge technique') || low.includes('technical') || (low.includes('engineer') && low.includes('proof'))) return 'Tech Judge';
    if (low.includes('avocat du diable') || low.includes('devil') || low.includes('advocate')) return 'Advocate';
    if (low.includes('benchmark mondial') || low.includes('world benchmark')) return 'World';
    if (low.includes('juge qualite') || low.includes('juge qualité') || low.includes('juge design') || low.includes('design judge') || (low.includes('design') && (low.includes('judge') || low.includes('skill')))) return 'Design';
    const s = raw
      .replace(/^R\d+\s*·\s*/i, '')
      .replace(/^[VW]\d+\s*·\s*/i, '')
      .replace(/\(.*?\)/g, '')
      .trim();
    const words = s.split(/\s+/).filter((w) => !['·', '&', '-', ':'].includes(w));
    if (words.length === 0) return 'Agent';
    if (words[0].length >= 11) return words[0].slice(0, 13);
    const two = words.slice(0, 2).join(' ').trim();
    return two.length <= 15 ? two : words[0];
  }

  function isJudgeAgent(ag) {
    const s = String(ag?.stage_id || '').toLowerCase().trim();
    const raw = String(ag?.raw_stage || '').toLowerCase().trim();
    const r = String(ag?.role || '').toLowerCase().trim();
    if (isNonJudgeMascotStage(r, s, raw)) {
      return false;
    }
    return (
      s.includes('jury') ||
      s.includes('audit') ||
      raw.includes('judge') ||
      r.includes('juge') ||
      r.includes('judge') ||
      r.includes('avocat du diable') ||
      r.includes('devil') ||
      r.includes('advocate')
    );
  }

  function isAgentNeedsUser(ag, snap) {
    if (!ag || typeof ag !== 'object') return false;
    if (snap?.status === 'cancelled' || snap?.status === 'failed' || snap?.status === 'paused_quota') return false;
    return Boolean(ag.needs_user);
  }

  function getNeedsUserCount(snap) {
    if (!snap || typeof snap !== 'object' || snap.status === 'cancelled' || snap.status === 'failed' || snap.status === 'paused_quota') return 0;
    const agents = Array.isArray(snap.agents) ? snap.agents.filter((a) => a && !a.is_planned) : [];
    const counted = agents.filter((a) => Boolean(a.needs_user)).length;
    const reported = Number(snap.needs_user_count || 0);
    return Math.max(counted, Number.isFinite(reported) && reported > 0 ? Math.floor(reported) : 0);
  }

  function sortNeedsUserFirst(list, snap) {
    if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
    const needs = [];
    const rest = [];
    for (const ag of list) {
      if (isAgentNeedsUser(ag, snap)) needs.push(ag);
      else rest.push(ag);
    }
    return needs.length > 0 ? needs.concat(rest) : list;
  }

  function isAgentActivelyRunning(ag, snap) {
    if (!ag) return false;
    if (snap?.status === 'cancelled' || snap?.status === 'failed' || snap?.status === 'paused_quota') return false;
    return ag.status === 'running';
  }

  // An agent is awake ONLY while actively running or waiting on user input; finished, paused, cancelled, or waiting agents sleep cozily!
  function isAgentSleeping(ag, snap) {
    const needsUser =
      typeof isAgentNeedsUser === 'function'
        ? isAgentNeedsUser(ag, snap)
        : Boolean(ag && ag.needs_user && snap?.status !== 'cancelled' && snap?.status !== 'paused_quota');
    if (needsUser) return false;
    return !isAgentActivelyRunning(ag, snap);
  }

  function classifyMemberStatus(ag, snap) {
    if (!ag || typeof ag !== 'object') return 'pending';
    const needsUser =
      typeof isAgentNeedsUser === 'function'
        ? isAgentNeedsUser(ag, snap)
        : Boolean(ag && ag.needs_user && snap?.status !== 'cancelled' && snap?.status !== 'paused_quota');
    if (isAgentActivelyRunning(ag, snap) || needsUser) return 'active';
    if (Boolean(ag.is_historical)) return 'inactive';
    if (snap?.status === 'paused_quota' && (ag.status === 'paused' || ag.status === 'running')) return 'pending';
    if (ag.status !== 'pending') return 'done';
    return 'pending';
  }

  const CAP_LABEL_MAP = {
    proof_cap_80: 'Concrete proof cap (80 max)',
    visual_proof_cap_80: 'Visual proof cap (80 max)',
    benchmark_cap_80: 'World benchmark cap (80 max)',
    anti_pattern_cap_75: 'Anti-pattern cap (75 max)',
    static_syntax_cap_75: 'Static syntax cap (75 max)',
    animation_fluidity_cap_75: 'Animation fluidity cap (75 max)',
  };

  function stripLongDashes(s) {
    return String(s == null ? '' : s)
      .replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1-$2')
      .replace(/\s*[\u2013\u2014]\s*/g, ': ');
  }

  function cleanTextList(arr) {
    return Array.isArray(arr)
      ? arr.map((x) => stripLongDashes(String(x || '').trim())).filter(Boolean)
      : [];
  }

  function formatCapLabel(code) {
    const k = String(code || '').trim();
    return CAP_LABEL_MAP[k] || stripLongDashes(k.replace(/_/g, ' '));
  }

  // Verdict cap contract: score (final, possibly capped), score_before_cap (int or null),
  // caps_applied (cap ids), cap_reasons (short human strings). UI shows at most 3 reasons.
  // Pure and self-contained so tests can extract it without module constants.
  function verdictCapInfo(v) {
    const maxReasons = 3;
    const maxChars = 140;
    const toScore = (raw) => {
      if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n) : null;
    };
    const score = toScore(v?.score);
    const before = toScore(v?.score_before_cap);
    const ids = cleanTextList(v?.caps_applied);
    const rawReasons = cleanTextList(v?.cap_reasons);
    const reasons = [];
    const seen = new Set();
    for (const r of rawReasons.length > 0 ? rawReasons : ids.map((id) => formatCapLabel(id))) {
      const key = r.toLowerCase().replace(/\s+/g, ' ');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      reasons.push(r.length > maxChars ? r.slice(0, maxChars - 1).trimEnd() + '\u2026' : r);
      if (reasons.length >= maxReasons) break;
    }
    const hasCapSignal = ids.length > 0 || rawReasons.length > 0;
    const delta = score != null && before != null ? before - score : 0;
    const from = delta > 0 && (hasCapSignal || delta >= 4) ? before : null;
    return { capped: from != null || hasCapSignal, score, from, reasons, ids, hasReasonText: rawReasons.length > 0 };
  }

  function renderVerdictCapLineHtml(info) {
    if (!info || !info.capped || (info.from == null && info.reasons.length === 0)) return '';
    const head = info.from != null ? `Capped from ${info.from}` : 'Score capped';
    const why = info.reasons[0] || '';
    const full = why ? `${head}: ${why}` : head;
    return `<p class="tl-cap" title="${esc(full)}"><span class="tl-cap-from tnum">${esc(head)}</span>${why ? ` <span class="tl-cap-sep" aria-hidden="true">\u00b7</span> <span class="tl-cap-why">${esc(why)}</span>` : ''}</p>`;
  }

  function pickJuryScoreCap(verdicts, score) {
    if (score == null || !Array.isArray(verdicts)) return null;
    for (const v of verdicts) {
      if (!v || typeof v !== 'object') continue;
      const info = verdictCapInfo(v);
      if (info.from != null && info.score === score) return info;
    }
    return null;
  }

  function buildJuryCapHtml(info) {
    if (!info || info.from == null) return '';
    const head = `Capped from ${info.from}`;
    const why = info.reasons[0] || '';
    const key = `${info.from}|${info.score}|${why}`;
    return `<div class="jq-cap" data-cap-key="${esc(key)}" title="${esc(why ? `${head}: ${why}` : head)}"><span class="jq-cap-badge tnum">${esc(head)}</span>${why ? `<span class="jq-cap-why">${esc(why)}</span>` : ''}</div>`;
  }

  function isVerdictApproved(v) {
    return /^APPROVE/i.test(String(v?.verdict || '').trim());
  }

  function verdictTone(v, target) {
    const sc = Number(v?.score ?? 0);
    const issues = cleanTextList(v?.blocking_issues);
    if (sc >= target || (isVerdictApproved(v) && issues.length === 0)) return 'ok';
    return sc >= 78 ? 'warn' : 'bad';
  }

  function aggregateVerdictsTone(score, verdicts, target) {
    if (score == null) return 'empty';
    const list = Array.isArray(verdicts) ? verdicts : [];
    const hasBlockers = list.some((v) => cleanTextList(v?.blocking_issues).length > 0);
    const allApproved = list.length > 0 && list.every((v) => isVerdictApproved(v));
    if (score >= target || (allApproved && !hasBlockers)) return 'ok';
    return score >= 78 ? 'warn' : 'bad';
  }

  function extractRoundNum(label) {
    const m = String(label || '').match(/^\s*R(\d+)\b/i);
    return m ? Number(m[1]) : null;
  }

  function judgeFamily(label) {
    const s = String(label || '').toLowerCase();
    if (s.includes('benchmark') && /diable|avocat|devil|advocate/.test(s)) return 'world_advocate';
    if (/diable|avocat|devil|advocate/.test(s)) return 'advocate';
    if (/mondial|world|benchmark/.test(s)) return 'world';
    if (/design|qualit|skill/.test(s)) return 'design';
    if (/engineer|tech|preuve|proof/.test(s)) return 'tech';
    if (/full\s+jury|comprehensive/.test(s)) return 'full';
    return '';
  }

  function matchVerdictForJudgeAgent(ag, snap) {
    const verdicts = Array.isArray(snap?.verdicts) ? snap.verdicts : [];
    if (!ag || !isJudgeAgent(ag) || verdicts.length === 0) return null;
    const agRound = extractRoundNum(ag.role);
    const sameRound = (v) => {
      const vRound = extractRoundNum(v?.judge);
      return agRound == null || vRound == null || agRound === vRound;
    };
    const pool = verdicts.filter(sameRound);
    if (pool.length === 0) return null;
    if (ag.conversation_id) {
      const byCid = pool.find((v) => v.conversation_id && v.conversation_id === ag.conversation_id);
      if (byCid) return byCid;
    }
    const agTitle = cleanJudgeTitle(ag.role).toLowerCase();
    const byTitle = pool.find((v) => cleanJudgeTitle(v.judge).toLowerCase() === agTitle);
    if (byTitle) return byTitle;
    const fam = judgeFamily(ag.role);
    if (fam) {
      const byFam = pool.find((v) => {
        const vf = judgeFamily(v.judge);
        return vf === fam || (fam === 'world' && vf === 'world_advocate') || (fam === 'world_advocate' && vf === 'world');
      });
      if (byFam) return byFam;
    }
    return pool.length === 1 && verdicts.length === 1 ? pool[0] : null;
  }

  function plainVerdictTagline(v, target) {
    const sc = Number(v.score || 0);
    const issues = cleanTextList(v.blocking_issues);
    const minor = cleanTextList(v.minor_polish_issues);
    const caps = cleanTextList(v.caps_applied);
    const approved = (isVerdictApproved(v) || sc >= target) && issues.length === 0;

    if (caps.length > 0) {
      return `Cap applied · ${issues.length > 0 ? `${issues.length} issue${issues.length > 1 ? 's' : ''} to fix` : 'revision requested'}`;
    }
    if (issues.length > 0) {
      return `${issues.length} blocking issue${issues.length > 1 ? 's' : ''} to fix`;
    }
    if (approved) {
      if (minor.length > 0) {
        return `Approved · 0 blockers · ${minor.length} polish suggestion${minor.length > 1 ? 's' : ''}`;
      }
      return 'Approved · All checks passed';
    }
    if (minor.length > 0) {
      return `Nearly approved · ${minor.length} polish item${minor.length > 1 ? 's' : ''} left`;
    }
    return sc >= target ? 'Approved by judge' : 'Polish requested before approval';
  }

  function plainVerdictSummary(v, target) {
    const raw = stripLongDashes(String(v.verdict_summary || v.verdict_fr || v.verdict || ''))
      .replace(/^(APPROVE|REVISE|REJECT)\s*:\s*/i, '')
      .replace(/\b(?:sous\s+le\s+)?seuil\s+\d{2,3}(?:\/100)?\s*[·:,-]?\s*/gi, '')
      .trim();
    if (raw && raw.length >= 12 && !/^(APPROVE|REVISE|REJECT)\.?$/i.test(raw)) {
      return raw;
    }
    return plainVerdictTagline(v, target) + '.';
  }

  function explainAgentMessage(ag, snap) {
    if (isAgentNeedsUser(ag, snap)) {
      const reason = stripLongDashes(String(ag.needs_user_reason || '').trim());
      if (reason) return reason.length > 210 ? reason.slice(0, 209) + '…' : reason;
    }
    if (isJudgeAgent(ag)) {
      const matched = matchVerdictForJudgeAgent(ag, snap);
      if (matched) return plainVerdictSummary(matched, snap?.target_score || 93);
    }
    const detail = String(ag.detail_fr || '').trim();
    const summary = String(ag.summary_fr || '').trim();
    const liveAct = String(ag.live_action_fr || '').trim();
    const errText = ag.status === 'error' ? stripLongDashes(String(ag.error || '').trim()) : '';
    if (errText) {
      return errText.length > 210 ? errText.slice(0, 209) + '…' : errText;
    }
    const looksRawPathOrCmd = (s) =>
      /^[A-Za-z]:\\/.test(s) ||
      /^\/[a-z]/i.test(s) ||
      /^(Build\s*&\s*Typecheck|npm run|python |node )/i.test(s);
    const isGenericWorking = (s) => ag.status !== 'running' && /^(Working|En cours de travail)$/i.test(s);
    const chosen =
      liveAct ||
      (!looksRawPathOrCmd(detail) && !isGenericWorking(detail) && detail ? detail : '') ||
      (!looksRawPathOrCmd(summary) && summary ? summary : '') ||
      errText ||
      (!isGenericWorking(detail) ? detail : '') ||
      summary;
    if (!chosen) return ag.status === 'error' ? 'Failed with an error.' : 'Completed its stage and handed off results.';
    const clean = chosen
      .replace(/^\[ARENA_TAG[^\]]*\]\s*/i, '')
      .replace(/^(APPROVE|REVISE|REJECT)\s*:\s*/i, '')
      .trim();
    return clean.length > 210 ? clean.slice(0, 209) + '…' : clean;
  }

  function describeAgentRoleSimple(ag, snap) {
    const role = String(ag?.role || '');
    const low = role.toLowerCase();
    const st = String(ag?.stage_id || '').toLowerCase();
    if (ag?.id === 'live_lead' || low.includes('chef d') || low.includes('orchestr')) {
      return 'Coordinates your request, selects the right tools, and dispatches sub-agents as needed.';
    }
    if (low.includes('diable') || low.includes('avocat') || low.includes('devil') || low.includes('advocate')) {
      return 'Actively hunts for visual defects, edge-case bugs, and omissions before final delivery.';
    }
    if ((low.includes('juge') || low.includes('judge')) && (low.includes('design') || low.includes('qualit') || low.includes('skill'))) {
      return 'Audits visual craft, typography, legibility, and domain best practices.';
    }
    if (low.includes('benchmark') || low.includes('mondial') || low.includes('world')) {
      return 'Benchmarks the final output against world-class bars (Apple, Linear, top studios).';
    }
    if (low.includes('juge') || low.includes('judge')) {
      return 'Runs technical checks and verifies concrete proofs (tests, captures, zero errors).';
    }
    if (low.includes('routeur') || low.includes('router') || low.includes('détecteur') || low.includes('studios')) {
      return 'Analyzes the brief, checks available memory, and activates only relevant skills.';
    }
    if (low.includes('ancrage') || low.includes('ground') || low.includes('référence') || low.includes('reference')) {
      return 'Collects verified real-world references (UI screens, motion curves, current docs) before building.';
    }
    if (low.includes('architect') || low.includes('directeur') || low.includes('director') || low.includes('affûteur') || low.includes('sharpen')) {
      return 'Sharpens the objective and defines the master plan plus parallel specialist tracks.';
    }
    if (low.includes('fusion') || low.includes('synth') || low.includes('champion') || low.includes('finale')) {
      return 'Fuses the strongest breakthroughs from competing tracks into one cohesive Champion.';
    }
    if (low.includes('demi-finaliste') || low.includes('semifinal')) {
      return 'Synthesizes tracks in its wave and keeps only the strongest breakthroughs.';
    }
    if (low.includes('sélecteur') || low.includes('selector') || low.includes('a/b')) {
      return 'Compares rendered visual variants on real pixels and picks the clearest direction.';
    }
    if (st.includes('tournoi')) {
      const det = explainAgentMessage(ag, snap);
      return det && det.length > 16 && !det.startsWith('Generate ')
        ? det
        : `Explores the "${role}" approach in parallel to strengthen the final deliverable.`;
    }
    return explainAgentMessage(ag, snap);
  }

  function openTaskTargetAgent(ag) {
    if (!ag || !state.snap) return;
    if (ag.conversation_id && window.ArenaBridge.canOpenNativeConversation()) {
      window.ArenaBridge.openNativeConversation(ag.conversation_id);
      return;
    }
    const leadIds = new Set(pickLeadAgents(state.snap).map((a) => a.id));
    const isVisibleInOverview =
      leadIds.has(ag.id) ||
      isAgentNeedsUser(ag, state.snap) ||
      (isAgentActivelyRunning(ag, state.snap) && !ag.is_historical);
    if (isVisibleInOverview) {
      if (state.tab !== 'overview') setTab('overview');
    } else {
      if (state.tab !== 'members') setTab('members');
      ensureAgentVisibleInMembers(ag, state.snap);
    }
    state.openAgentId = ag.id;
    state.lastGroupsHtml = '';
    state.lastMembersHtml = '';
    if (state.tab === 'members') {
      state.dirtyTabs.overview = true;
      renderMembersTab(state.snap);
    } else {
      state.dirtyTabs.members = true;
      renderAgentGroups(state.snap);
    }
    requestAnimationFrame(() => {
      const scope = state.tab === 'members' ? $('membersRoot') : $('agentGroups');
      const wrap = scope?.querySelector(`[data-row-wrap="${CSS.escape(ag.id)}"]`);
      wrap?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    });
  }

  function openAgentOrFallback(ag, inlineBox) {
    if (!ag) return;
    if (inlineBox) {
      const wasHidden = inlineBox.classList.contains('hidden');
      inlineBox.classList.toggle('hidden', !wasHidden);
      if (wasHidden) {
        inlineBox.innerHTML = '<div class="card-sub" style="padding-top:6px">Loading summary…</div>';
        hydrateInlinePreview(ag, inlineBox);
      }
      return;
    }
    // Clicking the sub-agent card ALWAYS toggles the compact plain-English summary (never jumps away to chat!)
    state.openAgentId = state.openAgentId === ag.id ? null : ag.id;
    state.lastGroupsHtml = '';
    state.lastMembersHtml = '';
    if (state.tab === 'members') {
      state.dirtyTabs.overview = true;
      renderMembersTab(state.snap);
    } else {
      state.dirtyTabs.members = true;
      renderAgentGroups(state.snap);
    }
  }

  async function hydrateInlinePreview(ag, container) {
    if (!container || !state.snap) return;
    const mission = describeAgentRoleSimple(ag, state.snap);
    const memberStatus = classifyMemberStatus(ag, state.snap);
    const statusLabel = isAgentNeedsUser(ag, state.snap)
      ? 'Needs you'
      : memberStatus === 'active'
        ? 'Live now'
        : ag.status === 'error'
          ? ag.stalled
            ? 'Stalled'
            : 'Isolated error'
          : state.snap.status === 'cancelled' && (ag.status === 'paused' || ag.status === 'running')
            ? 'Cancelled'
            : state.snap.status === 'paused_quota' && (ag.status === 'paused' || ag.status === 'running')
              ? 'Quota paused'
              : memberStatus === 'inactive'
              ? 'Inactive'
              : ag.status === 'paused'
                ? 'Idle'
                : ag.recovered_from_stall && ag.status === 'done'
                  ? 'Done · Recovered'
                  : 'Done';
    const clkPart = agentClock(ag) ? ` · ${agentClock(ag)}` : '';
    const durPart = ag.duration_s ? ` · ${Math.round(ag.duration_s)}s` : '';
    const tokCount = formatTokenCountShort(ag.tokens?.fresh);
    const tokPart = tokCount ? ` · ${tokCount} tokens` : '';
    const rawErr = typeof ag.error === 'string' ? stripLongDashes(ag.error.trim()) : '';
    const errHtml = rawErr
      ? `<div class="drawer-error" role="note"><span class="drawer-error-label">Error</span><p class="drawer-error-text">${esc(rawErr)}</p></div>`
      : '';
    const hasNative = Boolean(ag.conversation_id && window.ArenaBridge.canOpenNativeConversation());
    const footHtml = `
      <div class="drawer-foot">
        <span class="tnum">${esc(statusLabel)}${esc(clkPart)}${esc(durPart)}${esc(tokPart)}</span>
        ${hasNative ? `<button type="button" class="row-link-btn" style="margin:0" data-open-native-agent="${esc(ag.conversation_id)}">Open chat</button>` : ''}
      </div>
    `;

    // Instant first paint with the clean summary (zero empty flicker)
    const tok = String(++state.previewSeq);
    const rid = state.snap.run_id;
    container.dataset.previewToken = tok;
    container.innerHTML = `<p class="drawer-mission">${esc(mission)}</p>${errHtml}${footHtml}`;

    const cacheKey = `${rid}|${ag.id}|${ag.conversation_id || ''}`;
    let chat = state.chatCache.get(cacheKey);
    if (!chat) {
      try {
        chat = await window.ArenaBridge.getChat(rid, ag.id, ag.conversation_id || '');
        if (ag.status !== 'running') {
          if (state.chatCache.size >= 40) {
            const oldestKey = state.chatCache.keys().next().value;
            if (oldestKey !== undefined) state.chatCache.delete(oldestKey);
          }
          state.chatCache.set(cacheKey, chat);
        }
      } catch {
        chat = { events: [] };
      }
    }

    if (!container.isConnected || container.dataset.previewToken !== tok || state.runId !== rid) {
      return;
    }

    const noiseTitles = new Set([
      'Tool result received',
      'Agent response',
      'Step',
      "Résultat d'outil reçu",
      "Réponse de l'agent",
      'Étape',
    ]);
    const evs = (chat?.events || []).filter(
      (e) => e && e.title && !noiseTitles.has(String(e.title).trim()) && !String(e.title).startsWith('The following is')
    );
    const uniqueSteps = [];
    for (const e of evs) {
      const label = String(e.title).trim();
      if (!label || uniqueSteps.includes(label)) continue;
      uniqueSteps.push(label);
    }
    const bullets = uniqueSteps.slice(-3);
    const bulletsHtml = bullets.length
      ? `<ul class="drawer-bullets">${bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`
      : '';

    container.innerHTML = `<p class="drawer-mission">${esc(mission)}</p>${errHtml}${bulletsHtml}${footHtml}`;
  }

  const graphCtrl = window.ArenaGraph
    ? window.ArenaGraph.create({
        getMascot: mascotForAgent,
        shortName: shortAgentName,
        isSleeping: isAgentSleeping,
        explainMessage: explainAgentMessage,
        onHideInactiveChange: (val) => {
          updateUserPrefs({ hideInactive: Boolean(val) });
        },
        onGraphViewChange: (val) => {
          updateUserPrefs({ graphView: val === 'network' ? 'network' : 'steps' });
        },
        onOpenAgentChat: (ag, peekEl) => {
          if (ag?.conversation_id && window.ArenaBridge.canOpenNativeConversation()) {
            window.ArenaBridge.openNativeConversation(ag.conversation_id);
            return;
          }
          openAgentOrFallback(ag, peekEl);
        },
      })
    : null;

  function applySyncedPrefs(prefs, forceRemote = false) {
    if (!prefs || typeof prefs !== 'object') return;
    const remoteTs = Number(prefs.updatedAt || 0);
    if (!forceRemote && remoteTs < state.prefsUpdatedAt) return;
    if (remoteTs > state.prefsUpdatedAt) state.prefsUpdatedAt = remoteTs;

    let subsChanged = false;
    if (typeof prefs.showSubagents === 'boolean' && state.showSubagents !== prefs.showSubagents) {
      state.showSubagents = prefs.showSubagents;
      subsChanged = true;
    }
    if (typeof prefs.hideInactive === 'boolean' && state.hideInactive !== prefs.hideInactive) {
      state.hideInactive = prefs.hideInactive;
      if (graphCtrl?.setHideInactive) graphCtrl.setHideInactive(state.hideInactive);
    }
    const nextView = prefs.graphView === 'network' ? 'network' : prefs.graphView === 'steps' ? 'steps' : null;
    if (nextView && state.graphView !== nextView) {
      state.graphView = nextView;
      if (graphCtrl?.setViewMode) graphCtrl.setViewMode(state.graphView);
    }

    writeLocalPrefs({
      showSubagents: state.showSubagents,
      hideInactive: state.hideInactive,
      graphView: state.graphView,
      updatedAt: state.prefsUpdatedAt,
    });

    if (state.snap && subsChanged) {
      state.lastGroupsHtml = '';
      if (state.tab === 'overview') renderAgentGroups(state.snap);
      else state.dirtyTabs.overview = true;
    }
  }

  function updateUserPrefs(patch = {}) {
    const now = Math.max(Date.now(), state.prefsUpdatedAt + 1);
    state.prefsUpdatedAt = now;
    if (typeof patch.showSubagents === 'boolean') state.showSubagents = patch.showSubagents;
    if (typeof patch.hideInactive === 'boolean') {
      state.hideInactive = patch.hideInactive;
      if (graphCtrl?.setHideInactive) graphCtrl.setHideInactive(state.hideInactive);
    }
    if (patch.graphView === 'steps' || patch.graphView === 'network') {
      state.graphView = patch.graphView;
      if (graphCtrl?.setViewMode) graphCtrl.setViewMode(state.graphView);
    }
    writeLocalPrefs({
      showSubagents: state.showSubagents,
      hideInactive: state.hideInactive,
      graphView: state.graphView,
      updatedAt: now,
    });
    if (typeof window.ArenaBridge?.setPrefs === 'function') {
      const reqTs = now;
      window.ArenaBridge
        .setPrefs(patch)
        .then((saved) => {
          if (state.prefsUpdatedAt === reqTs && saved && Number(saved.updatedAt || 0) > state.prefsUpdatedAt) {
            state.prefsUpdatedAt = Number(saved.updatedAt);
            writeLocalPrefs(saved);
          }
        })
        .catch(() => {});
    }
  }

  function updateTabIndicator(instant = false) {
    const ind = $('tabIndicator');
    const nav = document.querySelector('.tabs');
    const activeTab = document.querySelector('.tab[aria-selected="true"]');
    if (!ind || !nav || !activeTab) return;
    const navRect = nav.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    const w = tabRect.width > 0 ? tabRect.width : activeTab.offsetWidth;
    if (w <= 0) return;
    const x = tabRect.width > 0 ? tabRect.left - navRect.left + nav.scrollLeft : activeTab.offsetLeft;
    const transformVal = `translate3d(${x.toFixed(2)}px, 0, 0) scaleX(${(w / 100).toFixed(4)})`;
    const snapNow = instant || !ind.classList.contains('is-ready');
    if (snapNow) {
      ind.classList.add('no-anim');
      ind.style.transform = transformVal;
      ind.classList.add('is-ready');
      void ind.offsetWidth;
      ind.classList.remove('no-anim');
    } else {
      ind.style.transform = transformVal;
      ind.classList.add('is-ready');
    }
  }

  // Pause 30fps VP9-alpha mascot videos inside hidden tabs, closed Dynamic Island, non-current crossfade layers, or reduced motion
  function syncVisibleVideos() {
    const appVisible = !$('appShell')?.classList.contains('hidden');
    const islandOpen = Boolean($('focusIslandShell')?.classList.contains('is-open'));
    const reduced = prefersReducedMotion();
    document.querySelectorAll('video').forEach((v) => {
      if (v.id === 'juryFinalVideo' || v.hasAttribute('controls')) {
        const panel = v.closest('.panel');
        const renderShell = $('juryFinalRenderShell');
        const renderVisible =
          appVisible &&
          (!panel || panel.classList.contains('is-active')) &&
          (!renderShell || renderShell.classList.contains('is-open')) &&
          !v.classList.contains('hidden') &&
          !v.closest('.hidden');
        if (!renderVisible && !v.paused) v.pause();
        return;
      }
      if (reduced) {
        if (!v.paused) v.pause();
        return;
      }
      const inIsland = Boolean(v.closest('#focusIslandShell'));
      const panel = v.closest('.panel');
      let isVisible = false;
      if (appVisible) {
        if (inIsland) {
          if (islandOpen) {
            const xfLayer = v.closest('.xf-layer');
            isVisible = !xfLayer || xfLayer.classList.contains('is-current');
          }
        } else {
          isVisible = !panel || panel.classList.contains('is-active');
        }
      }
      if (isVisible) {
        if (v.paused) v.play().catch(() => {});
      } else if (!v.paused) {
        v.pause();
      }
    });
  }

  function animateScoreNumber(el, targetScore, opts = {}) {
    if (!el || targetScore == null) return;
    const end = Math.round(Number(targetScore));
    if (!Number.isFinite(end)) return;
    if (el._scoreRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(el._scoreRaf);
      el._scoreRaf = 0;
    }
    if (
      Boolean(opts?.instant) ||
      prefersReducedMotion() ||
      state.lastAnimatedScore === end ||
      typeof requestAnimationFrame !== 'function' ||
      typeof performance === 'undefined'
    ) {
      el.textContent = String(end);
      state.lastAnimatedScore = end;
      return;
    }
    const start = Number.isFinite(state.lastAnimatedScore) ? state.lastAnimatedScore : Math.max(0, end - 24);
    state.lastAnimatedScore = end;
    const dur = 366;
    const t0 = performance.now();
    const tick = (now) => {
      if (state.lastAnimatedScore !== end) {
        el._scoreRaf = 0;
        return;
      }
      const t = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = String(Math.round(start + (end - start) * eased));
      el._scoreRaf = t < 1 ? requestAnimationFrame(tick) : 0;
    };
    el._scoreRaf = requestAnimationFrame(tick);
  }

  function setTab(name) {
    state.tab = name;
    let activeBtn = null;
    document.querySelectorAll('.tab').forEach((b) => {
      const selected = b.dataset.tab === name;
      b.setAttribute('aria-selected', String(selected));
      b.tabIndex = selected ? 0 : -1;
      if (selected) activeBtn = b;
    });
    document.querySelectorAll('.panel').forEach((p) => {
      p.classList.toggle('is-active', p.id === `panel-${name}`);
    });
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    if (state.snap) {
      if (name === 'overview' && state.dirtyTabs.overview) {
        state.dirtyTabs.overview = false;
        const tabOpts = state.tabFirstMount.overview ? { instant: true } : {};
        state.tabFirstMount.overview = false;
        renderGoalCard(state.snap, tabOpts);
        renderHero(state.snap, tabOpts);
        renderAgentGroups(state.snap);
      } else if (name === 'members' && state.dirtyTabs.members) {
        state.dirtyTabs.members = false;
        state.tabFirstMount.members = false;
        renderMembersTab(state.snap);
      } else if (name === 'graph' && graphCtrl) {
        if (state.dirtyTabs.graph) {
          state.dirtyTabs.graph = false;
          state.tabFirstMount.graph = false;
          graphCtrl.update(state.snap);
        }
        requestAnimationFrame(() => graphCtrl.resize());
      } else if (name === 'jury') {
        const fr = state.snap.final_render;
        const frRev =
          fr && fr.ready === true
            ? String(fr.revision || fr.primary?.id || fr.primary?.name || 'ready').trim()
            : '';
        if (frRev && state.seenFinalRenderRev !== frRev) {
          state.seenFinalRenderRev = frRev;
          renderFocusIsland(state.snap);
          applyFocusVisibility();
        }
        if (state.dirtyTabs.jury) {
          state.dirtyTabs.jury = false;
          const tabOpts = state.tabFirstMount.jury ? { instant: true } : {};
          state.tabFirstMount.jury = false;
          renderJury(state.snap, tabOpts);
        }
      }
    }
    requestAnimationFrame(() => {
      updateTabIndicator(false);
      syncVisibleVideos();
    });
  }

  function resetRunScopedState(nextRunId = null) {
    state.runId = nextRunId;
    state.lastEtag = '';
    state.lastGoalSig = '';
    state.lastGroupsHtml = '';
    state.lastGroupsStructSig = '';
    state.lastMembersHtml = '';
    state.lastMembersStructSig = '';
    state.lastJuryHistorySig = '';
    state.lastJuryCurveHtml = '';
    state.dirtyTabs = { overview: true, members: true, graph: true, jury: true };
    state.tabFirstMount = { overview: true, members: true, graph: true, jury: true };
    state.lastAnnouncedRunStatus = '';
    closeRunSwitcher(false);
    if ($('juryCurveCard')?.dataset) delete $('juryCurveCard').dataset.juryScopeKey;
    $('juryCurveCard')?.classList.remove('is-pending', 'is-scored', 'is-settling');
    if ($('juryTimeline')?.dataset) delete $('juryTimeline').dataset.tlMode;
    $('juryTimeline')?.classList.remove('is-revealing');
    state.lastJuryTimelineHtml = '';
    state.previewSeq += 1;
    state.tasksOpen = null;
    state.overviewFilter = 'all';
    state.overviewGroupsOpen = {};
    state.juryHistoryOpen = false;
    state.juryHistoryRunOpen = {};
    state.openAgentId = null;
    state.openJudgeIdx = null;
    state.focusAgent = null;
    state.displayedFocusAgent = null;
    state.displayedFocusPayload = null;
    state.focusPointerInside = false;
    state.focusViaPointer = false;
    setFocusIslandExpanded(false, { instantTitle: true });
    focusScheduler.reset();
    bgNotifier.reset();
    state.lastAnimatedScore = null;
    state.chatCache.clear();
    state.seenFinalRenderRev = '';
    state.selectedFinalRenderId = '';
    state.finalRenderUrlCache.clear();
    state.finalRenderMediaSeq += 1;
    state.lastFinalRenderKey = '';
    state.lastFinalRenderSwitchSig = '';
    state.lastJuryNotesSig = '';
    state.lastPendingAttsSig = '';
    state.juryPendingAttachments = [];
    state.juryPinnedTimecode = '';
    state.jurySending = false;
    state.juryDeletingIds.clear();
    closeRenderLightbox(false);
    resetJuryComposerUi();
    setGoalCardOpen(false, { instant: true });
    setHeroCardOpen(false, { instant: true });
    setFinalRenderOpen(false, { instant: true });
    setJuryChatOpen(false, { instant: true });
    if (graphCtrl?.reset) graphCtrl.reset();
    else if (graphCtrl?.setScopeMode) graphCtrl.setScopeMode('current');
    syncSseSubscription();
  }

  function isNewLaunchTransition(prevSnap, nextSnap) {
    if (!prevSnap || !nextSnap || prevSnap.run_id !== nextSnap.run_id) return false;
    if (prevSnap.latest_run_id && nextSnap.latest_run_id && prevSnap.latest_run_id !== nextSnap.latest_run_id) {
      return true;
    }
    if (!prevSnap.jury_pending_new_run && Boolean(nextSnap.jury_pending_new_run)) {
      return true;
    }
    if (prevSnap.current_run_jury_done !== false && nextSnap.current_run_jury_done === false) {
      return true;
    }
    return prevSnap.status === 'cancelled' && nextSnap.status === 'running';
  }

  function setCollapseShellOpen(shell, open, opts = {}) {
    const isOpen = Boolean(open);
    if (!shell) return false;
    const wasOpen = shell.classList.contains('is-open');
    const instant = Boolean(opts && opts.instant) || prefersReducedMotion();
    if (!isOpen && typeof document !== 'undefined' && document.activeElement && shell.contains(document.activeElement)) {
      try { document.activeElement.blur(); } catch {}
    }
    if (instant) {
      shell.classList.add('no-anim');
      shell.classList.toggle('is-open', isOpen);
      shell.setAttribute('aria-hidden', String(!isOpen));
      shell.inert = !isOpen;
      void shell.offsetHeight;
      shell.classList.remove('no-anim');
      return wasOpen !== isOpen;
    }
    if (wasOpen !== isOpen) {
      if (isOpen) void shell.offsetHeight;
      shell.classList.toggle('is-open', isOpen);
    }
    shell.setAttribute('aria-hidden', String(!isOpen));
    shell.inert = !isOpen;
    return wasOpen !== isOpen;
  }

  function triggerShellEntrance(el) {
    if (!el || prefersReducedMotion()) return;
    if (el._enterTimer) {
      clearTimeout(el._enterTimer);
      el._enterTimer = 0;
    }
    el.classList.remove('is-entering');
    void el.offsetWidth;
    el.classList.add('is-entering');
    el._enterTimer = setTimeout(() => {
      el._enterTimer = 0;
      el.classList.remove('is-entering');
    }, 380);
  }

  function setGoalCardOpen(open, opts = {}) {
    const isOpen = Boolean(open);
    const shell = $('goalCardShell');
    const el = $('goalCard');
    if (shell) {
      setCollapseShellOpen(shell, isOpen, opts);
    } else if (el) {
      el.classList.toggle('hidden', !isOpen);
    }
  }

  function setHeroCardOpen(open, opts = {}) {
    const isOpen = Boolean(open);
    const shell = $('heroCardShell');
    const card = $('heroCard');
    if (shell) {
      setCollapseShellOpen(shell, isOpen, opts);
      if (card) {
        card.tabIndex = isOpen ? 0 : -1;
      }
    } else if (card) {
      card.classList.toggle('hidden', !isOpen);
      card.tabIndex = isOpen ? 0 : -1;
    }
  }

  function setFinalRenderOpen(open, opts = {}) {
    const isOpen = Boolean(open);
    const shell = $('juryFinalRenderShell');
    const card = $('juryFinalRender');
    if (shell) {
      setCollapseShellOpen(shell, isOpen, opts);
      if (card) {
        card.setAttribute('aria-hidden', String(!isOpen));
        card.inert = !isOpen;
      }
    } else if (card) {
      card.classList.toggle('hidden', !isOpen);
      card.setAttribute('aria-hidden', String(!isOpen));
      card.inert = !isOpen;
    }
  }

  function setJuryChatOpen(open, opts = {}) {
    const isOpen = Boolean(open);
    const shell = $('juryChatShell');
    const chatBox = $('juryChatBox');
    if (shell) {
      setCollapseShellOpen(shell, isOpen, opts);
      if (chatBox) {
        chatBox.setAttribute('aria-hidden', String(!isOpen));
        chatBox.inert = !isOpen;
      }
    } else if (chatBox) {
      chatBox.classList.toggle('hidden', !isOpen);
      chatBox.hidden = !isOpen;
      chatBox.setAttribute('aria-hidden', String(!isOpen));
      chatBox.inert = !isOpen;
    }
  }

  function sanitizeQuotaUiReason(raw, fallback = 'Provider quota limit reached') {
    const firstLine =
      String(raw || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0) || '';
    const cleaned = stripLongDashes(firstLine)
      .replace(/\bBearer\s+[A-Za-z0-9._\-]{8,}\b/gi, 'Bearer [redacted]')
      .replace(/\bAIza[0-9A-Za-z_\-]{12,}\b/g, '[redacted]')
      .replace(/\bsk-[A-Za-z0-9_\-]{12,}\b/g, '[redacted]')
      .replace(/\s*\([^()]*?(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/)[^()]*\)/gi, '')
      .replace(/[`"']?[A-Za-z]:\\[^\s`"')\]>,;]+[`"']?/g, '')
      .replace(/(?:^|(?<=[\s(`"']))\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/[^\s`"')\]>,;]+[`"']?/g, '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s:;,\-|·]+|[\s:;,|·]+$/g, '')
      .trim();
    const out = cleaned || stripLongDashes(String(fallback || 'Provider quota limit reached')).trim();
    if (out.length <= 160) return out;
    const slice = out.slice(0, 159);
    const sp = slice.lastIndexOf(' ');
    const cut = sp >= 84 ? slice.slice(0, sp) : slice;
    return `${cut.replace(/[\s,;:\-(["']+$/, '')}…`;
  }

  function normalizeUiQuotaPause(snap) {
    if (!snap || typeof snap !== 'object' || snap.status !== 'paused_quota') return null;
    const qp = snap.quota_pause && typeof snap.quota_pause === 'object' ? snap.quota_pause : {};
    const pickInt = (...vals) => {
      for (const v of vals) {
        if (v === null || v === undefined || v === '' || typeof v === 'boolean') continue;
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) return Math.round(n);
      }
      return null;
    };
    const pausedStage = stripLongDashes(String(qp.paused_stage ?? snap.paused_stage ?? '').trim()).slice(0, 64);
    const quotaReason = sanitizeQuotaUiReason(qp.quota_reason ?? snap.quota_reason ?? '', 'Provider quota limit reached');
    const resumeAtIso = String(qp.resume_at_iso ?? snap.resume_at_iso ?? '').trim();
    const pausedAtIso = String(qp.paused_at_iso ?? snap.paused_at_iso ?? snap.live_bar?.updated_at ?? '').trim();
    const resumeAfterS = pickInt(qp.resume_after_s, snap.resume_after_s);
    const quotaWaitAttempts = pickInt(qp.quota_wait_attempts, snap.quota_wait_attempts) ?? 0;
    const completedTracksCount =
      pickInt(
        qp.completed_tracks_count,
        snap.completed_tracks_count,
        Array.isArray(snap.completed_tracks) ? snap.completed_tracks.length : null
      ) ?? 0;
    const pendingTracksCount =
      pickInt(
        qp.pending_tracks_count,
        snap.pending_tracks_count,
        Array.isArray(snap.pending_tracks) ? snap.pending_tracks.length : null
      ) ?? 0;
    const autoResumeEnabled =
      typeof qp.auto_resume_enabled === 'boolean'
        ? qp.auto_resume_enabled
        : typeof snap.auto_resume_enabled === 'boolean'
          ? snap.auto_resume_enabled
          : Boolean(resumeAtIso || (resumeAfterS !== null && resumeAfterS > 0));
    return {
      paused_stage: pausedStage,
      quota_reason: quotaReason,
      resume_at_iso: resumeAtIso,
      resume_after_s: resumeAfterS,
      quota_wait_attempts: quotaWaitAttempts,
      completed_tracks_count: completedTracksCount,
      pending_tracks_count: pendingTracksCount,
      auto_resume_enabled: autoResumeEnabled,
      paused_at_iso: pausedAtIso,
    };
  }

  function formatQuotaStageLabel(rawStage) {
    const s = String(rawStage || '').trim().toLowerCase();
    if (!s) return 'Checkpoint saved';
    if (s.includes('stage_0') || s === 's0_init' || s === 'init') return 'Init';
    if (s.includes('stage_1') || s.includes('director') || s.includes('ground') || s === 'prep') return 'Prep';
    if (s.includes('stage_2_semi') || s.includes('semi') || s.includes('group')) return 'Groups';
    if (s.includes('stage_2_synth') || s.includes('synth') || s.includes('champion') || s.includes('finale') || s.includes('visual_ab')) return 'Champion';
    if (s.includes('stage_2') || s.includes('compete') || s.includes('tournoi') || s.includes('track')) return 'Tracks';
    if (s.includes('improve') || s.includes('revision')) return 'Revision';
    if (s.includes('stage_3') || s.includes('jury') || s.includes('judge')) return 'Jury';
    const pretty = stripLongDashes(s.replace(/[_-]+/g, ' ')).trim();
    return pretty ? pretty.charAt(0).toUpperCase() + pretty.slice(1) : 'Checkpoint saved';
  }

  function formatQuotaResumeEta(quotaPause, nowMs = Date.now()) {
    if (!quotaPause || typeof quotaPause !== 'object') {
      return { shortLabel: '', clockLabel: 'Waiting for quota reset', remainingS: null, targetClock: '' };
    }
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const resumeMs = quotaPause.resume_at_iso ? Date.parse(quotaPause.resume_at_iso) : NaN;
    const pausedMs = quotaPause.paused_at_iso ? Date.parse(quotaPause.paused_at_iso) : NaN;
    const rawAfterS =
      quotaPause.resume_after_s !== null &&
      quotaPause.resume_after_s !== undefined &&
      quotaPause.resume_after_s !== ''
        ? Number(quotaPause.resume_after_s)
        : NaN;

    let targetMs = NaN;
    let remainingS = null;
    if (Number.isFinite(resumeMs)) {
      targetMs = resumeMs;
      remainingS = Math.max(0, Math.ceil((resumeMs - now) / 1000));
    } else if (Number.isFinite(rawAfterS) && rawAfterS >= 0) {
      if (Number.isFinite(pausedMs)) {
        targetMs = pausedMs + rawAfterS * 1000;
        remainingS = Math.max(0, Math.ceil((targetMs - now) / 1000));
      } else {
        remainingS = Math.round(rawAfterS);
      }
    }

    const targetClock = Number.isFinite(targetMs) ? formatClockHHMM(targetMs) : '';
    const autoResume = quotaPause.auto_resume_enabled !== false;

    if (remainingS === null) {
      const pausedClk = Number.isFinite(pausedMs) ? formatClockHHMM(pausedMs) : '';
      return {
        shortLabel: '',
        clockLabel: pausedClk ? `${pausedClk} · Waiting for quota reset` : 'Waiting for quota reset',
        remainingS: null,
        targetClock: '',
      };
    }

    if (remainingS <= 0) {
      // Auto-resume fires within minutes; long past the target it was lost (app closed) and needs a manual resume.
      const resumingSoon = autoResume && !(now - targetMs > 10 * 60 * 1000);
      return {
        shortLabel: resumingSoon ? 'Soon' : 'Ready',
        clockLabel: resumingSoon ? 'Resuming soon' : 'Quota window reached · Ready to resume',
        remainingS: 0,
        targetClock,
      };
    }

    let durText = '';
    if (remainingS >= 3600) {
      const h = Math.floor(remainingS / 3600);
      const m = Math.floor((remainingS % 3600) / 60);
      durText = m > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}h`;
    } else if (remainingS >= 60) {
      const m = Math.floor(remainingS / 60);
      const s = remainingS % 60;
      durText = `${m}m ${String(s).padStart(2, '0')}s`;
    } else {
      durText = `${remainingS}s`;
    }

    const prefix = autoResume ? 'Resumes in' : 'Resets in';
    return {
      shortLabel: durText,
      clockLabel: targetClock ? `${prefix} ${durText} · ${targetClock}` : `${prefix} ${durText}`,
      remainingS,
      targetClock,
    };
  }

  // -------------------------------------------------------------------------
  // 1A: SINGLE-SURFACE APPLE DYNAMIC ISLAND BELOW TABS
  // Single elevated capsule morphs on hover/focus with instant 0ms collapse
  // on pointerleave, simultaneous dual-layer crossfade, and dwell coalescing.
  // -------------------------------------------------------------------------
  function buildFocusIslandPayload(snap, opts = {}) {
    const stripDashes = (v) =>
      typeof stripLongDashes === 'function'
        ? stripLongDashes(v)
        : String(v == null ? '' : v)
            .replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1-$2')
            .replace(/\s*[\u2013\u2014]\s*/g, ': ');

    const cleanCopy = (raw, maxLen = 220) => {
      const s = stripDashes(String(raw || ''))
        .replace(/^\[ARENA_TAG[^\]]*\]\s*/i, '')
        .replace(/^(APPROVE|REVISE|REJECT)\s*:\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!s) return '';
      if (s.length <= maxLen) return s;
      const slice = s.slice(0, maxLen - 1);
      const sp = slice.lastIndexOf(' ');
      const cut = sp >= Math.floor(maxLen * 0.55) ? slice.slice(0, sp) : slice;
      return `${cut.replace(/[\s,;:\-(["']+$/, '')}…`;
    };

    const pausedQuota = snap?.status === 'paused_quota';
    const quotaPause = pausedQuota ? normalizeUiQuotaPause(snap) : null;
    if (pausedQuota && quotaPause) {
      const nowMs = opts && Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
      const eta = formatQuotaResumeEta(quotaPause, nowMs);
      const stageLabel = formatQuotaStageLabel(quotaPause.paused_stage);
      const completedCount = quotaPause.completed_tracks_count;
      const pendingCount = quotaPause.pending_tracks_count;
      const trackParts = [];
      if (completedCount > 0 || pendingCount > 0) {
        trackParts.push(`${completedCount} done`);
        trackParts.push(`${pendingCount} pending`);
      }
      const metaParts = [stageLabel];
      if (trackParts.length > 0) metaParts.push(trackParts.join(' · '));
      if (quotaPause.quota_wait_attempts > 1) metaParts.push(`Attempt ${quotaPause.quota_wait_attempts}`);
      const finalMeta = metaParts.join(' · ');

      const cleanReason = quotaPause.quota_reason || 'Provider quota limit reached';
      const hasSavedMention = /\b(?:checkpoint|saved|preserved|resume)\b/i.test(cleanReason);
      const finalDetail = cleanCopy(
        hasSavedMention
          ? cleanReason
          : `${cleanReason.replace(/\.+$/, '')}. Checkpoint saved; completed tracks stay intact.`,
        180
      );

      const mascot =
        typeof packMascot === 'function'
          ? packMascot('directeur', 'var(--ar-tile-sleep)', 'Orchestrator', true)
          : { key: 'directeur', src: '', videoSrc: '', tile: 'var(--ar-tile-sleep)', shortRole: 'Orchestrator' };
      const mediaSig = `${mascot.videoSrc || mascot.src || ''}|${mascot.key || ''}|${mascot.tile || ''}`;
      const cueText = quotaPause.auto_resume_enabled === false ? 'Manual resume' : 'Auto-resume';
      const actionTitle = 'Paused for quota reset';
      const compactLabel = 'Quota paused';
      const ariaLabel = `${actionTitle}. ${eta.clockLabel}`;
      const signature = [
        '1',
        'paused_quota',
        quotaPause.paused_stage,
        cleanReason,
        quotaPause.resume_at_iso,
        String(quotaPause.resume_after_s ?? ''),
        String(quotaPause.quota_wait_attempts),
        String(completedCount),
        String(pendingCount),
        quotaPause.auto_resume_enabled ? '1' : '0',
        mediaSig,
        finalMeta,
        finalDetail,
      ].join('|');

      return {
        isLive: true,
        pausedQuota: true,
        quotaPause,
        needsUser: false,
        needsUserCount: 0,
        needsUserReason: '',
        renderReady: false,
        renderRevision: '',
        agent: null,
        agentId: '',
        agentKey: 'quota_pause',
        role: 'Orchestrator',
        stage: stageLabel,
        mascot,
        mediaSig,
        compactLabel,
        actionLabel: '',
        activeCount: 0,
        compactCountText: eta.shortLabel,
        activeBadgeText: eta.shortLabel ? `· ${eta.shortLabel}` : '· Quota paused',
        actionTitle,
        title: actionTitle,
        meta: finalMeta,
        detail: finalDetail,
        clock: eta.clockLabel,
        cueText,
        ariaLabel,
        signature,
      };
    }

    const looksRawPathOrCmd = (s) =>
      /^[A-Za-z]:\\/.test(s) ||
      /^\/[a-z]/i.test(s) ||
      /^(Build\s*&\s*Typecheck|npm run|python |node )/i.test(s);

    const isGenericAction = (s) =>
      /^(Working|Working in background|En cours|En cours de travail|Orchestrator active in this conversation)\.?$/i.test(
        String(s || '').trim()
      );

    const sameText = (a, b) => {
      const na = String(a || '').toLowerCase().replace(/[….!?\s]+$/g, '').trim();
      const nb = String(b || '').toLowerCase().replace(/[….!?\s]+$/g, '').trim();
      return Boolean(na && nb && na === nb);
    };

    const allAgents = Array.isArray(snap?.agents) ? snap.agents.filter((a) => a && !a.is_planned) : [];
    const stoppedRun = snap?.status === 'cancelled' || snap?.status === 'failed';
    const needsUserAgents = stoppedRun ? [] : allAgents.filter((a) => Boolean(a.needs_user));
    const runningAgents = stoppedRun ? [] : allAgents.filter((a) => a.status === 'running');
    const runningSubs = runningAgents.filter((a) => a.id !== 'live_lead' && a.raw_stage !== 'coordinator');

    let activeAg = null;
    if (needsUserAgents.length > 0) {
      const allTimed = needsUserAgents.every((a) => a.updated_at && Number.isFinite(Date.parse(a.updated_at)));
      if (allTimed && needsUserAgents.length > 1) {
        activeAg = needsUserAgents.reduce((best, cur) =>
          Date.parse(cur.updated_at) >= Date.parse(best.updated_at) ? cur : best
        );
      } else {
        const needsSubs = needsUserAgents.filter((a) => a.id !== 'live_lead' && a.raw_stage !== 'coordinator');
        activeAg = needsSubs[0] || needsUserAgents[0];
      }
    } else if (runningSubs.length > 0) {
      const allTimed = runningSubs.every((a) => a.updated_at && Number.isFinite(Date.parse(a.updated_at)));
      if (allTimed && runningSubs.length > 1) {
        activeAg = runningSubs.reduce((best, cur) =>
          Date.parse(cur.updated_at) >= Date.parse(best.updated_at) ? cur : best
        );
      } else {
        activeAg = runningSubs[runningSubs.length - 1];
      }
    } else {
      activeAg = runningAgents[runningAgents.length - 1] || allAgents[0] || null;
    }

    const reportedNeeds = Number(snap?.needs_user_count || 0);
    const needsUserCount =
      stoppedRun
        ? 0
        : Math.max(
            needsUserAgents.length,
            Number.isFinite(reportedNeeds) && reportedNeeds > 0 ? Math.floor(reportedNeeds) : 0
          );
    const needsUser = Boolean(!stoppedRun && activeAg && activeAg.needs_user);
    const needsUserReason = needsUser ? cleanCopy(activeAg?.needs_user_reason, 72) : '';

    const reportedActive = Number(snap?.live_bar?.active_agents_count || 0);
    const isLive = Boolean(
      snap &&
        !stoppedRun &&
        (needsUserCount > 0 || snap.status === 'running' || runningAgents.length > 0)
    );
    const fr = snap?.final_render && typeof snap.final_render === 'object' ? snap.final_render : null;
    const frRev =
      fr && fr.ready === true
        ? String(fr.revision || fr.primary?.id || fr.primary?.name || 'ready').trim()
        : '';
    const seenRev =
      opts && Object.prototype.hasOwnProperty.call(opts, 'seenFinalRenderRev')
        ? String(opts.seenFinalRenderRev || '')
        : typeof state !== 'undefined' && state
          ? String(state.seenFinalRenderRev || '')
          : '';
    const renderReady = Boolean(
      isLive &&
        !needsUser &&
        needsUserCount === 0 &&
        fr &&
        fr.ready === true &&
        frRev &&
        frRev !== seenRev
    );
    const activeCount =
      snap?.status === 'cancelled'
        ? 0
        : runningAgents.length > 0
          ? runningAgents.length
          : isLive && reportedActive > 0
            ? reportedActive
            : 0;

    const activeSleeping = activeAg
      ? typeof isAgentSleeping === 'function'
        ? isAgentSleeping(activeAg, snap)
        : Boolean((!isLive || activeAg.status === 'pending') && !activeAg.needs_user)
      : true;
    const mascot = renderReady
      ? typeof packMascot === 'function'
        ? packMascot('juge_design', 'var(--ar-tile-emerald)', 'Jury', false)
        : { key: 'juge_design', src: '', videoSrc: '', tile: 'var(--ar-tile-emerald)', shortRole: 'Jury' }
      : activeAg
        ? typeof mascotForAgent === 'function'
          ? mascotForAgent(activeAg, activeSleeping)
          : { key: 'directeur', src: '', videoSrc: '', tile: 'var(--ar-tile-gold)', shortRole: 'Orchestrator' }
        : typeof packMascot === 'function'
          ? packMascot('directeur', 'var(--ar-tile-sleep)', 'Orchestrator', true)
          : { key: 'directeur', src: '', videoSrc: '', tile: 'var(--ar-tile-sleep)', shortRole: 'Orchestrator' };

    const isJudge = activeAg
      ? typeof isJudgeAgent === 'function'
        ? isJudgeAgent(activeAg)
        : /jury|judge|juge|advocate|diable/i.test(`${activeAg.stage_id || ''} ${activeAg.raw_stage || ''} ${activeAg.role || ''}`)
      : false;

    const rawRole = activeAg ? String(activeAg.role || 'Orchestrator') : 'Orchestrator';
    const roleLabel = cleanCopy(
      activeAg ? (isJudge && typeof cleanJudgeTitle === 'function' ? cleanJudgeTitle(rawRole) : rawRole) : 'Orchestrator',
      56
    ) || 'Orchestrator';

    const isCoordinator = Boolean(
      !activeAg || activeAg.id === 'live_lead' || activeAg.raw_stage === 'coordinator' || /^orchestrator$/i.test(roleLabel)
    );

    let compactLabel = 'Orchestrator';
    if (!isCoordinator && activeAg) {
      compactLabel = cleanCopy(
        typeof shortAgentName === 'function' ? shortAgentName(activeAg.role) : roleLabel.slice(0, 15),
        18
      ) || 'Agent';
    }

    // Resolve crisp human-readable stage name
    let stageLabel = 'Idle';
    if (snap?.status === 'cancelled') {
      stageLabel = 'Cancelled';
    } else if (snap?.status === 'failed') {
      stageLabel = 'Failed';
    } else if (needsUser) {
      stageLabel = 'Needs you';
    } else if (isLive) {
      if (!activeAg || isCoordinator) {
        stageLabel = 'Live';
      } else {
        const rawSt = String(activeAg.raw_stage || '').toLowerCase();
        const stId = String(activeAg.stage_id || '').toLowerCase();
        const rLow = rawRole.toLowerCase();
        if (rawSt.includes('improve') || rLow.includes('improver')) stageLabel = 'Revision';
        else if (isJudge) stageLabel = 'Jury';
        else if (rawSt.includes('stage_2_semi') || rLow.includes('group synth') || rLow.includes('semifinal') || rLow.includes('demi-finaliste')) {
          stageLabel = 'Groups';
        } else if (
          rawSt.includes('stage_2_synth') ||
          rawSt.includes('visual_ab') ||
          stId === 's3_fusion_ab' ||
          stId === 'v4_3_finale' ||
          rLow.includes('champion') ||
          rLow.includes('synthesiz')
        ) {
          stageLabel = 'Champion';
        } else if (
          rawSt.includes('stage_2_focused') ||
          rawSt.includes('stage_2_single') ||
          rawSt.includes('stage_2_builder') ||
          rawSt.includes('stage_2_specialist') ||
          stId === 's2_focused' ||
          stId === 's2_single' ||
          stId === 's2_builder'
        ) {
          stageLabel = 'Focused';
        } else if (rawSt === 'subagent' || rawSt === 'subagent_pending') {
          stageLabel = 'Sub-agent';
        } else if (rawSt.includes('stage_2_compete') || stId === 's2_tournoi' || stId === 'v4_2_tournoi' || /^[wv]\d+\s*·/.test(rLow)) {
          stageLabel = 'Tracks';
        } else if (rawSt.includes('stage_1') || rawSt.includes('stage_0') || stId === 's1_director' || stId === 's0_init' || stId === 'v4_1_arch') {
          stageLabel = 'Prep';
        } else {
          stageLabel = 'Active';
        }
      }
    }

    const metaParts = [roleLabel];
    if (stageLabel && stageLabel.toLowerCase() !== roleLabel.toLowerCase()) {
      metaParts.push(stageLabel);
    }
    if (needsUser && needsUserCount > 1) {
      metaParts.push(`${needsUserCount} waiting`);
    } else if (isLive && activeCount > 0) {
      metaParts.push(`${activeCount} active`);
    }
    const meta = metaParts.join(' · ');

    const headlineFallback = cleanCopy(
      typeof shortHeadline === 'function'
        ? shortHeadline(snap)
        : snap?.status === 'cancelled'
          ? 'Run cancelled'
          : snap?.live_bar?.headline_fr || (isLive ? 'Running…' : 'Idle'),
      88
    );

    const rawLiveAct = cleanCopy(activeAg?.live_action_fr, 96);
    const rawDetail = cleanCopy(activeAg?.detail_fr, 220);
    const rawSummary = cleanCopy(activeAg?.summary_fr, 220);
    const usableDetail = rawDetail && !looksRawPathOrCmd(rawDetail) ? rawDetail : '';
    const usableSummary = rawSummary && !looksRawPathOrCmd(rawSummary) ? rawSummary : '';

    // Bold current execution action (#focusTitle)
    let title = '';
    if (snap?.status === 'cancelled') {
      title = 'Run cancelled';
    } else if (snap?.status === 'failed') {
      title = 'Run failed';
    } else if (needsUser) {
      title = needsUserReason || 'Action needed';
    } else if (rawLiveAct && !isGenericAction(rawLiveAct)) {
      title = rawLiveAct;
    } else if (usableDetail && !isGenericAction(usableDetail)) {
      title = cleanCopy(usableDetail, 88);
    } else if (rawLiveAct) {
      title = rawLiveAct;
    } else if (activeAg && typeof explainAgentMessage === 'function') {
      title = cleanCopy(explainAgentMessage(activeAg, snap), 88);
    } else if (usableSummary) {
      title = cleanCopy(usableSummary, 88);
    }
    if (!title) {
      title = needsUser ? 'Action needed' : headlineFallback || (isLive ? 'Working…' : 'Idle');
    }

    // Rich readable current work detail (#focusDetail) distinct from title whenever possible
    const tasks = Array.isArray(snap?.tasks) ? snap.tasks : [];
    const activeTask = tasks.find((t) => t && t.status === 'in_progress') || tasks.find((t) => t && t.status === 'pending') || null;
    const taskCopy = cleanCopy(activeTask?.summary || activeTask?.title || '', 180);
    const goalPending =
      typeof isGoalCardPending === 'function' ? isGoalCardPending(snap?.goal_card) : Boolean(snap?.goal_card?.is_pending);
    const goalSub = goalPending ? '' : cleanCopy(snap?.goal_card?.subtitle || snap?.goal_card?.title || '', 180);
    const roleFallback =
      activeAg && typeof describeAgentRoleSimple === 'function' ? cleanCopy(describeAgentRoleSimple(activeAg, snap), 180) : '';

    const detailCandidates = [
      needsUser && needsUserReason ? needsUserReason : '',
      usableDetail && !isGenericAction(usableDetail) ? usableDetail : '',
      usableSummary && !isGenericAction(usableSummary) ? usableSummary : '',
      rawLiveAct && !isGenericAction(rawLiveAct) ? rawLiveAct : '',
      needsUser ? 'Open chat to review and respond.' : '',
      taskCopy,
      goalSub,
      headlineFallback,
      roleFallback,
      usableDetail,
      usableSummary,
    ];
    let detail = '';
    for (const cand of detailCandidates) {
      if (cand && !sameText(cand, title)) {
        detail = cand;
        break;
      }
    }
    if (!detail) {
      detail = needsUser
        ? 'Open chat to review and respond.'
        : usableDetail || usableSummary || rawLiveAct || headlineFallback || (isLive ? 'Executing assigned work.' : 'Idle');
    }

    const clockSource =
      activeAg?.updated_at || snap?.live_bar?.updated_at || activeAg?.started_at || snap?.live_bar?.started_at || '';
    const elapsedVal = Number(snap?.live_bar?.elapsed_s ?? activeAg?.duration_s ?? 0);
    const clockFromTs = typeof formatClockHHMM === 'function' ? formatClockHHMM(clockSource) : '';
    const clockFromElapsed =
      elapsedVal > 0
        ? typeof formatMMSS === 'function'
          ? formatMMSS(elapsedVal)
          : `${Math.floor(elapsedVal / 60)}:${String(Math.floor(elapsedVal % 60)).padStart(2, '0')}`
        : '';
    const clock = clockFromTs || clockFromElapsed;

    const compactCountText =
      needsUser || renderReady
        ? ''
        : activeCount > 1
          ? `+${activeCount - 1}`
          : '';
    const activeBadgeText = needsUser
      ? needsUserCount > 1
        ? `· ${needsUserCount} need you`
        : '· Needs you'
      : renderReady
        ? '· Render ready'
        : activeCount > 1
          ? `· ${activeCount} active`
          : '';
    const renderFileLabel = renderReady ? cleanCopy(fr?.primary?.name || '', 40) : '';
    const finalCompactLabel = needsUser
      ? needsUserCount > 1
        ? `Needs you · ${needsUserCount}`
        : 'Needs you'
      : renderReady
        ? 'Render ready'
        : compactLabel;
    const actionLabel = needsUser ? 'Chat' : renderReady ? 'Jury' : '';
    const finalActionTitle = renderReady ? 'Final render ready' : title;
    const finalMeta = renderReady
      ? [
          renderFileLabel || (fr?.kind === 'video' ? 'Video deliverable' : 'Visual deliverable'),
          ...(activeCount > 0 ? [`${activeCount} active`] : []),
        ].join(' · ')
      : meta;
    const finalDetail = renderReady
      ? snap?.jury_chat_open === true
        ? 'Final visual deliverable is ready in the Jury tab. Click anywhere to inspect or add a fix note.'
        : 'Final visual deliverable is ready in the Jury tab. Click anywhere to inspect.'
      : detail;
    const finalClock = needsUser
      ? clock
        ? `${clock} · Action needed`
        : 'Action needed'
      : renderReady
        ? clock
          ? `${clock} · Jury stage`
          : 'Jury stage'
        : clock;
    const agentId = activeAg ? String(activeAg.id || '') : '';
    const agentKey = activeAg ? String(activeAg.id || activeAg.conversation_id || activeAg.role || '') : '';
    const mediaSig = `${mascot.videoSrc || mascot.src || ''}|${mascot.key || ''}|${mascot.tile || ''}`;
    const ariaLabel = renderReady
      ? 'Final render ready. Open Jury tab to inspect'
      : activeAg
        ? needsUser
          ? `Open ${roleLabel} chat (needs your input)`
          : activeAg.conversation_id
            ? `Open ${roleLabel} chat`
            : `View ${roleLabel} details`
        : 'Open active agent chat';

    const actionTitle = finalActionTitle;
    const signature = [
      isLive ? '1' : '0',
      needsUser ? '1' : '0',
      String(needsUserCount),
      needsUserReason,
      renderReady ? '1' : '0',
      renderReady ? frRev : '',
      agentKey,
      mediaSig,
      finalCompactLabel,
      String(activeCount),
      actionTitle,
      finalMeta,
      finalDetail,
    ].join('|');

    return {
      isLive,
      pausedQuota: false,
      quotaPause: null,
      needsUser,
      needsUserCount,
      needsUserReason,
      renderReady,
      renderRevision: renderReady ? frRev : '',
      agent: activeAg,
      agentId,
      agentKey,
      role: roleLabel,
      stage: renderReady ? 'Jury' : stageLabel,
      mascot,
      mediaSig,
      compactLabel: finalCompactLabel,
      actionLabel,
      activeCount,
      compactCountText,
      activeBadgeText,
      actionTitle,
      title: actionTitle,
      meta: finalMeta,
      detail: finalDetail,
      clock: finalClock,
      ariaLabel,
      signature,
    };
  }

  function createFocusCrossfadeScheduler(opts = {}) {
    const rawDwell = opts.dwellMs === undefined ? 850 : Number(opts.dwellMs);
    const dwellMs = Number.isFinite(rawDwell) && rawDwell >= 0 ? rawDwell : 850;
    const rawHover = opts.hoverDwellMs === undefined ? 1800 : Number(opts.hoverDwellMs);
    const hoverDwellMs =
      Number.isFinite(rawHover) && rawHover >= 0 ? Math.max(dwellMs, rawHover) : Math.max(dwellMs, 1800);
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    const setTimer =
      typeof opts.setTimer === 'function'
        ? opts.setTimer
        : typeof setTimeout === 'function'
          ? (fn, ms) => setTimeout(fn, ms)
          : () => 0;
    const clearTimer =
      typeof opts.clearTimer === 'function'
        ? opts.clearTimer
        : typeof clearTimeout === 'function'
          ? (id) => clearTimeout(id)
          : () => {};
    const onCommit = typeof opts.onCommit === 'function' ? opts.onCommit : () => {};

    let hasCommitted = false;
    let hovered = false;
    let committedPayload = null;
    let committedSig = '';
    let committedAgentKey = '';
    let lastCommitAt = -Infinity;
    let pendingPayload = null;
    let pendingTimerId = null;
    let pendingFireAt = 0;

    const getSig = (p) => {
      if (!p || typeof p !== 'object') return '';
      if (typeof p.signature === 'string') return p.signature;
      if (typeof p.sig === 'string') return p.sig;
      return JSON.stringify([
        p.agentKey || p.agentId || p.agent?.id || '',
        p.actionTitle || p.title || '',
        p.compactLabel || '',
        p.meta || '',
        p.detail || '',
        p.activeCount ?? '',
      ]);
    };

    const getAgentKey = (p) => {
      if (!p || typeof p !== 'object') return '';
      return String(p.agentKey || p.agentId || p.agent?.id || p.agent?.conversation_id || p.agent?.role || '');
    };

    const requiredDwellFor = (p) => {
      const nextKey = getAgentKey(p);
      const switchingAgent = Boolean(committedAgentKey && nextKey && nextKey !== committedAgentKey);
      return hovered && switchingAgent ? hoverDwellMs : dwellMs;
    };

    const clearPendingTimer = () => {
      if (pendingTimerId !== null) {
        clearTimer(pendingTimerId);
        pendingTimerId = null;
        pendingFireAt = 0;
      }
    };

    const emitCommit = (payload, instant, firstPaint) => {
      const now = nowFn();
      hasCommitted = true;
      committedPayload = payload;
      committedSig = getSig(payload);
      committedAgentKey = getAgentKey(payload);
      lastCommitAt = now;
      onCommit(payload, { instant: Boolean(instant), firstPaint: Boolean(firstPaint) });
    };

    const flushPending = () => {
      pendingTimerId = null;
      pendingFireAt = 0;
      const next = pendingPayload;
      pendingPayload = null;
      if (!next) return false;
      const nextSig = getSig(next);
      if (nextSig === committedSig) return false;
      const now = nowFn();
      const req = requiredDwellFor(next);
      const remaining = lastCommitAt + req - now;
      if (remaining > 1) {
        pendingPayload = next;
        pendingFireAt = lastCommitAt + req;
        pendingTimerId = setTimer(flushPending, remaining);
        return false;
      }
      emitCommit(next, false, false);
      return true;
    };

    const reschedulePendingIfNeeded = () => {
      if (!pendingPayload) return;
      const now = nowFn();
      const req = requiredDwellFor(pendingPayload);
      const targetAt = lastCommitAt + req;
      const remaining = targetAt - now;
      if (remaining <= 0) {
        clearPendingTimer();
        const next = pendingPayload;
        pendingPayload = null;
        if (getSig(next) !== committedSig) {
          emitCommit(next, false, false);
        }
        return;
      }
      if (pendingTimerId === null || pendingFireAt !== targetAt) {
        clearPendingTimer();
        pendingFireAt = targetAt;
        pendingTimerId = setTimer(flushPending, remaining);
      }
    };

    const push = (payload, pushOpts = {}) => {
      if (!payload || typeof payload !== 'object') return false;
      const nextSig = getSig(payload);

      // First paint is always immediate
      if (!hasCommitted) {
        clearPendingTimer();
        pendingPayload = null;
        emitCommit(payload, true, true);
        return true;
      }

      if (pushOpts.force) {
        clearPendingTimer();
        pendingPayload = null;
        if (nextSig === committedSig && !pushOpts.instant) return false;
        emitCommit(payload, Boolean(pushOpts.instant), false);
        return true;
      }

      // If latest update matches currently displayed state, cancel any superseded pending transition
      if (nextSig === committedSig) {
        clearPendingTimer();
        pendingPayload = null;
        committedPayload = payload;
        return false;
      }

      const now = nowFn();
      const req = requiredDwellFor(payload);
      const targetAt = lastCommitAt + req;
      const remaining = targetAt - now;

      if (remaining <= 0) {
        clearPendingTimer();
        pendingPayload = null;
        emitCommit(payload, Boolean(pushOpts.instant), false);
        return true;
      }

      // Coalesce rapid updates behind calm dwell window (always preserving the freshest payload)
      pendingPayload = payload;
      if (pendingTimerId === null || pendingFireAt !== targetAt) {
        clearPendingTimer();
        pendingFireAt = targetAt;
        pendingTimerId = setTimer(flushPending, remaining);
      }
      return false;
    };

    const setHovered = (nextHovered) => {
      const next = Boolean(nextHovered);
      if (hovered === next) return;
      hovered = next;
      reschedulePendingIfNeeded();
    };

    const flush = () => {
      clearPendingTimer();
      const next = pendingPayload;
      pendingPayload = null;
      if (!next || getSig(next) === committedSig) return false;
      emitCommit(next, false, false);
      return true;
    };

    const cancel = () => {
      clearPendingTimer();
      pendingPayload = null;
    };

    const reset = () => {
      clearPendingTimer();
      hasCommitted = false;
      committedPayload = null;
      committedSig = '';
      committedAgentKey = '';
      lastCommitAt = -Infinity;
      pendingPayload = null;
    };

    const getState = () => ({
      hasCommitted,
      hovered,
      committedPayload,
      pendingPayload,
      lastCommitAt,
    });

    return {
      push,
      schedule: push,
      update: push,
      setHovered,
      flush,
      cancel,
      reset,
      getState,
    };
  }

  function applyFocusCrossfade(slotEl, content, opts = {}) {
    if (!slotEl) return false;
    const isHtml = Boolean(opts.isHtml);
    const nextStr = content == null ? '' : String(content);
    const contentKey = opts.contentKey != null ? String(opts.contentKey) : nextStr;
    const nextSig = `${isHtml ? 'h' : 't'}:${contentKey}`;

    const toArray = (col) => (Array.isArray(col) ? col : Array.from(col || []));
    const directChildren = toArray(slotEl.children);
    let host = slotEl;
    let layers = directChildren.filter((c) => c && c.classList && c.classList.contains('xf-layer'));
    if (layers.length === 0) {
      const innerHost =
        directChildren.find((c) => c && c.classList && c.classList.contains('focus-xfade')) ||
        (typeof slotEl.querySelector === 'function' ? slotEl.querySelector('.focus-xfade') : null);
      if (innerHost) {
        host = innerHost;
        layers = toArray(host.children).filter((c) => c && c.classList && c.classList.contains('xf-layer'));
      }
    }

    if (layers.length < 2 && typeof document !== 'undefined' && typeof document.createElement === 'function') {
      if (host.classList) host.classList.add('focus-xfade');
      const hostChildren = toArray(host.children);
      const dotChild = hostChildren.find(
        (c) =>
          c &&
          c.classList &&
          (c.classList.contains('focus-live-dot') ||
            c.classList.contains('focus-tile-dot') ||
            c.classList.contains('row-dot'))
      );

      const makeLayer = (isCurrent) => {
        const sp = document.createElement('span');
        sp.className = isCurrent ? 'xf-layer is-current' : 'xf-layer';
        if (sp.classList) {
          sp.classList.add('xf-layer');
          if (isCurrent) sp.classList.add('is-current');
        }
        sp.setAttribute('aria-hidden', isCurrent ? 'false' : 'true');
        return sp;
      };

      if (layers.length === 0) {
        const seedText = !isHtml && hostChildren.length === 0 ? String(host.textContent || '').trim() : '';
        if (!dotChild) {
          host.innerHTML = '';
        } else {
          for (const n of toArray(host.childNodes || hostChildren)) {
            if (n !== dotChild && typeof n.remove === 'function') n.remove();
          }
        }
        const l0 = makeLayer(true);
        if (seedText) l0.textContent = seedText;
        const l1 = makeLayer(false);
        if (dotChild && typeof host.insertBefore === 'function') {
          host.insertBefore(l0, dotChild);
          host.insertBefore(l1, dotChild);
        } else {
          host.appendChild(l0);
          host.appendChild(l1);
        }
        layers = [l0, l1];
      } else {
        const l1 = makeLayer(false);
        if (dotChild && typeof host.insertBefore === 'function') {
          host.insertBefore(l1, dotChild);
        } else {
          host.appendChild(l1);
        }
        layers = [layers[0], l1];
      }
    }

    if (layers.length < 2) {
      if (slotEl.dataset && slotEl.dataset.xfSig === nextSig) return false;
      if (isHtml) slotEl.innerHTML = nextStr;
      else slotEl.textContent = nextStr;
      if (slotEl.dataset) slotEl.dataset.xfSig = nextSig;
      return true;
    }

    const currentLayer =
      layers.find((l) => l.classList && (l.classList.contains('is-current') || l.classList.contains('is-active'))) ||
      layers[0];
    const incomingLayer = layers.find((l) => l !== currentLayer) || layers[1];

    const prevSig = slotEl.dataset ? slotEl.dataset.xfSig || '' : '';
    if (prevSig === nextSig) return false;

    const prevRaw = isHtml
      ? String(currentLayer.innerHTML || '').trim()
      : String(currentLayer.textContent || '').trim();
    if (!prevSig && prevRaw === nextStr.trim() && nextStr.trim() !== '') {
      if (slotEl.dataset) slotEl.dataset.xfSig = nextSig;
      currentLayer.classList.add('is-current');
      currentLayer.classList.remove('is-leaving', 'is-entering', 'is-active');
      currentLayer.setAttribute('aria-hidden', 'false');
      incomingLayer.classList.remove('is-current', 'is-leaving', 'is-entering', 'is-active');
      incomingLayer.setAttribute('aria-hidden', 'true');
      return false;
    }

    const clearTimerFn =
      typeof opts.clearTimer === 'function'
        ? opts.clearTimer
        : typeof clearTimeout === 'function'
          ? (id) => clearTimeout(id)
          : () => {};
    const setTimerFn =
      typeof opts.setTimer === 'function'
        ? opts.setTimer
        : typeof setTimeout === 'function'
          ? (fn, ms) => setTimeout(fn, ms)
          : () => 0;
    if (slotEl._xfCleanupTimer) {
      clearTimerFn(slotEl._xfCleanupTimer);
      slotEl._xfCleanupTimer = 0;
    }

    const reducedMotion =
      opts.reducedMotion !== undefined ? Boolean(opts.reducedMotion) : prefersReducedMotion();

    const doInstant = Boolean(opts.instant) || reducedMotion || prevRaw.length === 0;
    if (slotEl.dataset) slotEl.dataset.xfSig = nextSig;

    if (doInstant) {
      if (isHtml) currentLayer.innerHTML = nextStr;
      else currentLayer.textContent = nextStr;
      currentLayer.classList.add('is-current');
      currentLayer.classList.remove('is-leaving', 'is-entering', 'is-active');
      currentLayer.setAttribute('aria-hidden', 'false');

      incomingLayer.classList.remove('is-current', 'is-leaving', 'is-entering', 'is-active');
      incomingLayer.setAttribute('aria-hidden', 'true');
      if (isHtml) {
        try {
          if (typeof incomingLayer.querySelectorAll === 'function') {
            incomingLayer.querySelectorAll('video').forEach((v) => v.pause && v.pause());
          }
        } catch {
          // ignore
        }
        incomingLayer.innerHTML = '';
      } else {
        incomingLayer.textContent = '';
      }
      return true;
    }

    // Snap incoming layer invisibly to resting entry baseline before simultaneous crossfade
    if (incomingLayer.style) incomingLayer.style.transition = 'none';
    incomingLayer.classList.remove('is-current', 'is-leaving', 'is-active');
    incomingLayer.classList.add('is-entering');
    if (isHtml) incomingLayer.innerHTML = nextStr;
    else incomingLayer.textContent = nextStr;
    void incomingLayer.offsetWidth;
    if (incomingLayer.style) incomingLayer.style.transition = '';

    currentLayer.classList.remove('is-current', 'is-entering', 'is-active');
    currentLayer.classList.add('is-leaving');
    currentLayer.setAttribute('aria-hidden', 'true');

    incomingLayer.classList.remove('is-leaving', 'is-entering', 'is-active');
    incomingLayer.classList.add('is-current');
    incomingLayer.setAttribute('aria-hidden', 'false');

    const cleanupMs = Math.max(0, Number(opts.cleanupMs ?? 340) || 0);
    slotEl._xfCleanupTimer = setTimerFn(() => {
      slotEl._xfCleanupTimer = 0;
      if (currentLayer.classList.contains('is-leaving') && !currentLayer.classList.contains('is-current')) {
        if (currentLayer.style) currentLayer.style.transition = 'none';
        currentLayer.classList.remove('is-leaving', 'is-entering');
        if (isHtml) {
          try {
            if (typeof currentLayer.querySelectorAll === 'function') {
              currentLayer.querySelectorAll('video').forEach((v) => v.pause && v.pause());
            }
          } catch {
            // ignore
          }
          currentLayer.innerHTML = '';
        } else {
          currentLayer.textContent = '';
        }
        void currentLayer.offsetWidth;
        if (currentLayer.style) currentLayer.style.transition = '';
      }
    }, cleanupMs);

    return true;
  }

  const focusScheduler = createFocusCrossfadeScheduler({
    dwellMs: 850,
    hoverDwellMs: 1800,
    onCommit: (payload, meta) => commitFocusIslandPayload(payload, meta),
  });

  function resolveFocusTitleText(payload, expanded) {
    if (!payload) return '';
    return expanded
      ? payload.actionTitle || payload.title || payload.compactLabel || ''
      : payload.compactLabel || payload.actionTitle || payload.title || '';
  }

  function syncFocusTitleForExpandState(expanded, instant = false) {
    const payload = state.displayedFocusPayload || focusScheduler.getState().committedPayload;
    const titleEl = $('focusTitle');
    if (!payload || !titleEl) return;
    applyFocusCrossfade(titleEl, resolveFocusTitleText(payload, expanded), {
      isHtml: false,
      instant: Boolean(instant),
    });
  }

  const FOCUS_HOVER_INTENT_MS = 180;
  let focusEnterTimer = 0;

  function cancelFocusEnterTimer() {
    if (focusEnterTimer) {
      clearTimeout(focusEnterTimer);
      focusEnterTimer = 0;
    }
  }

  function scheduleFocusExpandIntent(delayMs = FOCUS_HOVER_INTENT_MS) {
    cancelFocusEnterTimer();
    const waitMs = Math.max(0, Number(delayMs) || 0);
    if (waitMs === 0) {
      if (state.focusPointerInside && $('focusIslandShell')?.classList.contains('is-open')) {
        setFocusIslandExpanded(true);
      }
      return;
    }
    focusEnterTimer = setTimeout(() => {
      focusEnterTimer = 0;
      if (state.focusPointerInside && $('focusIslandShell')?.classList.contains('is-open')) {
        setFocusIslandExpanded(true);
      }
    }, waitMs);
  }

  function setFocusIslandExpanded(expanded, opts = {}) {
    const next = Boolean(expanded);
    const island = $('focusIsland');
    const prev = state.focusExpanded;
    state.focusExpanded = next;
    if (island) {
      island.classList.toggle('is-expanded', next);
      island.setAttribute('aria-expanded', String(next));
    }
    focusScheduler.setHovered(next);
    if (prev !== next) {
      const shellOpen = Boolean($('focusIslandShell')?.classList.contains('is-open'));
      syncFocusTitleForExpandState(next, Boolean(opts.instantTitle) || !shellOpen);
      syncVisibleVideos();
    }
  }

  function setFocusIslandOpen(open) {
    const isOpen = Boolean(open);
    const shell = $('focusIslandShell');
    const island = $('focusIsland');
    const wasOpen = Boolean(shell?.classList.contains('is-open'));
    if (shell) {
      shell.classList.toggle('is-open', isOpen);
      shell.setAttribute('aria-hidden', String(!isOpen));
      shell.inert = !isOpen;
    }
    if (island) {
      island.tabIndex = isOpen ? 0 : -1;
      if (!isOpen) {
        cancelFocusEnterTimer();
        state.focusPointerInside = false;
        state.focusViaPointer = false;
        island.classList.remove('is-needs-you', 'is-render-ready', 'is-paused-quota');
        setFocusIslandExpanded(false, { instantTitle: true });
        if (document.activeElement === island || (document.activeElement && island.contains(document.activeElement))) {
          island.blur();
        }
      } else if (!island.hasAttribute('aria-expanded')) {
        island.setAttribute('aria-expanded', 'false');
      }
    }
    if (!isOpen) {
      focusScheduler.reset();
    }
    if (wasOpen !== isOpen) {
      syncVisibleVideos();
    }
  }

  function applyFocusVisibility() {
    const hasRun = Boolean(state.runId && state.snap);
    if (!hasRun) return;
    $('appShell')?.classList.remove('hidden');
    const runningAgents = (state.snap.agents || []).filter((a) => a && !a.is_planned && a.status === 'running');
    const needsUserCount = getNeedsUserCount(state.snap);
    const isPausedQuota = state.snap.status === 'paused_quota';
    const isLiveNow =
      state.snap.status !== 'cancelled' &&
      state.snap.status !== 'failed' &&
      (isPausedQuota || needsUserCount > 0 || state.snap.status === 'running' || runningAgents.length > 0);
    setFocusIslandOpen(isLiveNow);
    syncQuotaEtaTimer();
  }

  let quotaEtaTimerId = 0;

  function stopQuotaEtaTimer() {
    if (quotaEtaTimerId) {
      clearInterval(quotaEtaTimerId);
      quotaEtaTimerId = 0;
    }
  }

  function updateQuotaEtaDisplay() {
    if (!state.snap || state.snap.status !== 'paused_quota') {
      stopQuotaEtaTimer();
      return;
    }
    const qp = normalizeUiQuotaPause(state.snap);
    if (!qp) return;
    const eta = formatQuotaResumeEta(qp, Date.now());
    const clkEl = $('focusClock');
    if (clkEl && clkEl.textContent !== eta.clockLabel) {
      clkEl.textContent = eta.clockLabel;
    }
    const badgeEl = $('focusActiveBadge');
    if (badgeEl) {
      const nextBadge = eta.shortLabel || '';
      if (badgeEl.textContent !== nextBadge) {
        badgeEl.textContent = nextBadge;
        badgeEl.classList.toggle('hidden', !nextBadge);
        badgeEl.setAttribute('aria-hidden', String(!nextBadge));
      }
    }
    if (state.displayedFocusPayload && state.displayedFocusPayload.pausedQuota) {
      state.displayedFocusPayload = {
        ...state.displayedFocusPayload,
        clock: eta.clockLabel,
        compactCountText: eta.shortLabel,
      };
    }
  }

  function syncQuotaEtaTimer() {
    const qp = state.snap?.status === 'paused_quota' ? normalizeUiQuotaPause(state.snap) : null;
    const hasTarget = Boolean(
      qp &&
        ((qp.resume_at_iso && Number.isFinite(Date.parse(qp.resume_at_iso))) ||
          (qp.resume_after_s !== null && qp.paused_at_iso && Number.isFinite(Date.parse(qp.paused_at_iso))))
    );
    if (!hasTarget || isHidden()) {
      stopQuotaEtaTimer();
      return;
    }
    if (!quotaEtaTimerId) {
      quotaEtaTimerId = setInterval(updateQuotaEtaDisplay, 1000);
    }
  }

  function commitFocusIslandPayload(payload, meta = {}) {
    if (!payload) return;
    const instant = Boolean(meta.instant);
    state.displayedFocusAgent = payload.agent || null;
    state.displayedFocusPayload = payload;

    const islandEl = $('focusIsland');
    if (islandEl) {
      islandEl.removeAttribute('title');
      islandEl.setAttribute('aria-label', payload.ariaLabel);
      islandEl.classList.toggle('is-needs-you', Boolean(payload.needsUser && !payload.pausedQuota));
      islandEl.classList.toggle('is-render-ready', Boolean(payload.renderReady && !payload.needsUser && !payload.pausedQuota));
      islandEl.classList.toggle('is-paused-quota', Boolean(payload.pausedQuota));
      if (payload.agentId) islandEl.dataset.agentId = payload.agentId;
      else delete islandEl.dataset.agentId;
    }

    const m = payload.mascot;
    const mediaHtml = mascotMediaHtml(m, m.shortRole);

    const tile = $('focusTile');
    if (tile) {
      tile.style.background = m.tile;
      applyFocusCrossfade(tile, mediaHtml, { isHtml: true, instant, contentKey: payload.mediaSig });
    }
    const titleEl = $('focusTitle');
    if (titleEl) {
      applyFocusCrossfade(titleEl, resolveFocusTitleText(payload, state.focusExpanded), {
        isHtml: false,
        instant,
      });
    }
    const metaEl = $('focusMeta');
    if (metaEl) {
      applyFocusCrossfade(metaEl, payload.meta, { isHtml: false, instant });
    }
    const detailEl = $('focusDetail');
    if (detailEl) {
      applyFocusCrossfade(detailEl, payload.detail, { isHtml: false, instant });
    }

    const badgeEl = $('focusActiveBadge');
    if (badgeEl) {
      const badgeText = payload.compactCountText || '';
      badgeEl.textContent = badgeText;
      badgeEl.classList.toggle('hidden', !badgeText);
      badgeEl.setAttribute('aria-hidden', String(!badgeText));
      badgeEl.removeAttribute('title');
    }
    const actionLabelEl = $('focusActionLabelText');
    if (actionLabelEl) {
      const nextActionLabel = payload.needsUser ? 'Chat' : 'Jury';
      if (actionLabelEl.textContent !== nextActionLabel) {
        actionLabelEl.textContent = nextActionLabel;
      }
    }
    const clkEl = $('focusClock');
    if (clkEl) {
      clkEl.textContent = payload.clock;
    }
    const cueEl = $('focusNeedsCue');
    if (cueEl) {
      const isNavCue = Boolean(!payload.pausedQuota && (payload.needsUser || payload.renderReady));
      const cueText = payload.pausedQuota
        ? payload.cueText || (payload.quotaPause?.auto_resume_enabled === false ? 'Manual resume' : 'Auto-resume')
        : payload.needsUser
          ? 'Open chat'
          : payload.renderReady
            ? 'Open Jury'
            : '';
      const cueSig = cueText ? `${isNavCue ? 'nav' : 'info'}:${cueText}` : '';
      if (!cueText) {
        if (cueEl.dataset.cueText || cueEl.innerHTML) {
          cueEl.innerHTML = '';
          delete cueEl.dataset.cueText;
        }
      } else if (cueEl.dataset.cueText !== cueSig) {
        cueEl.dataset.cueText = cueSig;
        cueEl.innerHTML = isNavCue
          ? `<span>${esc(cueText)}</span><svg class="focus-action-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M6 3.5L10.5 8L6 12.5"/></svg>`
          : `<span>${esc(cueText)}</span>`;
      }
    }

    if (payload.isLive) {
      if (payload.pausedQuota) announceStatus('FoxSwarm paused for quota reset.');
      else if (payload.needsUser) announceStatus(`${payload.role} needs your input: ${payload.actionTitle}`);
      else if (payload.renderReady) announceStatus('Final render ready in Jury tab.');
      else if (payload.actionTitle) announceStatus(`${payload.role}: ${payload.actionTitle}`);
    }

    syncVisibleVideos();
  }

  function renderFocusIsland(snap) {
    const payload = buildFocusIslandPayload(snap);
    state.focusAgent = payload.agent;

    if (!payload.isLive) {
      focusScheduler.reset();
      if (!$('focusIslandShell')?.classList.contains('is-open')) {
        commitFocusIslandPayload(payload, { instant: true });
      }
      return;
    }

    const schedState = focusScheduler.getState();
    if (schedState.hasCommitted && schedState.committedPayload?.signature === payload.signature) {
      if (payload.agent) state.displayedFocusAgent = payload.agent;
      state.displayedFocusPayload = payload;
      const clkEl = $('focusClock');
      if (clkEl && clkEl.textContent !== payload.clock) {
        clkEl.textContent = payload.clock;
      }
      const badgeEl = $('focusActiveBadge');
      if (badgeEl) {
        const badgeText = payload.compactCountText || '';
        if (badgeEl.textContent !== badgeText) {
          badgeEl.textContent = badgeText;
          badgeEl.classList.toggle('hidden', !badgeText);
          badgeEl.setAttribute('aria-hidden', String(!badgeText));
        }
      }
    }

    const urgentNeedsTransition = Boolean(
      payload.needsUser &&
        (!schedState.committedPayload?.needsUser || schedState.committedPayload?.agentKey !== payload.agentKey)
    );
    const renderReadyTransition =
      Boolean(payload.renderReady) !== Boolean(schedState.committedPayload?.renderReady) ||
      Boolean(payload.renderReady && schedState.committedPayload?.renderRevision !== payload.renderRevision);
    const pausedQuotaTransition =
      Boolean(payload.pausedQuota) !== Boolean(schedState.committedPayload?.pausedQuota);
    focusScheduler.push(
      payload,
      urgentNeedsTransition || renderReadyTransition || pausedQuotaTransition ? { force: true } : undefined
    );
    syncQuotaEtaTimer();
  }

  function openFocusIslandAgent() {
    const activePayload =
      state.displayedFocusPayload ||
      (typeof focusScheduler !== 'undefined' && focusScheduler?.getState
        ? focusScheduler.getState().committedPayload
        : null);
    if (activePayload?.pausedQuota) {
      if (state.tab !== 'overview') {
        setTab('overview');
        setFocusIslandExpanded(false);
      } else {
        setFocusIslandExpanded(!state.focusExpanded);
      }
      return;
    }
    if (activePayload?.renderReady && !activePayload?.needsUser) {
      if (activePayload.renderRevision) {
        state.seenFinalRenderRev = activePayload.renderRevision;
      }
      setFocusIslandExpanded(false);
      if (state.tab !== 'jury') setTab('jury');
      if (state.snap) {
        renderFinalRender(state.snap);
        renderFocusIsland(state.snap);
        applyFocusVisibility();
      }
      requestAnimationFrame(() => {
        const renderShell = $('juryFinalRenderShell');
        const renderCard = $('juryFinalRender');
        const isRenderOpen = renderShell
          ? renderShell.classList.contains('is-open')
          : Boolean(renderCard && !renderCard.classList.contains('hidden'));
        if (renderCard && isRenderOpen) {
          renderCard.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
        }
      });
      return;
    }
    const ag = state.displayedFocusAgent || state.focusAgent;
    if (!ag) return;
    if (ag.conversation_id && window.ArenaBridge.canOpenNativeConversation()) {
      window.ArenaBridge.openNativeConversation(ag.conversation_id);
      return;
    }
    // Fallback when running outside Sidecar or without a native conversation id: reveal agent drawer cleanly
    const isVisibleInOverview =
      isAgentNeedsUser(ag, state.snap) || (isAgentActivelyRunning(ag, state.snap) && !ag.is_historical);
    if (isVisibleInOverview) {
      if (state.tab !== 'overview') setTab('overview');
    } else {
      if (state.tab !== 'members') setTab('members');
      ensureAgentVisibleInMembers(ag, state.snap);
    }
    state.openAgentId = ag.id;
    state.lastGroupsHtml = '';
    state.lastMembersHtml = '';
    if (state.snap) {
      if (state.tab === 'members') {
        state.dirtyTabs.overview = true;
        renderMembersTab(state.snap);
      } else {
        state.dirtyTabs.members = true;
        renderAgentGroups(state.snap);
      }
    }
    requestAnimationFrame(() => {
      const scope = state.tab === 'members' ? $('membersRoot') : $('agentGroups');
      const wrap = scope?.querySelector(`[data-row-wrap="${CSS.escape(ag.id)}"]`);
      wrap?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    });
  }

  // -------------------------------------------------------------------------
  // SILENT BACKGROUND NOTIFIER (UNFOCUSED TITLE BADGE + PASSIVE NOTIFICATION)
  // -------------------------------------------------------------------------
  function createBackgroundNotifier(opts = {}) {
    const docRef = opts.document || opts.doc || (typeof document !== 'undefined' ? document : null);
    const isEnabled = typeof opts.isEnabled === 'function' ? opts.isEnabled : () => true;
    const isUnfocused =
      typeof opts.isUnfocused === 'function'
        ? opts.isUnfocused
        : () => {
            if (!docRef) return false;
            if (docRef.hidden) return true;
            if (typeof docRef.hasFocus === 'function') return !docRef.hasFocus();
            return false;
          };
    const getTitle =
      typeof opts.getTitle === 'function'
        ? opts.getTitle
        : () => (docRef ? String(docRef.title || '') : '');
    const setTitle =
      typeof opts.setTitle === 'function'
        ? opts.setTitle
        : (nextTitle) => {
            if (docRef) docRef.title = String(nextTitle || '');
          };
    const onNotify = typeof opts.onNotify === 'function' ? opts.onNotify : null;
    const onNotificationClick = typeof opts.onNotificationClick === 'function' ? opts.onNotificationClick : null;

    const getNotificationCtor = () => {
      if (Object.prototype.hasOwnProperty.call(opts, 'NotificationCtor')) return opts.NotificationCtor;
      if (Object.prototype.hasOwnProperty.call(opts, 'Notification')) return opts.Notification;
      return typeof Notification !== 'undefined' ? Notification : null;
    };

    const normalizeStatus = (s) => String(s || '').trim().toLowerCase();
    const isCompletedStatus = (snap, st) =>
      st === 'done' || st === 'approved' || (st !== 'running' && st !== 'cancelled' && st !== 'paused_quota' && Boolean(snap?.approved));
    const agentNeedKey = (ag) => String(ag?.id || ag?.conversation_id || ag?.role || '').trim();
    const extractNeedsAgents = (snap) => {
      const st = normalizeStatus(snap?.status);
      if (!snap || typeof snap !== 'object' || st === 'cancelled' || st === 'paused_quota') return [];
      const list = Array.isArray(snap.agents) ? snap.agents.filter((a) => a && !a.is_planned) : [];
      return list.filter((a) => Boolean(a.needs_user));
    };

    let hydrated = false;
    let lastRunId = '';
    let lastStatus = '';
    let seenNeedsUserIds = new Set();
    let originalTitle =
      typeof opts.baseTitle === 'string' && opts.baseTitle.trim()
        ? opts.baseTitle.trim()
        : getTitle().trim() || 'FoxSwarm';
    let activeBadgeTitle = '';
    let lastEvent = null;

    const clearTitle = () => {
      if (!activeBadgeTitle) return false;
      activeBadgeTitle = '';
      setTitle(originalTitle);
      return true;
    };

    const reset = () => {
      clearTitle();
      hydrated = false;
      lastRunId = '';
      lastStatus = '';
      seenNeedsUserIds = new Set();
      lastEvent = null;
    };

    const observe = (snap) => {
      if (!snap || typeof snap !== 'object') return null;
      const nextRunId = String(snap.run_id || '');
      const nextStatus = normalizeStatus(snap.status);
      const currentNeedsAgents = extractNeedsAgents(snap);
      const currentNeedsIds = new Set(currentNeedsAgents.map(agentNeedKey).filter(Boolean));

      // Suppress initial hydration snapshot and clean run switches (never fire on boot)
      if (!hydrated || (nextRunId && lastRunId && nextRunId !== lastRunId)) {
        hydrated = true;
        lastRunId = nextRunId;
        lastStatus = nextStatus;
        seenNeedsUserIds = currentNeedsIds;
        return null;
      }

      const newNeedsAgents = currentNeedsAgents.filter((ag) => {
        const k = agentNeedKey(ag);
        return Boolean(k) && !seenNeedsUserIds.has(k);
      });
      const wasRunning = lastStatus === 'running';
      const nowCompleted = isCompletedStatus(snap, nextStatus);
      const runCompletedTransition = wasRunning && nowCompleted;

      // Always advance tracking baseline so events seen while focused never replay later
      lastRunId = nextRunId || lastRunId;
      lastStatus = nextStatus;
      seenNeedsUserIds = currentNeedsIds;

      if (newNeedsAgents.length === 0 && !runCompletedTransition) {
        return null;
      }
      if (!isEnabled() || !isUnfocused()) {
        return null;
      }

      const kind = newNeedsAgents.length > 0 ? 'needs_user' : 'done';
      let titleText = '';
      let bodyText = '';
      let docTitle = '';
      const newNeedsIds = newNeedsAgents.map(agentNeedKey).filter(Boolean);

      if (!activeBadgeTitle) {
        const liveTitle = getTitle().trim();
        if (liveTitle) originalTitle = liveTitle;
      }

      if (kind === 'needs_user') {
        const firstAg = newNeedsAgents[0];
        const roleName = stripLongDashes(String(firstAg?.role || 'Agent').trim()) || 'Agent';
        const reason = stripLongDashes(String(firstAg?.needs_user_reason || '').trim());
        const totalNeedCount = Math.max(currentNeedsIds.size, newNeedsAgents.length);
        titleText = newNeedsAgents.length > 1 ? `${newNeedsAgents.length} agents need you` : `${roleName} needs you`;
        bodyText = reason || 'Open FoxSwarm to review and respond.';
        docTitle = `(${totalNeedCount}) Needs you · ${originalTitle}`;
      } else {
        const runTitle = stripLongDashes(String(snap.chat_title || snap.goal_card?.title || '').trim());
        const scorePart =
          snap.best_min_score != null && Number.isFinite(Number(snap.best_min_score))
            ? ` (${Math.round(Number(snap.best_min_score))}/100)`
            : '';
        titleText = `FoxSwarm finished${scorePart}`;
        bodyText = runTitle || 'Your FoxSwarm run is complete.';
        docTitle = `Done · ${originalTitle}`;
      }

      activeBadgeTitle = docTitle;
      setTitle(docTitle);

      let webNotified = false;
      const NotifCtor = getNotificationCtor();
      if (typeof NotifCtor === 'function' && NotifCtor.permission === 'granted') {
        try {
          const notif = new NotifCtor(titleText, {
            body: bodyText,
            tag: `foxswarm-${kind}-${lastRunId || 'run'}`,
          });
          webNotified = true;
          if (notif && typeof notif === 'object') {
            notif.onclick = () => {
              try {
                if (typeof window !== 'undefined' && typeof window.focus === 'function') window.focus();
                clearTitle();
                if (onNotificationClick) onNotificationClick({ type: kind, agentIds: newNeedsIds, snap });
                if (typeof notif.close === 'function') notif.close();
              } catch {
                // ignore focus errors
              }
            };
          }
        } catch {
          webNotified = false;
        }
      }

      const ev = {
        type: kind,
        title: titleText,
        body: bodyText,
        docTitle,
        agentIds: newNeedsIds,
        notified: webNotified,
      };
      lastEvent = ev;
      if (onNotify) {
        try {
          onNotify(ev);
        } catch {
          // ignore callback errors
        }
      }
      return ev;
    };

    const getState = () => ({
      hydrated,
      lastRunId,
      lastStatus,
      seenNeedsUserIds: Array.from(seenNeedsUserIds),
      originalTitle,
      activeBadgeTitle,
      lastEvent,
    });

    return {
      observe,
      update: observe,
      onSnapshot: observe,
      onFocus: clearTitle,
      clearTitle,
      reset,
      getState,
    };
  }

  const bgNotifier = createBackgroundNotifier({
    baseTitle: 'FoxSwarm',
    onNotificationClick: (ev) => {
      if (ev?.type === 'needs_user' && ev.agentIds?.[0] && state.snap) {
        const ag = (state.snap.agents || []).find((a) => a && a.id === ev.agentIds[0]);
        if (ag?.conversation_id && window.ArenaBridge.canOpenNativeConversation()) {
          window.ArenaBridge.openNativeConversation(ag.conversation_id);
        }
      }
    },
  });

  // -------------------------------------------------------------------------
  // HEADER (STATIC SWARM TITLE IN SIDECAR + GLOBAL MCP APP RUN SWITCHER + LIVE STATUS PILL)
  // -------------------------------------------------------------------------
  function canShowGlobalRunSwitcher() {
    const mode = typeof window.ArenaBridge?.getMode === 'function' ? window.ArenaBridge.getMode() : 'http';
    if (mode !== 'mcp-app') return false;
    if (typeof window !== 'undefined' && Boolean(window.sidecar)) return false;
    const cid = currentConversationId() || String(state.convId || '').trim();
    if (isStrictConversationScope(cid)) return false;
    return Array.isArray(state.runs) && state.runs.length > 1;
  }

  function closeRunSwitcher(restoreFocus = false) {
    const wasOpen = state.runSwitcherOpen;
    state.runSwitcherOpen = false;
    const pop = $('runSwitcherPopover');
    if (pop) {
      pop.classList.add('hidden');
      pop.hidden = true;
      pop.innerHTML = '';
    }
    const btn = $('runSwitcherBtn');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.removeAttribute('aria-controls');
      if (wasOpen && restoreFocus) {
        btn.focus({ preventScroll: true });
      }
    }
  }

  function renderRunSwitcherPopover() {
    const pop = $('runSwitcherPopover');
    if (!pop) return;
    if (!state.runSwitcherOpen || !canShowGlobalRunSwitcher()) {
      pop.classList.add('hidden');
      pop.hidden = true;
      pop.innerHTML = '';
      return;
    }
    const itemsHtml = state.runs
      .map((r) => {
        const rid = String(r?.run_id || '');
        if (!rid) return '';
        const isCurrent = rid === state.runId;
        const st = String(r?.status || '').toLowerCase();
        const dotCls =
          st === 'running'
            ? 'is-running'
            : st === 'done'
              ? 'is-done'
              : st === 'paused_quota'
                ? 'is-paused-quota'
                : st === 'failed'
                  ? 'is-failed'
                  : st === 'cancelled'
                    ? 'is-cancelled'
                    : '';
        const title = displayChatTitle(null, r) || cleanTitle(r?.raw_task || rid);
        const scoreNum =
          r?.best_min_score != null && r.best_min_score !== '' && Number.isFinite(Number(r.best_min_score))
            ? Math.round(Number(r.best_min_score))
            : null;
        const target = Number(r?.target_score || 93);
        const scoreTone = scoreNum == null ? '' : scoreNum >= target ? 'ok' : scoreNum >= 78 ? 'warn' : 'bad';
        const execMode = String(r?.execution_mode || '').toLowerCase();
        const modeText =
          execMode === 'focused'
            ? 'Focused'
            : execMode === 'parallel_builders' || execMode === 'parallel' || execMode === 'full'
              ? 'Parallel'
              : r?.is_continuous_chat
                ? 'Continuous'
                : '';
        const tsText = formatHistoryTimestamp(r?.updated_at || r?.finished_at || r?.started_at || r?.mtimeMs);
        return `
          <button type="button" class="run-switcher-item" role="option" aria-selected="${String(isCurrent)}" data-global-run-id="${esc(rid)}">
            <span class="run-switcher-dot ${dotCls}" aria-hidden="true"></span>
            <span class="run-switcher-main">
              <span class="run-switcher-name">${esc(title)}</span>
              <span class="run-switcher-meta">
                ${modeText ? `<span class="run-switcher-mode">${esc(modeText)}</span>` : ''}
                ${tsText ? `<span class="run-switcher-time tnum">${esc(tsText)}</span>` : ''}
              </span>
            </span>
            <span class="run-switcher-right">
              ${scoreNum != null ? `<span class="run-switcher-score ${scoreTone} tnum">${scoreNum}/100</span>` : ''}
            </span>
          </button>
        `;
      })
      .join('');
    pop.innerHTML = itemsHtml;
    pop.classList.remove('hidden');
    pop.hidden = false;
  }

  function toggleRunSwitcher(focusTarget = 'selected') {
    if (!canShowGlobalRunSwitcher()) {
      closeRunSwitcher(false);
      return;
    }
    if (state.runSwitcherOpen) {
      closeRunSwitcher(true);
      return;
    }
    state.runSwitcherOpen = true;
    const btn = $('runSwitcherBtn');
    if (btn) {
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-controls', 'runSwitcherPopover');
    }
    renderRunSwitcherPopover();
    requestAnimationFrame(() => {
      const pop = $('runSwitcherPopover');
      if (!pop || pop.classList.contains('hidden')) return;
      const target =
        focusTarget === 'first'
          ? pop.querySelector('.run-switcher-item')
          : pop.querySelector('.run-switcher-item[aria-selected="true"]') || pop.querySelector('.run-switcher-item');
      target?.focus?.({ preventScroll: true });
    });
  }

  function selectGlobalRun(nextRunId) {
    const rid = String(nextRunId || '').trim();
    closeRunSwitcher(true);
    if (!rid || rid === state.runId) return;
    const picked = state.runs.find((r) => r && r.run_id === rid) || null;
    state.userPinnedRunId = rid;
    resetRunScopedState(rid);
    announceStatus(`Switched to run: ${displayChatTitle(null, picked) || rid}`);
    refresh(true);
  }

  function renderHeader(snap) {
    const curRun = state.runs.find((r) => r.run_id === state.runId) || null;
    const fullTitle = displayChatTitle(snap, curRun) || 'FoxSwarm Session';
    const titleEl = $('sessionTitle');
    const showSwitcher = canShowGlobalRunSwitcher();
    if (titleEl) {
      if (showSwitcher) {
        titleEl.classList.add('is-switcher');
        let btn = $('runSwitcherBtn');
        if (!btn || !titleEl.contains(btn)) {
          titleEl.innerHTML = `
            <button type="button" id="runSwitcherBtn" class="run-switcher-btn" aria-expanded="${String(state.runSwitcherOpen)}"${state.runSwitcherOpen ? ' aria-controls="runSwitcherPopover"' : ''}>
              <span class="run-switcher-title">${esc(fullTitle)}</span>
              <svg class="run-switcher-chev" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
                <path d="M4.5 6.5 8 10l3.5-3.5"/>
              </svg>
            </button>
          `;
          btn = $('runSwitcherBtn');
        } else {
          const span = btn.querySelector('.run-switcher-title');
          if (span && span.textContent !== fullTitle) span.textContent = fullTitle;
          btn.setAttribute('aria-expanded', String(state.runSwitcherOpen));
          if (state.runSwitcherOpen) btn.setAttribute('aria-controls', 'runSwitcherPopover');
          else btn.removeAttribute('aria-controls');
        }
        if (btn && btn.title !== fullTitle) btn.title = fullTitle;
        if (titleEl.title !== fullTitle) titleEl.title = fullTitle;
        if (state.runSwitcherOpen) renderRunSwitcherPopover();
      } else {
        if (titleEl.classList.contains('is-switcher')) {
          titleEl.classList.remove('is-switcher');
          titleEl.textContent = fullTitle;
        } else if (titleEl.textContent !== fullTitle) {
          titleEl.textContent = fullTitle;
        }
        if (titleEl.title !== fullTitle) titleEl.title = fullTitle;
        if (state.runSwitcherOpen) closeRunSwitcher(false);
      }
    }

    const modeBadgeEl = $('modeBadge');
    if (modeBadgeEl) {
      const isFocusedMode = String(snap?.execution_mode || '').toLowerCase() === 'focused';
      modeBadgeEl.classList.toggle('hidden', !isFocusedMode);
      modeBadgeEl.setAttribute('aria-hidden', String(!isFocusedMode));
      if (isFocusedMode) {
        if (modeBadgeEl.textContent !== 'Focused') modeBadgeEl.textContent = 'Focused';
        modeBadgeEl.dataset.executionMode = 'focused';
        modeBadgeEl.title = 'Focused single-specialist execution mode';
      } else {
        if (modeBadgeEl.textContent) modeBadgeEl.textContent = '';
        delete modeBadgeEl.dataset.executionMode;
        modeBadgeEl.removeAttribute('title');
      }
    }

    const stEl = $('liveStatus');
    const st = snap.status || '';
    stEl.classList.toggle('is-running', st === 'running');
    stEl.classList.toggle('is-paused-quota', st === 'paused_quota');
    stEl.classList.toggle('is-done', st === 'done');
    stEl.classList.toggle('is-cancelled', st === 'cancelled');
    stEl.classList.toggle('is-failed', st === 'failed');
    const nextLiveLbl =
      st === 'running'
        ? 'Live'
        : st === 'paused_quota'
          ? 'Quota paused'
          : st === 'done'
            ? 'Done'
            : st === 'cancelled'
              ? 'Cancelled'
              : st === 'failed'
                ? 'Failed'
                : 'Idle';
    const liveLblEl = $('liveLabel');
    if (liveLblEl && liveLblEl.textContent !== nextLiveLbl) liveLblEl.textContent = nextLiveLbl;
    if (st && st !== state.lastAnnouncedRunStatus) {
      const prevSt = state.lastAnnouncedRunStatus;
      state.lastAnnouncedRunStatus = st;
      if (prevSt) {
        if (st === 'done') announceStatus('FoxSwarm run completed.');
        else if (st === 'failed') announceStatus('FoxSwarm run failed.');
        else if (st === 'cancelled') announceStatus('FoxSwarm run cancelled.');
        else if (st === 'paused_quota') announceStatus('FoxSwarm run paused for quota reset.');
      }
    }

    const realAgents = (snap.agents || []).filter((a) => a && !a.is_planned);
    const membersCountEl = $('membersTabCount');
    const nextMembersTxt = realAgents.length > 0 ? String(realAgents.length) : '';
    let tabCountsChanged = false;
    if (membersCountEl && membersCountEl.textContent !== nextMembersTxt) {
      membersCountEl.textContent = nextMembersTxt;
      tabCountsChanged = true;
    }
    const vCount = (snap.verdicts || []).length;
    const juryCountEl = $('juryTabCount');
    const nextJuryTxt = vCount > 0 ? String(vCount) : '';
    if (juryCountEl && juryCountEl.textContent !== nextJuryTxt) {
      juryCountEl.textContent = nextJuryTxt;
      tabCountsChanged = true;
    }
    if (tabCountsChanged) {
      requestAnimationFrame(() => updateTabIndicator(false));
    }
  }

  // -------------------------------------------------------------------------
  // TAB 1: OVERVIEW (GOAL + TASKS + JURY SCORE + AGENT GROUPS)
  // -------------------------------------------------------------------------
  const TILE_BY_MASCOT_KEY = {
    directeur: 'var(--ar-tile-gold)',
    studios: 'var(--ar-tile-honey)',
    ancrage: 'var(--ar-tile-teal)',
    codeur: 'var(--ar-tile-indigo)',
    designer: 'var(--ar-tile-mint)',
    visuel_ab: 'var(--ar-tile-silver)',
    fusionneur: 'var(--ar-tile-cyan)',
    juge_tech: 'var(--ar-tile-emerald)',
    juge_mondial: 'var(--ar-tile-gold)',
    juge_design: 'var(--ar-tile-sage)',
    avocat_diable: 'var(--ar-tile-coral)',
    repos: 'var(--ar-tile-sleep)',
  };

  function taskSpinnerSvg(size = 16) {
    return `<svg class="task-spinner-svg" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.75" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.75"/><circle class="task-spinner-arc" cx="8" cy="8" r="5.75" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-dasharray="14 23" transform="rotate(-90 8 8)"/></svg>`;
  }

  function taskStatusSvg(status) {
    if (status === 'done') {
      return '<svg class="icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" opacity="0.28"/><path d="M5.4 8.2 7.2 10l3.5-3.8"/></svg>';
    }
    if (status === 'in_progress') {
      return taskSpinnerSvg(16);
    }
    if (status === 'failed' || status === 'error') {
      return '<svg class="icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" opacity="0.3"/><path d="M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2"/></svg>';
    }
    return '<svg class="icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6" opacity="0.5"/></svg>';
  }

  function effectiveTaskStatus(rawSt, snap) {
    const st = rawSt || 'pending';
    return snap?.status !== 'running' && st === 'in_progress' ? 'pending' : st;
  }

  const GOAL_PHASE_DEFS = [
    { key: 'prep', label: 'Prep' },
    { key: 'builders', label: 'Builders' },
    { key: 'groups', label: 'Groups' },
    { key: 'champion', label: 'Champion' },
    { key: 'jury', label: 'Jury' },
  ];

  const GOAL_PHASE_KEY_MAP = {
    prep: 'prep',
    init: 'prep',
    stage_0: 'prep',
    stage_1: 'prep',
    builders: 'builders',
    tracks: 'builders',
    compete: 'builders',
    focused: 'builders',
    single: 'builders',
    builder: 'builders',
    specialist: 'builders',
    stage_2_compete: 'builders',
    stage_2_focused: 'builders',
    stage_2_single: 'builders',
    stage_2_builder: 'builders',
    stage_2_specialist: 'builders',
    s2_focused: 'builders',
    s2_single: 'builders',
    s2_builder: 'builders',
    groups: 'groups',
    semi: 'groups',
    group_synth: 'groups',
    wave_synth: 'groups',
    stage_2_semi: 'groups',
    champion: 'champion',
    synth: 'champion',
    fusion: 'champion',
    finale: 'champion',
    improve: 'champion',
    improver: 'champion',
    revision: 'champion',
    visual_ab: 'champion',
    stage_2_synth: 'champion',
    jury: 'jury',
    audit: 'jury',
    verdict: 'jury',
    stage_3: 'jury',
  };

  function resolveTaskAgentTarget(task, snap) {
    if (!task || typeof task !== 'object' || !snap || typeof snap !== 'object') return null;
    const rawAgents = Array.isArray(snap.agents) ? snap.agents : [];
    const realAgents = rawAgents.filter((a) => a && typeof a === 'object' && !a.is_planned && String(a.id || '').trim());
    const orderedAgents = [
      ...realAgents.filter((a) => !a.is_historical),
      ...realAgents.filter((a) => a.is_historical),
    ];
    const rawJudges = Array.isArray(snap.jury?.judges) ? snap.jury.judges : [];
    const realJudges = rawJudges.filter((j) => j && typeof j === 'object' && !j.is_planned && String(j.id || '').trim());
    if (orderedAgents.length === 0 && realJudges.length === 0) return null;

    const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const makeTarget = (kind, rec) => {
      const isJudge = kind === 'judge';
      const rawRole = String(rec.role || rec.judge || rec.name || task.agent_role || (isJudge ? 'Judge' : 'Agent')).trim();
      const cleanRole = stripLongDashes(isJudge ? cleanJudgeTitle(rawRole) : rawRole).trim() || (isJudge ? 'Judge' : 'Agent');
      const shortRole = stripLongDashes(shortAgentName(cleanRole)).trim() || (isJudge ? 'Judge' : 'Agent');
      return {
        kind,
        attr: isJudge ? 'data-click-judge' : 'data-click-agent',
        id: String(rec.id).trim(),
        role: cleanRole,
        shortRole,
        agent: rec,
      };
    };

    const explicitAgentId = String(task.agent_id || '').trim();
    const explicitJudgeId = String(task.judge_id || '').trim();
    if (explicitAgentId) {
      const agById = orderedAgents.find((a) => String(a.id).trim() === explicitAgentId);
      if (agById) return makeTarget('agent', agById);
      const jById = realJudges.find((j) => String(j.id).trim() === explicitAgentId);
      if (jById) return makeTarget('judge', jById);
      return null;
    }
    if (explicitJudgeId) {
      const jById = realJudges.find((j) => String(j.id).trim() === explicitJudgeId);
      if (jById) return makeTarget('judge', jById);
      const agById = orderedAgents.find((a) => String(a.id).trim() === explicitJudgeId);
      if (agById) return makeTarget('agent', agById);
      return null;
    }

    const taskId = String(task.id || '').trim();
    if (taskId && !/^step_/i.test(taskId)) {
      const agByTaskId = orderedAgents.find((a) => String(a.id).trim() === taskId);
      if (agByTaskId) return makeTarget('agent', agByTaskId);
      const jByTaskId = realJudges.find((j) => String(j.id).trim() === taskId);
      if (jByTaskId) return makeTarget('judge', jByTaskId);
    }

    const tRole = norm(task.agent_role);
    const tTitle = norm(task.title);
    const genericRoles = new Set(['', 'agent', 'step', 'task', 'user', 'solo', 'assistant']);

    if (tRole && !genericRoles.has(tRole)) {
      const exactAg = orderedAgents.find((a) => norm(a.role) === tRole);
      if (exactAg) return makeTarget('agent', exactAg);
      const exactJudge = realJudges.find((j) => norm(j.role || j.judge || j.name) === tRole);
      if (exactJudge) return makeTarget('judge', exactJudge);
    }

    const trackMatch = tRole.match(/^([wv]\d+)\s*\u00b7/i) || tTitle.match(/^([wv]\d+)\s*\u00b7/i);
    if (trackMatch) {
      const prefix = trackMatch[1].toLowerCase();
      const trackRe = new RegExp('^' + prefix + '\\s*\\u00b7', 'i');
      const trackAg = orderedAgents.find((a) => trackRe.test(String(a.role || '').trim()));
      if (trackAg) return makeTarget('agent', trackAg);
    }

    if (tRole && !genericRoles.has(tRole)) {
      const looksLikeJudgeRole =
        /juge|judge|jury|avocat|diable|devil|advocate|benchmark|mondial/.test(tRole) &&
        !tRole.includes('improver');
      if (looksLikeJudgeRole) {
        const fam = judgeFamily(tRole);
        if (fam) {
          const jAg = orderedAgents.find((a) => isJudgeAgent(a) && judgeFamily(a.role) === fam);
          if (jAg) return makeTarget('agent', jAg);
          const jRec = realJudges.find((j) => judgeFamily(j.role || j.judge || j.name) === fam);
          if (jRec) return makeTarget('judge', jRec);
        }
      }
      if (tRole.length >= 4) {
        const matchSub = (list, roleFn) => {
          const hits = list.filter((x) => {
            const xr = norm(roleFn(x));
            return xr.length >= 4 && !genericRoles.has(xr) && (xr.includes(tRole) || tRole.includes(xr));
          });
          if (hits.length === 1) return hits[0];
          const curHits = hits.filter((x) => !x.is_historical);
          return curHits.length === 1 ? curHits[0] : null;
        };
        const subAg = matchSub(orderedAgents, (a) => a.role);
        if (subAg) return makeTarget('agent', subAg);
        const subJ = matchSub(realJudges, (j) => j.role || j.judge || j.name);
        if (subJ) return makeTarget('judge', subJ);
      }
    }

    return null;
  }

  const GOAL_ORCHESTRATOR_ROLE_RE =
    /^(?:orchestrat(?:or|eur)|direct(?:eur|or)|chef\s+d['\u2019]?orchestre|coordinat(?:or|eur))(?:\s*\(solo\))?$/i;
  const GOAL_GENERIC_SOLO_ROLE_RE = /^(?:lead|live[\s_]+lead|agent|step|task|solo|user|assistant)$/i;
  const GOAL_COORDINATOR_IDS = new Set(['live_lead', 'stage_0_core', 'user_steering']);

  function isCoordinatorAgentRecord(rawAgent) {
    if (!rawAgent || typeof rawAgent !== 'object') return false;
    const rawAgentId = String(rawAgent.id || '').toLowerCase();
    return (
      GOAL_COORDINATOR_IDS.has(rawAgentId) ||
      String(rawAgent.raw_stage || '').toLowerCase() === 'coordinator'
    );
  }

  function isSoloOrchestratorChecklist(list, baseSnap, targets) {
    if (!Array.isArray(list) || list.length === 0) return false;
    if (baseSnap && baseSnap.is_solo_turn === true) return true;

    const rawAgents = Array.isArray(baseSnap?.agents) ? baseSnap.agents.filter((a) => a && typeof a === 'object') : [];
    const rawJudges = Array.isArray(baseSnap?.jury?.judges)
      ? baseSnap.jury.judges.filter((j) => j && typeof j === 'object')
      : [];
    const onlyCoordinatorAgents =
      rawAgents.length > 0 && rawAgents.every((a) => isCoordinatorAgentRecord(a)) && rawJudges.length === 0;

    let hasExplicitSoloIdentity = onlyCoordinatorAgents;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const target = targets[i] || null;

      const explicitPhase = String(t.phase || t.phase_key || '').toLowerCase().trim();
      if (explicitPhase && Object.prototype.hasOwnProperty.call(GOAL_PHASE_KEY_MAP, explicitPhase)) {
        return false;
      }
      const stageFields = [t.stage_id, t.raw_stage, t.stage]
        .map((v) => String(v || '').toLowerCase().trim())
        .filter(Boolean);
      if (stageFields.some((s) => s !== 'coordinator' && !GOAL_COORDINATOR_IDS.has(s))) {
        return false;
      }
      if (String(t.judge_id || '').trim()) return false;
      const explicitAgentId = String(t.agent_id || '').toLowerCase().trim();
      if (explicitAgentId && !GOAL_COORDINATOR_IDS.has(explicitAgentId)) return false;

      if (target) {
        if (target.kind === 'judge' || target.isJudge || !isCoordinatorAgentRecord(target.agent)) {
          return false;
        }
        hasExplicitSoloIdentity = true;
      }

      const mKey = typeof t.mascot_key === 'string' ? t.mascot_key.trim() : '';
      if (mKey && VALID_MASCOT_KEYS.has(mKey)) {
        if (mKey !== 'directeur' && mKey !== 'repos') return false;
        if (mKey === 'directeur') hasExplicitSoloIdentity = true;
      }

      if (/^[wv]\d+\s*\u00b7/i.test(String(t.title || '').trim())) return false;

      const isStepId = /^step_/i.test(String(t.id || t.task_id || '').trim());
      if (isStepId) hasExplicitSoloIdentity = true;

      const roleNorm = String(t.agent_role || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (roleNorm) {
        if (GOAL_ORCHESTRATOR_ROLE_RE.test(roleNorm)) {
          hasExplicitSoloIdentity = true;
        } else if (!GOAL_GENERIC_SOLO_ROLE_RE.test(roleNorm)) {
          return false;
        }
      } else if (!isStepId && mKey !== 'directeur' && !target && !onlyCoordinatorAgents) {
        return false;
      }
    }

    return hasExplicitSoloIdentity;
  }

  function classifyTaskPhase(task, matchedAgent) {
    const t = task && typeof task === 'object' ? task : {};
    const rawAgent =
      matchedAgent && typeof matchedAgent === 'object' && matchedAgent.agent && typeof matchedAgent.agent === 'object'
        ? matchedAgent.agent
        : matchedAgent && typeof matchedAgent === 'object'
          ? matchedAgent
          : null;

    const explicitPhaseRaw = String(t.phase || t.phase_key || '').toLowerCase().trim();
    if (explicitPhaseRaw && Object.prototype.hasOwnProperty.call(GOAL_PHASE_KEY_MAP, explicitPhaseRaw)) {
      return GOAL_PHASE_KEY_MAP[explicitPhaseRaw];
    }

    const tStageLow = [t.phase, t.stage_id, t.raw_stage, t.stage].map((v) => String(v || '')).join(' ').toLowerCase();
    const tRole = String(t.agent_role || '').toLowerCase();
    const tTitle = String(t.title || '').toLowerCase();
    const tId = [t.id, t.task_id, t.agent_id].map((v) => String(v || '')).join(' ').toLowerCase();
    const tText = tRole + ' ' + tTitle;

    const aStage = rawAgent
      ? [rawAgent.stage_id, rawAgent.raw_stage, rawAgent.id].map((v) => String(v || '')).join(' ').toLowerCase()
      : '';
    const aRole = rawAgent ? String(rawAgent.role || rawAgent.judge || rawAgent.name || '').toLowerCase() : '';
    const aText = aStage + ' ' + aRole;

    const isCoordinatorAgent = isCoordinatorAgentRecord(rawAgent);
    const hasSpecialistAgent = Boolean(rawAgent && !isCoordinatorAgent);
    const agentIsJudge = Boolean(
      matchedAgent?.kind === 'judge' ||
        matchedAgent?.isJudge ||
        (rawAgent && isJudgeAgent(rawAgent))
    );

    if (
      /(?:^|[_\-\s])improv(?:er|e|ing)(?:$|[_\-\s\d])/.test(tStageLow + ' ' + tText + ' ' + aText) ||
      /stage_2_synth|stage_3_synth|visual_ab|s3_fusion_ab|v4_3_finale/.test(tStageLow + ' ' + aStage)
    ) {
      return 'champion';
    }

    if (
      /stage_2_semi|group_synth|wave_synth/.test(tStageLow + ' ' + tId + ' ' + aStage) ||
      /(?:^|[_\-\s])semi(?:$|[_\-\s\d])/.test(tStageLow + ' ' + aStage) ||
      /group synth|wave synth|group synthesis|semifinal|demi-finaliste/.test(tText + ' ' + aRole)
    ) {
      return 'groups';
    }

    if (
      /stage_2_compete|stage_2_focused|stage_2_single|stage_2_builder|stage_2_specialist|s2_tournoi|s2_focused|s2_single|s2_builder|v4_2_tournoi|planned_track_/.test(tStageLow + ' ' + tId + ' ' + aStage) ||
      /^[wv]\d+\s*\u00b7/.test(tRole.trim()) ||
      /^[wv]\d+\s*\u00b7/.test(tTitle.trim()) ||
      /^[wv]\d+\s*\u00b7/.test(aRole.trim())
    ) {
      return 'builders';
    }

    if (
      agentIsJudge ||
      /stage_3|s4_jury|v4_4_jury|v4_5_audit/.test(tStageLow + ' ' + aStage) ||
      /judge/.test(String(rawAgent?.raw_stage || t.raw_stage || '').toLowerCase())
    ) {
      return 'jury';
    }

    if (hasSpecialistAgent) {
      const bucket = classifyOverviewBucket(rawAgent);
      if (bucket === 'tracks') return 'builders';
      if (bucket === 'groups' || bucket === 'champion' || bucket === 'jury' || bucket === 'prep') {
        return bucket;
      }
    }

    if (/champion|synthesiz|fusion|grand(?:e)? finale|integrator|visual a\/b|s\u00e9lecteur|selecteur|selector/.test(tText)) {
      return 'champion';
    }
    if (/\bjuge\b|\bjudge\b|\bjury\b|avocat|diable|\bdevil\b|\badvocate\b|world benchmark|benchmark mondial|\bverdict\b|\baudit\b/.test(tText)) {
      return 'jury';
    }
    if (/\bbuilder\b|\btrack\b|\bpiste\b|\bspecialist\b|\bfocused\b|sub-?agent|parallel module/.test(tText) || /compete|tournoi|subagent|focused|builder|specialist|single/.test(tStageLow)) {
      return 'builders';
    }
    if (/directeur|director|orchestr|routeur|\brouter\b|d\u00e9tecteur|detecteur|studios|\bground(?:ing)?\b|ancrage|research|r\u00e9f\u00e9rence|reference|sharpen|aff\u00fbt|affut|\bbrief\b|\bplan\b|preflight|architect/.test(tText)) {
      return 'prep';
    }

    const mKey = typeof t.mascot_key === 'string' ? t.mascot_key.trim() : '';
    if (VALID_MASCOT_KEYS.has(mKey)) {
      if (mKey === 'juge_tech' || mKey === 'juge_mondial' || mKey === 'juge_design' || mKey === 'avocat_diable') return 'jury';
      if (mKey === 'fusionneur' || mKey === 'visuel_ab') return 'champion';
    }

    return 'prep';
  }

  function groupGoalTasksByPhase(tasks, snap, isRunning) {
    const list = Array.isArray(tasks) ? tasks : [];
    if (list.length === 0) {
      return { grouped: false, phases: [], items: [], sig: '' };
    }
    const baseSnap = snap && typeof snap === 'object' ? snap : {};
    const effSnap =
      typeof isRunning === 'boolean'
        ? { ...baseSnap, status: isRunning ? 'running' : baseSnap.status === 'running' ? 'done' : (baseSnap.status || '') }
        : baseSnap;
    const normalized = list.map((raw) => (raw && typeof raw === 'object' ? raw : {}));
    const targets = normalized.map((task) => resolveTaskAgentTarget(task, baseSnap));
    const soloChecklist = isSoloOrchestratorChecklist(normalized, baseSnap, targets);
    const buckets = new Map(GOAL_PHASE_DEFS.map((d) => [d.key, []]));
    const items = [];
    for (let index = 0; index < normalized.length; index++) {
      const task = normalized[index];
      const target = targets[index];
      const phase = soloChecklist ? 'prep' : classifyTaskPhase(task, target || null);
      const status = effectiveTaskStatus(task.status, effSnap);
      const entry = { task, index, status, target, phase };
      items.push(entry);
      if (!buckets.has(phase)) buckets.set(phase, []);
      buckets.get(phase).push(entry);
    }
    const phases = [];
    for (const def of GOAL_PHASE_DEFS) {
      const pItems = buckets.get(def.key) || [];
      if (pItems.length === 0) continue;
      const done = pItems.filter((it) => it.status === 'done').length;
      const total = pItems.length;
      phases.push({
        key: def.key,
        label: def.label,
        done,
        total,
        isDone: done === total && total > 0,
        items: pItems,
      });
    }
    const grouped = !soloChecklist && phases.length >= 2;
    const sig = JSON.stringify([
      grouped,
      phases.map((p) => [p.key, p.done, p.total]),
      items.map((it) => [
        it.index,
        it.phase,
        it.status,
        it.target
          ? `${it.target.attr}:${it.target.id}:${it.target.role}:${it.target.shortRole}:${it.target.agent?.mascot_key || ''}`
          : '',
      ]),
    ]);
    return { grouped, phases, items, sig };
  }

  function renderGoalCard(snap, opts = {}) {
    const el = $('goalCard');
    const shell = $('goalCardShell');
    if (!el) return;
    const goal = snap.goal_card || {
      title: displayChatTitle(snap),
      subtitle: shortHeadline(snap),
      is_pending: false,
    };
    const tasks = Array.isArray(snap.tasks) ? snap.tasks : [];
    const goalPending = isGoalCardPending(goal);
    if (goalPending) {
      setGoalCardOpen(false, opts);
      state.lastGoalSig = '';
      return;
    }
    const titleTxt = String(goal.title || displayChatTitle(snap) || '').trim();
    const subTxt = String(goal.subtitle || '').trim();
    if (!titleTxt && tasks.length === 0) {
      setGoalCardOpen(false, opts);
      state.lastGoalSig = '';
      return;
    }

    const wasOpen = shell ? shell.classList.contains('is-open') : !el.classList.contains('hidden');
    const isTasksOpen = state.tasksOpen === null ? tasks.length <= 5 : Boolean(state.tasksOpen);
    const isRunning = snap.status === 'running';
    const goalGroups =
      tasks.length > 0
        ? groupGoalTasksByPhase(tasks, snap, isRunning)
        : { grouped: false, phases: [], items: [], sig: '' };
    const hasSubAgents = (snap.agents || []).some(
      (a) => a && !a.is_planned && a.id !== 'live_lead' && a.raw_stage !== 'coordinator'
    );
    const goalSig = JSON.stringify([titleTxt, subTxt, snap.status || '', isRunning, hasSubAgents, tasks, goalGroups.sig]);
    if (goalSig === state.lastGoalSig) {
      if (!wasOpen) {
        setGoalCardOpen(true, opts);
      }
      const col = $('tasksCollapse');
      const btn = $('tasksToggleBtn');
      if (col) col.classList.toggle('is-open', isTasksOpen);
      if (btn) btn.setAttribute('aria-expanded', String(isTasksOpen));
      return;
    }
    state.lastGoalSig = goalSig;

    let tasksBlockHtml = '';
    if (tasks.length > 0) {
      const doneCount = goalGroups.items.filter((it) => it.status === 'done').length;
      const inProgCount = isRunning ? goalGroups.items.filter((it) => it.status === 'in_progress').length : 0;
      const progPct = Math.min(100, Math.round(((doneCount + inProgCount * 0.35) / tasks.length) * 100));
      const taskWord = tasks.length === 1 ? 'task' : 'tasks';
      const allDone = doneCount === tasks.length;
      const isTasksActive = isRunning && !allDone;
      const toggleIconHtml = allDone
        ? '<span class="tasks-badge-done" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.3 5 8.8 9.5 3.4"/></svg></span>'
        : isTasksActive
          ? `<span class="tasks-spinner-ico" aria-hidden="true">${taskSpinnerSvg(16)}</span>`
          : '<span class="tasks-idle-ico" aria-hidden="true"><svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.75" opacity="0.55"/></svg></span>';
      const toggleLabelHtml = `${doneCount} of ${tasks.length} ${esc(taskWord)}<span class="tasks-done-word"> done</span>`;

      const renderTaskItemHtml = (entry) => {
        const t = entry.task;
        const st = entry.status;
        const target = entry.target;
        const rawMKey = typeof t.mascot_key === 'string' ? t.mascot_key.trim() : '';
        const roleForFallback = String(t.agent_role || '').trim();
        const targetIsSpecialist = Boolean(
          target && target.agent && (target.kind === 'judge' || !isCoordinatorAgentRecord(target.agent))
        );
        const mKey = targetIsSpecialist
          ? target.kind === 'judge'
            ? mascotForJudge(target.agent, false).key
            : mascotForAgent(target.agent, false).key
          : VALID_MASCOT_KEYS.has(rawMKey)
            ? rawMKey
            : target && target.agent
              ? mascotForAgent(target.agent, false).key
              : roleForFallback
                ? mascotForAgent({ role: roleForFallback, stage_id: t.stage_id, raw_stage: t.raw_stage }, false).key
                : hasSubAgents
                  ? mascotForAgent({ role: t.title, stage_id: t.stage_id, raw_stage: t.raw_stage }, false).key
                  : 'directeur';
        const tileBg = Object.prototype.hasOwnProperty.call(TILE_BY_MASCOT_KEY, mKey)
          ? TILE_BY_MASCOT_KEY[mKey]
          : mascotMetaForKey(mKey).tile;
        const isRec = Boolean(t.recovered_by_integrator && st === 'done');
        const rawSub = isRec
          ? String(t.detail || t.summary || 'Recovered by Integrator').trim() || 'Recovered by Integrator'
          : String(t.summary || t.detail || '').trim();
        const subTxt = isRec && /stalled/i.test(rawSub) ? 'Recovered by Integrator' : rawSub;
        const showSummary = Boolean(subTxt) && subTxt.toLowerCase() !== String(t.title || '').toLowerCase();
        const fallbackRole = roleForFallback || 'Agent';
        const opensChat = Boolean(
          target && (
            target.kind === 'agent' ||
            (snap.agents || []).some((a) => a && !a.is_planned && String(a.id) === String(target.id))
          )
        );
        const actLabel = target ? (opensChat ? `Open ${target.role} chat` : `Open ${target.role} in Jury`) : '';
        const actTitle = target ? (opensChat ? `${target.role} - Open chat` : `${target.role} - Open Jury`) : '';
        const mascotHtml = target
          ? `<button type="button" class="task-mascot task-mascot-btn" ${target.attr}="${esc(target.id)}" aria-label="${esc(actLabel)}" title="${esc(actTitle)}" style="background:${esc(tileBg)}"><img src="${esc(mascotSrc(mKey, false))}" alt=""><span class="task-agent-tag">${esc(target.shortRole)}</span></button>`
          : `<span class="task-mascot" style="background:${esc(tileBg)}" title="${esc(fallbackRole)}"><img src="${esc(mascotSrc(mKey, false))}" alt="${esc(fallbackRole)}"></span>`;
        return `
            <li class="task-item task-row${st === 'done' ? ' is-done' : ''}${isRec ? ' is-recovered' : ''}">
              <span class="task-status-ico ${esc(st)}${isRec ? ' is-recovered' : ''}"${isRec ? ' title="Recovered by Integrator"' : ''}>${taskStatusSvg(st)}</span>
              <div class="task-body">
                <div class="task-title">${esc(t.title || 'Step')}</div>
                ${showSummary ? `<div class="task-summary${isRec ? ' task-recovered-sub' : ''}">${esc(subTxt)}</div>` : ''}
              </div>
              ${mascotHtml}
            </li>
          `;
      };
      const listItemsHtml = goalGroups.grouped
        ? goalGroups.phases
            .map((ph) => {
              const headHtml = `<li class="task-phase-head${ph.isDone ? ' is-done' : ''}" role="presentation" data-phase="${esc(ph.key)}"><span class="task-phase-title">${esc(ph.label)}</span><span class="task-phase-count tnum">${ph.done}/${ph.total}</span></li>`;
              return headHtml + ph.items.map(renderTaskItemHtml).join('');
            })
            .join('')
        : goalGroups.items.map(renderTaskItemHtml).join('');

      tasksBlockHtml = `
        <div class="goal-tasks-sep"></div>
        <button type="button" id="tasksToggleBtn" class="tasks-toggle" aria-expanded="${String(isTasksOpen)}" aria-controls="tasksCollapse">
          <span class="tasks-toggle-main">
            ${toggleIconHtml}
            <span class="tasks-toggle-label tnum">${toggleLabelHtml}</span>
          </span>
          <span class="tasks-toggle-right">
            <span class="tasks-prog-track" aria-hidden="true"><span class="tasks-prog-fill" style="transform:scaleX(${(progPct / 100).toFixed(3)})"></span></span>
            <svg class="tasks-chev" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4.5 6.5 8 10l3.5-3.5"/>
            </svg>
          </span>
        </button>
        <div id="tasksCollapse" class="tasks-collapse ${isTasksOpen ? 'is-open' : ''}">
          <div class="tasks-collapse-inner">
            <ul class="tasks-list">${listItemsHtml}</ul>
          </div>
        </div>
      `;
    }

    const showSub = subTxt && subTxt.toLowerCase() !== titleTxt.toLowerCase();
    el.innerHTML = `
      <div class="goal-eyebrow">Goal</div>
      <h2 class="goal-title">${esc(titleTxt)}</h2>
      ${showSub ? `<p class="goal-sub${isRunning ? ' is-shimmer' : ''}">${esc(subTxt)}</p>` : ''}
      ${tasksBlockHtml}
    `;

    $('tasksToggleBtn')?.addEventListener('click', () => {
      const curOpen = state.tasksOpen === null ? tasks.length <= 5 : Boolean(state.tasksOpen);
      state.tasksOpen = !curOpen;
      $('tasksToggleBtn')?.setAttribute('aria-expanded', String(state.tasksOpen));
      $('tasksCollapse')?.classList.toggle('is-open', state.tasksOpen);
    });

    if (!wasOpen) {
      setGoalCardOpen(true, opts);
    }
  }

  function resolveOverviewHeroScore(snap) {
    if (!snap || typeof snap !== 'object') return null;
    const candidates = [
      snap.best_min_score,
      snap.jury?.latest_round_score,
      snap.jury?.best_min_score,
      snap.jury?.min_score,
      snap.jury?.score,
    ];
    for (const raw of candidates) {
      if (raw !== null && raw !== undefined && raw !== '' && typeof raw !== 'boolean') {
        const num = Number(raw);
        if (Number.isFinite(num)) return Math.round(num);
      }
    }
    const verdicts = Array.isArray(snap.verdicts) ? snap.verdicts : [];
    const vScores = verdicts
      .map((v) =>
        v && v.score !== null && v.score !== undefined && v.score !== '' && typeof v.score !== 'boolean'
          ? Number(v.score)
          : NaN
      )
      .filter(Number.isFinite);
    if (vScores.length > 0) return Math.round(Math.min(...vScores));
    const scopedRounds = scopeJuryRoundsForRun(snap.experiment_log, snap.latest_run_id);
    const rScores = scopedRounds
      .map((r) =>
        r && r.min_score !== null && r.min_score !== undefined && r.min_score !== '' && typeof r.min_score !== 'boolean'
          ? Number(r.min_score)
          : NaN
      )
      .filter(Number.isFinite);
    if (rScores.length > 0) return Math.round(rScores[rScores.length - 1]);
    return null;
  }

  function canShowOverviewHero(snap) {
    if (!snap || typeof snap !== 'object') return false;
    if (snap.hide_overview_score || snap.jury_pending_new_run) return false;
    const score = resolveOverviewHeroScore(snap);
    if (score == null) return false;
    if (snap.jury && typeof snap.jury.current_run_ready === 'boolean') {
      return snap.jury.current_run_ready === true;
    }
    if (snap.current_run_jury_done === false) return false;
    const currentJudges = (Array.isArray(snap.agents) ? snap.agents : []).filter(
      (a) => a && !a.is_planned && !a.is_historical && isJudgeAgent(a)
    );
    const hasActiveCurrentRunJudges =
      snap.status !== 'cancelled' &&
      currentJudges.some((a) => a.status === 'running' || Boolean(a.needs_user));
    const hasCurrentRunScore = score != null;
    return hasCurrentRunScore && !hasActiveCurrentRunJudges;
  }

  function renderHero(snap, opts = {}) {
    const lb = snap.live_bar || {};
    state.baseElapsed = Number(lb.elapsed_s || 0);

    // Reveal Jury score immediately once current-run Jury completes, even while snap.status === 'running'
    const showHero = canShowOverviewHero(snap);
    if (!showHero) {
      setHeroCardOpen(false, opts);
      state.lastAnimatedScore = null;
      return;
    }

    const target = snap.target_score || 93;
    const score = resolveOverviewHeroScore(snap);
    const box = $('heroScoreBox');
    if (box) {
      box.classList.remove('ok', 'warn', 'bad');
      animateScoreNumber($('heroScoreVal'), score, { instant: Boolean(opts?.instant) });
      box.setAttribute('aria-label', `Jury score: ${score} out of 100`);
      const heroTone = aggregateVerdictsTone(score, snap.verdicts, target);
      if (heroTone !== 'empty') box.classList.add(heroTone);
    }

    const hl = $('heroHeadline');
    if (hl) {
      const nextHeadline = shortHeadline(snap);
      if (hl.textContent !== nextHeadline) hl.textContent = nextHeadline;
      hl.classList.toggle('is-shimmer', snap.status === 'running');
    }

    const realAgents = (snap.agents || []).filter((a) => a && !a.is_planned);
    const total = realAgents.length;
    const running = realAgents.filter((a) => isAgentActivelyRunning(a, snap)).length;
    const timePart = state.baseElapsed > 0 ? ` · ${formatMMSS(state.baseElapsed)}` : '';
    const clockTxt = formatClockHHMM(lb.updated_at || lb.started_at);
    const clockPart = clockTxt ? ` · ${clockTxt}` : '';
    const subCount = Math.max(0, total - 1);
    const nextHeroMeta = snap.is_live_chat
      ? subCount > 0
        ? `1 orchestrator · ${subCount} sub-agent${subCount > 1 ? 's' : ''}${clockPart}`
        : `1 orchestrator · 0 sub-agents configured${clockPart}`
      : running > 0
        ? `${running} of ${total} active${timePart}${clockPart}`
        : `${total} agent${total > 1 ? 's' : ''}${timePart}${clockPart}`;
    const heroMetaEl = $('heroMeta');
    if (heroMetaEl && heroMetaEl.textContent !== nextHeroMeta) heroMetaEl.textContent = nextHeroMeta;

    setHeroCardOpen(true, opts);
  }

  function renderRecoveryTag(ag) {
    if (!ag || typeof ag !== 'object') return '';
    const count = Math.max(0, Math.floor(Number(ag.stalled_count) || 0));
    if (ag.recovered_from_stall && ag.status === 'done') {
      const tip =
        count > 1
          ? `Recovered automatically after ${count} stalls`
          : 'Recovered automatically after a stall';
      return `<span class="row-recovery-tag is-recovered" title="${esc(tip)}">Recovered</span>`;
    }
    if (ag.stalled && ag.status === 'error') {
      const tip =
        count > 1
          ? `Stopped after stalling (${count} attempts)`
          : 'Stopped after stalling without output';
      return `<span class="row-recovery-tag is-stalled" title="${esc(tip)}">Stalled</span>`;
    }
    return '';
  }

  function renderAgentRow(ag, snap, opts = {}) {
    const needsUser = isAgentNeedsUser(ag, snap);
    const sleeping = isAgentSleeping(ag, snap);
    const isWorking = isAgentActivelyRunning(ag, snap);
    const isInactiveMember = classifyMemberStatus(ag, snap) === 'inactive';
    const m = mascotForAgent(ag, sleeping);
    const isOpen = state.openAgentId === ag.id;
    const isJudge = isJudgeAgent(ag);
    const displayName = isJudge ? cleanJudgeTitle(ag.role) : ag.role;
    const needsReason = needsUser ? stripLongDashes(String(ag.needs_user_reason || '').trim()) : '';
    const needsBadgeHtml = needsUser
      ? `<span class="row-needs-badge"${needsReason ? ` title="${esc(needsReason)}"` : ''}>Needs you</span>`
      : '';
    const recoveryTagHtml = renderRecoveryTag(ag);
    const line = explainAgentMessage(ag, snap);
    const matchedVerdict = isJudge ? matchVerdictForJudgeAgent(ag, snap) : null;
    const scoreMatch = isJudge ? String(ag.detail_fr || '').match(/\b(\d{2,3})\/100\b/) : null;
    const scoreVal =
      matchedVerdict && matchedVerdict.score != null
        ? Number(matchedVerdict.score)
        : scoreMatch
          ? Number(scoreMatch[1])
          : null;
    const target = snap.target_score || 93;
    const scoreTone =
      scoreVal == null
        ? ''
        : matchedVerdict
          ? verdictTone(matchedVerdict, target)
          : scoreVal >= target
            ? 'ok'
            : scoreVal >= 78
              ? 'warn'
              : 'bad';
    const clk = agentClock(ag);

    const openLinkHtml = ag.conversation_id
      ? `<button type="button" class="row-link-btn" data-open-native-agent="${esc(ag.conversation_id)}">Open chat</button>`
      : '';

    const rightMetaHtml =
      scoreVal != null
        ? `<span class="row-score ${scoreTone} tnum">${scoreVal}/100</span>${clk ? `<span class="row-time tnum">${esc(clk)}</span>` : ''}`
        : ag.status === 'pending' && !needsUser
          ? '<span class="row-time">Pending</span>'
          : !isWorking && !needsUser && snap.status === 'cancelled' && (ag.status === 'paused' || ag.status === 'running') && !clk
            ? '<span class="row-time">Cancelled</span>'
            : !isWorking && !needsUser && snap.status === 'paused_quota' && (ag.status === 'paused' || ag.status === 'running') && !clk
              ? '<span class="row-time">Paused</span>'
              : clk
              ? `<span class="row-time tnum">${esc(clk)}</span>`
              : ag.duration_s
                ? `<span class="card-sub tnum">${Math.round(ag.duration_s)}s</span>`
                : '';

    const rowDotHtml = needsUser
      ? '<span class="row-dot needs-you"></span>'
      : isWorking
        ? '<span class="row-dot running"></span>'
        : ag.status === 'error'
          ? '<span class="row-dot error"></span>'
          : '';

    const drawerId = `drawer-${ag.id}`;
    return `
      <div class="agent-row-wrap" data-row-wrap="${esc(ag.id)}">
        <div class="agent-row ${isOpen ? 'is-open' : ''} ${sleeping ? 'is-sleeping' : ''}${isInactiveMember ? ' is-inactive-member' : ''}${needsUser ? ' is-needs-you' : ''}${openLinkHtml ? ' has-link' : ''}">
          <button type="button" class="agent-row-toggle" aria-expanded="${String(isOpen)}"${isOpen ? ` aria-controls="${esc(drawerId)}"` : ''} data-click-agent="${esc(ag.id)}">
            <span class="row-tile ${isWorking || needsUser ? 'is-working' : ''}" style="background:${esc(m.tile)}">
              ${mascotMediaHtml(m, m.shortRole, opts)}
              ${rowDotHtml}
            </span>
            <span class="row-main">
              <span class="row-name-line">
                <span class="row-name">${esc(displayName)}</span>
                ${needsBadgeHtml}
                ${recoveryTagHtml}
              </span>
              <span class="row-line${isWorking ? ' is-shimmer' : ''}">${esc(line)}</span>
            </span>
            <span class="row-right">
              ${rightMetaHtml}
            </span>
          </button>
          ${openLinkHtml ? `<div class="row-actions">${openLinkHtml}</div>` : ''}
        </div>
        ${isOpen ? `<div class="row-drawer" id="${esc(drawerId)}"><div class="card-sub">Loading summary…</div></div>` : ''}
      </div>
    `;
  }

  function pickLeadAgents(snap) {
    const all = snap?.agents || [];
    if (all.length === 0) return [];
    const currentPool = all.filter((a) => !a.is_historical);
    const pool = currentPool.length > 0 ? currentPool : all;
    const exactLead = pool.filter(
      (a) => a.id === 'live_lead' || a.raw_stage === 'coordinator' || a.id === 'stage_0_core'
    );
    if (exactLead.length > 0) return [exactLead[0]];
    const isTrackWorker = (a) => {
      const rawSt = String(a.raw_stage || '').toLowerCase();
      const stId = String(a.stage_id || '').toLowerCase();
      const r = String(a.role || '').toLowerCase();
      return (
        rawSt.includes('stage_2_compete') ||
        rawSt.includes('stage_2_focused') ||
        rawSt.includes('stage_2_single') ||
        rawSt.includes('stage_2_builder') ||
        rawSt.includes('stage_2_specialist') ||
        rawSt.includes('stage_2_semi') ||
        stId === 's2_tournoi' ||
        stId === 's2_focused' ||
        stId === 's2_single' ||
        stId === 's2_builder' ||
        stId === 'v4_2_tournoi' ||
        /^[wv]\d+\s*·/i.test(r)
      );
    };
    const director = pool.find((a) => {
      if (isTrackWorker(a)) return false;
      const r = String(a.role || '').toLowerCase();
      return (
        r.includes('chef d') ||
        r.includes('orchestr') ||
        r.includes('directeur') ||
        r.includes('director') ||
        r.includes('architect') ||
        r.includes('affûteur') ||
        r.includes('affuteur') ||
        r.includes('sharpen')
      );
    });
    if (director) return [director];
    const prepFirst = pool.find((a) => !isTrackWorker(a) && (a.stage_id === 's1_director' || a.stage_id === 's0_init' || a.stage_id === 'v4_1_arch'));
    return prepFirst ? [prepFirst] : [];
  }

  function classifyOverviewBucket(ag) {
    const id = String(ag?.id || '').toLowerCase();
    const rawSt = String(ag?.raw_stage || '').toLowerCase();
    const stId = String(ag?.stage_id || '').toLowerCase();
    const st = `${stId} ${rawSt} ${id}`;
    const r = String(ag?.role || '').toLowerCase();
    if (
      rawSt.includes('stage_2_semi') ||
      /(?:^|[_\-\s])semi(?:$|[_\-\s\d])/.test(st) ||
      r.includes('group synth') ||
      r.includes('semifinal') ||
      r.includes('demi-finaliste') ||
      r.includes('wave synth')
    ) {
      return 'groups';
    }
    if (
      rawSt.includes('stage_2_compete') ||
      rawSt.includes('stage_2_focused') ||
      rawSt.includes('stage_2_single') ||
      rawSt.includes('stage_2_builder') ||
      rawSt.includes('stage_2_specialist') ||
      stId === 's2_tournoi' ||
      stId === 's2_focused' ||
      stId === 's2_single' ||
      stId === 's2_builder' ||
      stId === 'v4_2_tournoi' ||
      id.startsWith('stage_2_focused') ||
      id.startsWith('stage_2_single') ||
      id.startsWith('stage_2_builder') ||
      id.startsWith('stage_2_specialist') ||
      id.startsWith('planned_track_') ||
      /^[wv]\d+\s*·/.test(r)
    ) {
      return 'tracks';
    }
    if (
      rawSt.includes('stage_2_synth') ||
      rawSt.includes('visual_ab') ||
      rawSt.includes('improve') ||
      stId === 's3_fusion_ab' ||
      stId === 'v4_3_finale'
    ) {
      return 'champion';
    }
    if (
      isJudgeAgent(ag) ||
      rawSt.includes('stage_3') ||
      stId === 's4_jury_vision' ||
      stId === 'v4_4_jury' ||
      stId === 'v4_5_audit'
    ) {
      return 'jury';
    }
    if (rawSt === 'coordinator' || id === 'live_lead' || rawSt.includes('stage_1') || rawSt === 'stage_0' || stId === 's0_init' || stId === 's1_director') {
      return 'prep';
    }
    if (
      st.includes('synth') ||
      st.includes('fusion') ||
      st.includes('finale') ||
      r.includes('champion') ||
      r.includes('synthesiz') ||
      r.includes('improver') ||
      r.includes('visual a/b')
    ) {
      return 'champion';
    }
    if (
      st.includes('compete') ||
      st.includes('tournoi') ||
      st.includes('focused') ||
      st.includes('builder') ||
      /(?:^|[_\-\s])single(?:$|[_\-\s\d])/.test(st) ||
      st.includes('subagent') ||
      id.startsWith('sub_') ||
      r.includes('track') ||
      r.includes('piste') ||
      r.includes('specialist') ||
      r.includes('builder') ||
      r.includes('focused')
    ) {
      return 'tracks';
    }
    return 'prep';
  }

  function partitionBalancedGroups(items, maxGroup = 10) {
    const n = items.length;
    if (n === 0) return [];
    if (n <= maxGroup) return [items];
    const count = Math.ceil(n / maxGroup);
    const base = Math.floor(n / count);
    const rem = n % count;
    const out = [];
    for (let i = 0, cur = 0; i < count; i++) {
      const size = base + (i < rem ? 1 : 0);
      out.push(items.slice(cur, cur + size));
      cur += size;
    }
    return out;
  }

  function buildOverviewWaveGroups(others) {
    const b = { prep: [], tracks: [], groups: [], champion: [], jury: [] };
    for (const ag of others) b[classifyOverviewBucket(ag)].push(ag);
    const sections = [];
    if (b.prep.length) sections.push({ key: 'prep', title: 'Prep', agents: b.prep, isTrackGroup: false });

    const waveMap = new Map();
    for (const ag of b.tracks) {
      const m = String(ag.role || '').match(/^([WV]\d+)\s*·/i);
      const wk = m ? m[1].toUpperCase() : '';
      if (!waveMap.has(wk)) waveMap.set(wk, []);
      waveMap.get(wk).push(ag);
    }
    const waveKeys = [...waveMap.keys()].filter(Boolean);
    if (waveKeys.length >= 2) {
      for (const [wk, list] of waveMap.entries()) {
        const labelBase = wk ? `Wave ${wk.slice(1)}` : 'Tracks';
        const chunks = partitionBalancedGroups(list, 10);
        chunks.forEach((ch, idx) => {
          const title = chunks.length > 1 ? `${labelBase} · Group ${idx + 1}` : labelBase;
          sections.push({ key: `track_${wk || 'x'}_${idx + 1}`, title, agents: ch, isTrackGroup: true });
        });
      }
    } else if (b.tracks.length) {
      partitionBalancedGroups(b.tracks, 10).forEach((ch, idx) => {
        sections.push({ key: `group_${idx + 1}`, title: `Group ${idx + 1}`, agents: ch, isTrackGroup: true });
      });
    }

    if (b.groups.length) sections.push({ key: 'groups', title: 'Group Synthesis', agents: b.groups, isTrackGroup: false });
    if (b.champion.length) sections.push({ key: 'champion', title: 'Champion', agents: b.champion, isTrackGroup: false });
    if (b.jury.length) sections.push({ key: 'jury', title: 'Jury', agents: b.jury, isTrackGroup: false });
    return sections;
  }

  function isWaveGroupOpen(section, idx, anyRunning) {
    if (Object.prototype.hasOwnProperty.call(state.overviewGroupsOpen, section.key)) {
      return Boolean(state.overviewGroupsOpen[section.key]);
    }
    if (state.overviewFilter !== 'all') return true;
    if (anyRunning) return section.agents.some((a) => a.status === 'running');
    return section.key === 'group_1' || (idx === 0 && !section.isTrackGroup);
  }

  function ensureAgentVisibleInMembers(ag, snap) {
    if (!ag || !snap) return;
    const all = (snap.agents || []).filter((a) => a && !a.is_planned);
    const lead = pickLeadAgents(snap);
    const leadIds = new Set(lead.map((a) => a.id));
    const others = all.filter((a) => !leadIds.has(a.id));
    if (state.overviewFilter !== 'all') state.overviewFilter = 'all';
    if (others.length >= 10) {
      if (classifyMemberStatus(ag, snap) === 'inactive') {
        state.overviewGroupsOpen.inactive_members = true;
      } else {
        const currentOthers = others.filter((a) => classifyMemberStatus(a, snap) !== 'inactive');
        const sections = buildOverviewWaveGroups(currentOthers);
        const owner = sections.find((s) => s.agents.some((a) => a.id === ag.id));
        if (owner) state.overviewGroupsOpen[owner.key] = true;
      }
    }
  }

  function renderCompactAgentRow(ag, snap) {
    const needsUser = isAgentNeedsUser(ag, snap);
    const sleeping = isAgentSleeping(ag, snap);
    const isWorking = isAgentActivelyRunning(ag, snap);
    const isInactiveMember = classifyMemberStatus(ag, snap) === 'inactive';
    const m = mascotForAgent(ag, sleeping);
    const isOpen = state.openAgentId === ag.id;
    const isJudge = isJudgeAgent(ag);
    const displayName = isJudge ? cleanJudgeTitle(ag.role) : ag.role;
    const needsReason = needsUser ? stripLongDashes(String(ag.needs_user_reason || '').trim()) : '';
    const needsBadgeHtml = needsUser
      ? `<span class="row-needs-badge"${needsReason ? ` title="${esc(needsReason)}"` : ''}>Needs you</span>`
      : '';
    const recoveryTagHtml = renderRecoveryTag(ag);
    const line = explainAgentMessage(ag, snap);
    const matchedVerdict = isJudge ? matchVerdictForJudgeAgent(ag, snap) : null;
    const scoreMatch = isJudge ? String(ag.detail_fr || '').match(/\b(\d{2,3})\/100\b/) : null;
    const scoreVal =
      matchedVerdict && matchedVerdict.score != null
        ? Number(matchedVerdict.score)
        : scoreMatch
          ? Number(scoreMatch[1])
          : null;
    const target = snap.target_score || 93;
    const scoreTone =
      scoreVal == null
        ? ''
        : matchedVerdict
          ? verdictTone(matchedVerdict, target)
          : scoreVal >= target
            ? 'ok'
            : scoreVal >= 78
              ? 'warn'
              : 'bad';
    const clk = agentClock(ag);

    const statusMetaHtml =
      scoreVal != null
        ? `<span class="row-score is-compact ${scoreTone} tnum">${scoreVal}/100</span>`
        : isWorking
          ? '<span class="row-state-live">Active</span>'
          : ag.status === 'error'
            ? '<span class="row-state-err">Error</span>'
            : ag.status === 'pending' && !needsUser
              ? '<span class="row-time">Pending</span>'
              : !needsUser && snap.status === 'cancelled' && (ag.status === 'paused' || ag.status === 'running')
                ? '<span class="row-time">Cancelled</span>'
                : !needsUser && snap.status === 'paused_quota' && (ag.status === 'paused' || ag.status === 'running')
                  ? '<span class="row-time">Paused</span>'
                  : clk
                  ? `<span class="row-time tnum">${esc(clk)}</span>`
                  : ag.duration_s
                    ? `<span class="row-time tnum">${Math.round(ag.duration_s)}s</span>`
                    : isInactiveMember
                      ? '<span class="row-time">Inactive</span>'
                      : ag.status === 'paused'
                        ? '<span class="row-time">Idle</span>'
                        : '<span class="row-time">Done</span>';

    const openLinkHtml = ag.conversation_id
      ? `<button type="button" class="row-link-btn is-compact" data-open-native-agent="${esc(ag.conversation_id)}">Open chat</button>`
      : '';

    const rowDotHtml = needsUser
      ? '<span class="row-dot needs-you"></span>'
      : isWorking
        ? '<span class="row-dot running"></span>'
        : ag.status === 'error'
          ? '<span class="row-dot error"></span>'
          : '';

    const drawerId = `drawer-${ag.id}`;
    return `
      <div class="agent-row-wrap is-compact" data-row-wrap="${esc(ag.id)}">
        <div class="agent-row is-compact ${isOpen ? 'is-open' : ''} ${sleeping ? 'is-sleeping' : ''}${isInactiveMember ? ' is-inactive-member' : ''}${needsUser ? ' is-needs-you' : ''}">
          <button type="button" class="agent-row-toggle is-compact" aria-expanded="${String(isOpen)}"${isOpen ? ` aria-controls="${esc(drawerId)}"` : ''} data-click-agent="${esc(ag.id)}">
            <span class="row-tile is-compact ${isWorking || needsUser ? 'is-working' : ''}" style="background:${esc(m.tile)}">
              <img src="${esc(m.src)}" alt="${esc(m.shortRole)}">
              ${rowDotHtml}
            </span>
            <span class="row-main is-compact">
              <span class="row-name-line">
                <span class="row-name" title="${esc(`${displayName}: ${line}`)}">${esc(displayName)}</span>
                ${needsBadgeHtml}
                ${recoveryTagHtml}
              </span>
              <span class="row-compact-detail" title="${esc(line)}">${esc(line)}</span>
            </span>
            <span class="row-right-compact-meta">
              ${statusMetaHtml}
            </span>
          </button>
          ${openLinkHtml ? `<span class="row-compact-actions">${openLinkHtml}</span>` : ''}
        </div>
        ${isOpen ? `<div class="row-drawer" id="${esc(drawerId)}"><div class="card-sub">Loading summary…</div></div>` : ''}
      </div>
    `;
  }

  function computeAgentRowStruct(ag, snap) {
    const needsUser = isAgentNeedsUser(ag, snap);
    const sleeping = isAgentSleeping(ag, snap);
    const isJudge = isJudgeAgent(ag);
    const displayName = isJudge ? cleanJudgeTitle(ag.role) : ag.role;
    const matchedVerdict = isJudge ? matchVerdictForJudgeAgent(ag, snap) : null;
    const scoreMatch = isJudge ? String(ag.detail_fr || '').match(/\b(\d{2,3})\/100\b/) : null;
    const scoreVal =
      matchedVerdict && matchedVerdict.score != null
        ? Number(matchedVerdict.score)
        : scoreMatch
          ? Number(scoreMatch[1])
          : null;
    const hasClk = Boolean(agentClock(ag));
    const memberStatus = classifyMemberStatus(ag, snap);
    const mascotKey = mascotForAgent(ag, sleeping).key;
    return [
      ag.id,
      ag.status || '',
      mascotKey,
      needsUser ? 1 : 0,
      needsUser ? String(ag.needs_user_reason || '') : '',
      memberStatus,
      ag.is_historical ? 1 : 0,
      sleeping ? 1 : 0,
      displayName || '',
      ag.conversation_id || '',
      scoreVal,
      hasClk ? 1 : 0,
      state.openAgentId === ag.id ? 1 : 0,
      ag.recovered_from_stall ? 1 : 0,
      ag.stalled ? 1 : 0,
      Math.max(0, Math.floor(Number(ag.stalled_count) || 0)),
      ag.error || '',
    ];
  }

  function patchAgentRowsInPlace(containerEl, allAgents, snap) {
    if (!containerEl) return false;
    const byId = new Map((allAgents || []).map((a) => [String(a.id), a]));
    const wraps = containerEl.querySelectorAll('[data-row-wrap]');
    if (!wraps.length) return false;
    for (const wrap of wraps) {
      const id = wrap.getAttribute('data-row-wrap');
      const ag = byId.get(id);
      if (!ag) continue;
      const line = explainAgentMessage(ag, snap);
      const rowLine = wrap.querySelector('.row-line');
      if (rowLine && rowLine.textContent !== line) {
        rowLine.textContent = line;
      }
      const compactDetail = wrap.querySelector('.row-compact-detail');
      if (compactDetail) {
        if (compactDetail.textContent !== line) compactDetail.textContent = line;
        if (compactDetail.getAttribute('title') !== line) compactDetail.setAttribute('title', line);
      }
      const rowName = wrap.querySelector('.agent-row.is-compact .row-name');
      if (rowName) {
        const displayName = isJudgeAgent(ag) ? cleanJudgeTitle(ag.role) : ag.role;
        const nextTitle = `${displayName}: ${line}`;
        if (rowName.getAttribute('title') !== nextTitle) rowName.setAttribute('title', nextTitle);
      }
      const clk = agentClock(ag);
      if (clk && ag.status !== 'pending') {
        const timeEl = wrap.querySelector('.row-time');
        if (timeEl && timeEl.textContent !== 'Pending' && timeEl.textContent !== 'Done' && timeEl.textContent !== clk) {
          timeEl.textContent = clk;
        }
      }
    }
    return true;
  }

  // TAB 1 OVERVIEW: ALWAYS crisp, spacious live cards for Needs-you + Orchestrator + currently active agents ONLY.
  // Historical & completed team members live cleanly in the dedicated Swarm-style Members tab!
  function renderAgentGroups(snap) {
    const all = (snap.agents || []).filter((a) => a && !a.is_planned);
    const currentLaunch = all.filter(
      (a) => !a.is_historical || isAgentActivelyRunning(a, snap) || isAgentNeedsUser(a, snap)
    );
    const pool = currentLaunch.length > 0 ? currentLaunch : all;
    const parts = [];

    const lead = pickLeadAgents({ ...snap, agents: all });
    const leadIds = new Set(lead.map((a) => a.id));
    const needsAgents = all.filter((a) => isAgentNeedsUser(a, snap));
    const needsIds = new Set(needsAgents.map((a) => a.id));
    const visibleLead = lead.filter((a) => !needsIds.has(a.id));
    const activeSubs = sortNeedsUserFirst(
      pool.filter((a) => !leadIds.has(a.id) && !needsIds.has(a.id) && isAgentActivelyRunning(a, snap)),
      snap
    );
    const needsSubsCount = needsAgents.filter((a) => !leadIds.has(a.id)).length;
    const otherMembersCount = all.filter(
      (a) => !leadIds.has(a.id) && !needsIds.has(a.id) && !isAgentActivelyRunning(a, snap)
    ).length;

    const structSig = JSON.stringify([
      'overview',
      snap.run_id || '',
      snap.status || '',
      needsAgents.map((a) => computeAgentRowStruct(a, snap)),
      visibleLead.map((a) => computeAgentRowStruct(a, snap)),
      activeSubs.map((a) => computeAgentRowStruct(a, snap)),
      otherMembersCount,
      all.length,
    ]);
    if (
      state.lastGroupsHtml &&
      structSig === state.lastGroupsStructSig &&
      patchAgentRowsInPlace($('agentGroups'), all, snap)
    ) {
      return;
    }

    const MAX_OVERVIEW_VIDEOS = 4;
    let overviewVideoBudget = MAX_OVERVIEW_VIDEOS;
    const renderOverviewRow = (a) => {
      const sleeping = isAgentSleeping(a, snap);
      const wantsVideo = !sleeping && Boolean(mascotForAgent(a, false).videoSrc);
      const allowVideo = wantsVideo && overviewVideoBudget > 0;
      if (allowVideo) overviewVideoBudget -= 1;
      return renderAgentRow(a, snap, { allowVideo });
    };

    if (needsAgents.length > 0) {
      parts.push(`
        <section class="group-block" data-group="needs-you">
          <h3 class="group-label"><span class="group-needs-dot" aria-hidden="true"></span><span>Needs you</span><em class="tnum">${needsAgents.length}</em></h3>
          <div class="agent-list">${needsAgents.map(renderOverviewRow).join('')}</div>
        </section>
      `);
    }

    if (visibleLead.length > 0) {
      parts.push(`
        <section class="group-block" data-group="lead">
          <h3 class="group-label"><span>Orchestrator</span><em class="tnum">${visibleLead.length}</em></h3>
          <div class="agent-list">${visibleLead.map(renderOverviewRow).join('')}</div>
        </section>
      `);
    }

    if (activeSubs.length > 0) {
      parts.push(`
        <section class="group-block" data-group="active-subagents">
          <h3 class="group-label"><span class="group-live-dot" aria-hidden="true"></span><span>Active agents</span><em class="tnum">${activeSubs.length}</em></h3>
          <div class="agent-list">${activeSubs.map(renderOverviewRow).join('')}</div>
        </section>
      `);
    } else if (needsSubsCount === 0 && otherMembersCount === 0) {
      const waitMsg =
        snap.status === 'cancelled'
          ? 'Run cancelled. Start a new request to launch agents again.'
          : snap.status === 'failed'
            ? 'Run failed before completion. Open agent details or Jury checks for the error.'
            : snap.status === 'paused_quota'
              ? 'Paused for quota reset. Saved tracks stay intact and execution will resume cleanly.'
              : 'No active sub-agents right now. They will appear here live as soon as they launch.';
      parts.push(`
        <section class="group-block" data-group="empty-subagents">
          <h3 class="group-label"><span>Active agents</span><em class="tnum">0</em></h3>
          <div class="wait-card">${waitMsg}</div>
        </section>
      `);
    }

    const nextHtml =
      parts.join('') || '<div class="card" style="text-align:center;color:var(--ar-muted)">No agents recorded.</div>';
    if (nextHtml !== state.lastGroupsHtml) {
      state.lastGroupsHtml = nextHtml;
      state.lastGroupsStructSig = structSig;
      $('agentGroups').innerHTML = nextHtml;
    }

    if (state.openAgentId) {
      const ag = all.find((a) => a.id === state.openAgentId);
      const drawer = $('agentGroups')?.querySelector(`#drawer-${CSS.escape(state.openAgentId)}`);
      if (ag && drawer) hydrateInlinePreview(ag, drawer);
    }
  }

  // TAB 2 MEMBERS (SWARM TEAM DIRECTORY): Needs-you first + active + current done + inactive historical roster
  function renderMembersTab(snap) {
    const root = $('membersRoot');
    if (!root || !snap) return;
    const all = (snap.agents || []).filter((a) => a && !a.is_planned);
    const parts = [];

    const lead = pickLeadAgents({ ...snap, agents: all });
    const leadIds = new Set(lead.map((a) => a.id));
    const others = all.filter((a) => !leadIds.has(a.id));

    const allCount = all.length;
    const activeCount = all.filter((a) => classifyMemberStatus(a, snap) === 'active').length;
    const doneCount = all.filter((a) => classifyMemberStatus(a, snap) === 'done').length;
    const inactiveCount = all.filter((a) => classifyMemberStatus(a, snap) === 'inactive').length;

    const filterPredicate = (a) => {
      if (state.overviewFilter === 'active') return classifyMemberStatus(a, snap) === 'active';
      if (state.overviewFilter === 'done') return classifyMemberStatus(a, snap) === 'done';
      if (state.overviewFilter === 'inactive') return classifyMemberStatus(a, snap) === 'inactive';
      return true;
    };

    const filteredNeeds = all.filter((a) => isAgentNeedsUser(a, snap) && filterPredicate(a));
    const filteredNeedsIds = new Set(filteredNeeds.map((a) => a.id));
    const nonNeedsOthers = others.filter((a) => !filteredNeedsIds.has(a.id));

    const useGrouped = others.length >= 10;
    const currentOthers = nonNeedsOthers.filter((a) => classifyMemberStatus(a, snap) !== 'inactive');
    const inactiveOthers = nonNeedsOthers.filter((a) => classifyMemberStatus(a, snap) === 'inactive');

    let visibleSections = [];
    if (useGrouped) {
      const sections = [];
      if (currentOthers.length > 0) {
        buildOverviewWaveGroups(currentOthers).forEach((s) => sections.push(s));
      }
      if (inactiveOthers.length > 0) {
        sections.push({
          key: 'inactive_members',
          title: 'Inactive',
          agents: inactiveOthers,
          isTrackGroup: false,
          isInactiveGroup: true,
        });
      }
      const anyRunning = activeCount > 0;
      visibleSections = sections
        .map((sec, idx) => ({
          ...sec,
          filtered: sortNeedsUserFirst(sec.agents.filter(filterPredicate), snap),
          open:
            sec.key === 'inactive_members'
              ? Object.prototype.hasOwnProperty.call(state.overviewGroupsOpen, sec.key)
                ? Boolean(state.overviewGroupsOpen[sec.key])
                : state.overviewFilter === 'inactive' || (state.overviewFilter === 'all' && currentOthers.length === 0)
              : isWaveGroupOpen(sec, idx, anyRunning),
        }))
        .filter((sec) => sec.filtered.length > 0);
    }

    const filteredLead = lead.filter((a) => !filteredNeedsIds.has(a.id) && filterPredicate(a));
    const filteredOthers = useGrouped ? [] : sortNeedsUserFirst(nonNeedsOthers.filter(filterPredicate), snap);
    const memStructSig = JSON.stringify([
      'members',
      snap.run_id || '',
      snap.status || '',
      state.overviewFilter,
      useGrouped,
      allCount,
      activeCount,
      doneCount,
      inactiveCount,
      filteredNeeds.map((a) => computeAgentRowStruct(a, snap)),
      filteredLead.map((a) => computeAgentRowStruct(a, snap)),
      useGrouped
        ? visibleSections.map((s) => [s.key, s.open, s.filtered.map((a) => computeAgentRowStruct(a, snap))])
        : filteredOthers.map((a) => computeAgentRowStruct(a, snap)),
    ]);
    if (
      state.lastMembersHtml &&
      memStructSig === state.lastMembersStructSig &&
      patchAgentRowsInPlace(root, all, snap)
    ) {
      return;
    }

    const allOpen = visibleSections.length > 0 && visibleSections.every((s) => s.open);
    const toggleAllLbl = allOpen ? 'Collapse all' : 'Expand all';
    const toggleAllAct = allOpen ? 'collapse' : 'expand';

    parts.push(`
      <div class="swarm-toolbar" data-swarm-toolbar>
        <div class="seg-control" role="group" aria-label="Filter team members">
          <button type="button" class="seg-btn" data-overview-filter="all" aria-pressed="${String(state.overviewFilter === 'all')}">All <span class="seg-count tnum">${allCount}</span></button>
          <button type="button" class="seg-btn" data-overview-filter="active" aria-pressed="${String(state.overviewFilter === 'active')}">Active <span class="seg-count tnum">${activeCount}</span></button>
          <button type="button" class="seg-btn" data-overview-filter="done" aria-pressed="${String(state.overviewFilter === 'done')}">Done <span class="seg-count tnum">${doneCount}</span></button>
          <button type="button" class="seg-btn" data-overview-filter="inactive" aria-pressed="${String(state.overviewFilter === 'inactive')}">Inactive <span class="seg-count tnum">${inactiveCount}</span></button>
        </div>
        ${useGrouped && visibleSections.length > 0 ? `<button type="button" class="swarm-toggle-all" data-toggle-all-waves="${toggleAllAct}">${toggleAllLbl}</button>` : ''}
      </div>
    `);

    if (filteredNeeds.length > 0) {
      parts.push(`
        <section class="group-block" data-group="members-needs-you">
          <h3 class="group-label"><span class="group-needs-dot" aria-hidden="true"></span><span>Needs you</span><em class="tnum">${filteredNeeds.length}</em></h3>
          <div class="agent-list">${filteredNeeds.map((a) => renderAgentRow(a, snap)).join('')}</div>
        </section>
      `);
    }

    if (filteredLead.length > 0) {
      parts.push(`
        <section class="group-block" data-group="members-lead">
          <h3 class="group-label"><span>Orchestrator</span><em class="tnum">${filteredLead.length}</em></h3>
          <div class="agent-list">${filteredLead.map((a) => renderAgentRow(a, snap)).join('')}</div>
        </section>
      `);
    }

    if (useGrouped) {
      if (visibleSections.length === 0 && filteredLead.length === 0 && filteredNeeds.length === 0) {
        const emptyMsg =
          state.overviewFilter === 'active'
            ? 'No active members right now.'
            : state.overviewFilter === 'inactive'
              ? 'No inactive members from previous requests.'
              : state.overviewFilter === 'done'
                ? 'No completed members for this request yet.'
                : 'No members match this filter.';
        parts.push(`
          <div class="wait-card board-empty-filtered">
            <p class="board-empty-text">${esc(emptyMsg)}</p>
            <button type="button" class="graph-empty-reset" data-reset-overview-filter>Show all</button>
          </div>
        `);
      } else if (visibleSections.length > 0) {
        const accHtml = visibleSections
          .map((sec) => {
            const totalInSec = sec.filtered.length;
            const actInSec = sec.filtered.filter((a) => classifyMemberStatus(a, snap) === 'active').length;
            const doneInSec = sec.filtered.filter((a) => classifyMemberStatus(a, snap) === 'done').length;
            const inactInSec = sec.filtered.filter((a) => classifyMemberStatus(a, snap) === 'inactive').length;
            const agentWord = totalInSec === 1 ? 'agent' : 'agents';
            const metaBits = [`${totalInSec} ${agentWord}`];
            if (actInSec > 0) metaBits.push(`${actInSec} active`);
            else if (doneInSec > 0) metaBits.push(`${doneInSec} done`);
            else if (inactInSec > 0) metaBits.push(`${inactInSec} inactive`);
            const bodyId = `wave-body-${sec.key}`;
            const groupAttr = sec.isInactiveGroup ? ' data-group="members-inactive"' : '';
            return `
              <section class="wave-acc ${sec.open ? 'is-open' : ''}${sec.isInactiveGroup ? ' is-inactive-wave' : ''}" data-wave-acc="${esc(sec.key)}"${groupAttr}>
                <button type="button" class="wave-acc-head" data-toggle-wave="${esc(sec.key)}" aria-expanded="${String(sec.open)}"${sec.open ? ` aria-controls="${esc(bodyId)}"` : ''}>
                  <span class="wave-acc-left">
                    ${actInSec > 0 ? '<span class="group-live-dot" aria-hidden="true"></span>' : ''}
                    <span class="wave-acc-title">${esc(sec.title)}</span>
                    <span class="wave-acc-sep" aria-hidden="true">·</span>
                    <span class="wave-acc-meta tnum">${esc(metaBits.join(' · '))}</span>
                  </span>
                  <svg class="wave-acc-chev" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4.5 6.5 8 10l3.5-3.5"/>
                  </svg>
                </button>
                ${sec.open ? `<div class="wave-acc-body" id="${esc(bodyId)}">${sec.filtered.map((a) => renderCompactAgentRow(a, snap)).join('')}</div>` : ''}
              </section>
            `;
          })
          .join('');
        parts.push(`<div class="wave-acc-stack">${accHtml}</div>`);
      }
    } else {
      const actList = sortNeedsUserFirst(filteredOthers.filter((a) => classifyMemberStatus(a, snap) === 'active'), snap);
      const doneList = sortNeedsUserFirst(filteredOthers.filter((a) => classifyMemberStatus(a, snap) === 'done'), snap);
      const pendingList = sortNeedsUserFirst(filteredOthers.filter((a) => classifyMemberStatus(a, snap) === 'pending'), snap);
      const inactiveList = sortNeedsUserFirst(filteredOthers.filter((a) => classifyMemberStatus(a, snap) === 'inactive'), snap);
      if (actList.length > 0) {
        parts.push(`
          <section class="group-block" data-group="members-active">
            <h3 class="group-label"><span class="group-live-dot" aria-hidden="true"></span><span>Active</span><em class="tnum">${actList.length}</em></h3>
            <div class="agent-list">${actList.map((a) => renderAgentRow(a, snap)).join('')}</div>
          </section>
        `);
      }
      if (doneList.length > 0) {
        parts.push(`
          <section class="group-block" data-group="members-done">
            <h3 class="group-label"><span>Done</span><em class="tnum">${doneList.length}</em></h3>
            <div class="agent-list">${doneList.map((a) => renderAgentRow(a, snap)).join('')}</div>
          </section>
        `);
      }
      if (pendingList.length > 0) {
        parts.push(`
          <section class="group-block" data-group="members-pending">
            <h3 class="group-label"><span>Pending</span><em class="tnum">${pendingList.length}</em></h3>
            <div class="agent-list">${pendingList.map((a) => renderAgentRow(a, snap)).join('')}</div>
          </section>
        `);
      }
      if (inactiveList.length > 0) {
        parts.push(`
          <section class="group-block" data-group="members-inactive">
            <h3 class="group-label"><span>Inactive</span><em class="tnum">${inactiveList.length}</em></h3>
            <div class="agent-list">${inactiveList.map((a) => renderAgentRow(a, snap)).join('')}</div>
          </section>
        `);
      }
      if (filteredNeeds.length === 0 && filteredLead.length === 0 && filteredOthers.length === 0) {
        const emptyMsg =
          state.overviewFilter === 'active'
            ? 'No active members right now.'
            : state.overviewFilter === 'inactive'
              ? 'No inactive members from previous requests.'
              : state.overviewFilter === 'done'
                ? 'No completed members for this request yet.'
                : 'No members match the selected filter.';
        parts.push(`
          <div class="wait-card board-empty-filtered">
            <p class="board-empty-text">${esc(emptyMsg)}</p>
            <button type="button" class="graph-empty-reset" data-reset-overview-filter>Show all</button>
          </div>
        `);
      }
    }

    const nextHtml = parts.join('');
    if (nextHtml !== state.lastMembersHtml) {
      state.lastMembersHtml = nextHtml;
      state.lastMembersStructSig = memStructSig;
      root.innerHTML = nextHtml;
    }

    if (state.openAgentId) {
      const ag = all.find((a) => a.id === state.openAgentId);
      const drawer = root.querySelector(`#drawer-${CSS.escape(state.openAgentId)}`);
      if (ag && drawer) hydrateInlinePreview(ag, drawer);
    }
  }

  // -------------------------------------------------------------------------
  // TAB 4: JURY OPTION A (OUTPUT QUALITY + REAL EVOLUTION + 3 PILLAR BARS)
  // -------------------------------------------------------------------------
  function scopeJuryRoundsForRun(exps, latestRunId) {
    const list = Array.isArray(exps) ? exps.filter(Boolean) : [];
    if (list.length === 0) return [];
    const hasRunIds = list.some((r) => Boolean(r.source_run_id));
    if (!hasRunIds) return list;
    if (latestRunId) {
      const matched = list.filter((r) => r.source_run_id === latestRunId);
      if (matched.length > 0) return matched;
    }
    const lastRunId = list[list.length - 1]?.source_run_id;
    return lastRunId ? list.filter((r) => r.source_run_id === lastRunId) : list;
  }

  function formatJuryEvolution(exps, verdicts, latestRunId = null) {
    const scoped = scopeJuryRoundsForRun(exps, latestRunId);
    const scores = scoped
      .map((r) => (r && r.min_score != null ? Number(r.min_score) : NaN))
      .filter((n) => Number.isFinite(n));
    if (scores.length >= 2) {
      const first = Math.round(scores[0]);
      const last = Math.round(scores[scores.length - 1]);
      const delta = last - first;
      const sign = delta > 0 ? `+${delta}` : String(delta);
      const cls = delta > 0 ? 'jq-delta is-pos' : 'jq-delta';
      return `${first} → ${last} <span class="${cls}">(${sign})</span>`;
    }
    if (scores.length === 1 || (verdicts && verdicts.length > 0)) {
      const firstEntry = scoped[0];
      const rawRound = firstEntry?.run_round ?? (firstEntry?.source_run_id ? 1 : firstEntry?.round) ?? 1;
      const rNum = Number(rawRound);
      return `<span class="jq-evo-muted">Round ${Number.isFinite(rNum) && rNum > 0 ? rNum : 1}</span>`;
    }
    return '<span class="jq-evo-muted">Pending</span>';
  }

  function computeJuryPillars(verdicts, preflight, fallbackScore) {
    const rawList = (Array.isArray(verdicts) ? verdicts : []).filter((v) => v && typeof v === 'object');
    const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));

    const avgField = (arr, field) => {
      const vals = arr
        .map((v) => v?.[field])
        .filter((x) => x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x)))
        .map((x) => Number(x));
      if (vals.length === 0) return null;
      return clamp(vals.reduce((s, n) => s + n, 0) / vals.length);
    };

    const realEng = avgField(rawList, 'score_engineering');
    const realDes = avgField(rawList, 'score_design');
    const realPol = avgField(rawList, 'score_polish');

    const list = rawList.filter((v) => v.score != null && Number.isFinite(Number(v.score)));
    if (list.length === 0 && fallbackScore == null && realEng == null && realDes == null && realPol == null) {
      return [
        { key: 'engineering', label: 'Engineering', score: null },
        { key: 'design', label: 'Design', score: null },
        { key: 'polish', label: 'Polish', score: null },
      ];
    }

    const avg = (arr, fb) =>
      arr.length > 0 ? arr.reduce((sum, v) => sum + Number(v.score || 0), 0) / arr.length : fb;
    const allAvg = avg(list, Number(fallbackScore ?? realEng ?? realDes ?? realPol ?? 0));

    const techJudges = list.filter((v) => /tech|proof|preuve|code|secur|s[eé]cur|test|complet|engineer/i.test(String(v.judge || '')));
    const designJudges = list.filter((v) => /design|qualit|benchmark|world|mondial|visual|visuel|ui|skill/i.test(String(v.judge || '')));
    const finishJudges = list.filter((v) => /advocate|devil|avocat|diable|audit|polish|finition/i.test(String(v.judge || '')));

    const sc = preflight?.static_checks || {};
    const staticErrs = ['json_errors', 'py_syntax_errors', 'ruff_issues', 'secret_hits'].reduce(
      (sum, k) => sum + (Array.isArray(sc[k]) ? sc[k].length : 0),
      0
    );
    const missingVis = Array.isArray(preflight?.visual_artifacts?.missing)
      ? preflight.visual_artifacts.missing.length
      : 0;
    const longDashes = Number(preflight?.disk_long_dashes?.total_count || 0);

    const blockers = list.reduce((sum, v) => sum + (Array.isArray(v.blocking_issues) ? v.blocking_issues.length : 0), 0);
    const minors = list.reduce((sum, v) => sum + (Array.isArray(v.minor_polish_issues) ? v.minor_polish_issues.length : 0), 0);
    const anti = list.reduce((sum, v) => sum + (Array.isArray(v.anti_patterns_triggered) ? v.anti_patterns_triggered.length : 0), 0);
    const caps = list.reduce((sum, v) => sum + (Array.isArray(v.caps_applied) ? v.caps_applied.length : 0), 0);

    const engScore = realEng ?? clamp(avg(techJudges, allAvg) - Math.min(15, staticErrs * 5));
    const designScore = realDes ?? clamp(avg(designJudges, allAvg) - Math.min(12, missingVis * 6));
    const distinctFinish = finishJudges.filter((v) => !designJudges.includes(v));
    const finishBase = distinctFinish.length > 0 ? avg(distinctFinish, allAvg) : allAvg;
    const finishPenalty = Math.min(20, blockers * 4 + Math.min(3, minors) + anti * 3 + caps * 3 + Math.min(10, longDashes * 5));
    const polishScore = realPol ?? clamp(finishBase - finishPenalty);

    return [
      { key: 'engineering', label: 'Engineering', score: engScore },
      { key: 'design', label: 'Design', score: designScore },
      { key: 'polish', label: 'Polish', score: polishScore },
    ];
  }

  function formatPhaseDurationShort(sec) {
    if (sec === null || sec === undefined || sec === '' || typeof sec === 'boolean') return '';
    const n = Number(sec);
    if (!Number.isFinite(n) || n < 0) return '';
    const s = Math.round(n);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }

  function formatTokenCountShort(count) {
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1000) return String(Math.round(n));
    if (n < 999500) return `${Math.round(n / 1000)}k`;
    return `${(n / 1e6).toFixed(1)}M`;
  }

  function formatPhaseTokensHtml(phaseTimings) {
    const measured = phaseTimings.filter((p) => p?.tokens?.fresh > 0);
    if (measured.length === 0) return '';
    const total = formatTokenCountShort(measured.reduce((sum, p) => sum + p.tokens.fresh, 0));
    const itemsHtml = measured
      .map((p) => {
        const cached = formatTokenCountShort(p.tokens.cached);
        const tip = `${formatTokenCountShort(p.tokens.fresh)} fresh tokens${cached ? `, ${cached} cached` : ''}`;
        return `<span class="jq-timing-item" title="${esc(tip)}"><span class="jq-timing-lbl">${esc(p.label)}</span><span class="jq-timing-dur tnum">${esc(p.tokens.share_pct)}%</span></span>`;
      })
      .join('');
    return `<span class="jq-tokens" role="group" aria-label="Token share per phase"><span class="jq-timing-item"><span class="jq-timing-lbl">Tokens</span><span class="jq-timing-dur tnum">${esc(total)}</span></span>${itemsHtml}</span>`;
  }

  function formatPhaseTimingsHtml(phaseTimings) {
    if (!Array.isArray(phaseTimings) || phaseTimings.length === 0) return '';
    const valid = [];
    for (const p of phaseTimings) {
      if (!p || typeof p !== 'object') continue;
      const label = stripLongDashes(String(p.label || p.id || '').trim());
      const dur = formatPhaseDurationShort(p.duration_s);
      if (!label || !dur) continue;
      valid.push({ id: String(p.id || label.toLowerCase()), label, dur });
    }
    if (valid.length === 0) return '';
    const itemsHtml = valid
      .map(
        (item) =>
          `<span class="jq-timing-item" data-phase="${esc(item.id)}"><span class="jq-timing-lbl">${esc(item.label)}</span><span class="jq-timing-dur tnum">${esc(item.dur)}</span></span>`
      )
      .join('');
    return `<div class="jq-timings tnum" aria-label="Phase durations">${itemsHtml}${formatPhaseTokensHtml(phaseTimings)}</div>`;
  }

  function animateJuryScoreEl(el, nextScore, reducedMotion) {
    if (!el) return;
    if (el._scoreRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(el._scoreRaf);
      el._scoreRaf = 0;
    }
    if (nextScore == null || !Number.isFinite(Number(nextScore))) {
      el.textContent = '--';
      if (el.dataset) el.dataset.scoreNum = '';
      return;
    }
    const end = Math.round(Number(nextScore));
    const hadEmptyPrev = Boolean(
      (el.dataset && el.dataset.scoreNum === '') ||
      String(el.textContent || '').trim() === '--'
    );
    const prevRaw = el.dataset && el.dataset.scoreNum !== undefined && el.dataset.scoreNum !== '' ? Number(el.dataset.scoreNum) : Number(el.textContent);
    if (el.dataset) el.dataset.scoreNum = String(end);
    if (
      reducedMotion ||
      (!Number.isFinite(prevRaw) && !hadEmptyPrev) ||
      prevRaw === end ||
      typeof requestAnimationFrame !== 'function' ||
      typeof performance === 'undefined'
    ) {
      el.textContent = String(end);
      return;
    }
    const start = Number.isFinite(prevRaw) ? Math.round(prevRaw) : Math.max(0, end - 20);
    const dur = 366, t0 = performance.now();
    const tick = (now) => {
      if (el.dataset && el.dataset.scoreNum !== String(end)) return;
      const t = Math.min(1, (now - t0) / dur);
      el.textContent = String(Math.round(start + (end - start) * (1 - Math.pow(1 - t, 3))));
      el._scoreRaf = t < 1 ? requestAnimationFrame(tick) : 0;
    };
    el._scoreRaf = requestAnimationFrame(tick);
  }

  function computeJuryQualityModel(exps, verdicts, target, bestMin, preflight, opts = {}) {
    const juryPending = Boolean(opts?.juryPending);
    const pendingLabel = String(opts?.pendingLabel || 'Pending');
    const latestRunId = opts?.latestRunId || null;
    const phaseTimings = Array.isArray(opts?.phaseTimings) ? opts.phaseTimings : [];
    const scopedExps = scopeJuryRoundsForRun(exps, latestRunId);

    const roundScores = scopedExps
      .map((r) => (r && r.min_score != null ? Number(r.min_score) : NaN))
      .filter((n) => Number.isFinite(n));
    const verdictScores = (verdicts || [])
      .map((v) => (v && v.score != null ? Number(v.score) : NaN))
      .filter((n) => Number.isFinite(n));

    const score = juryPending
      ? null
      : bestMin != null && Number.isFinite(Number(bestMin))
        ? Math.round(Number(bestMin))
        : roundScores.length > 0
          ? Math.round(roundScores[roundScores.length - 1])
          : verdictScores.length > 0
            ? Math.round(Math.min(...verdictScores))
            : null;

    const aggTone = juryPending ? 'empty' : aggregateVerdictsTone(score, verdicts, target);
    const scoreTone = aggTone === 'empty' ? 'is-empty' : `is-${aggTone}`;

    const evoHtml = juryPending
      ? `<span class="jq-evo-muted">${esc(pendingLabel)}</span>`
      : formatJuryEvolution(scopedExps, verdicts, latestRunId);
    const pillars = (
      juryPending
        ? [
            { key: 'engineering', label: 'Engineering', score: null },
            { key: 'design', label: 'Design', score: null },
            { key: 'polish', label: 'Polish', score: null },
          ]
        : computeJuryPillars(verdicts, preflight, score)
    ).map((p) => {
      const ratio = p.score == null ? 0 : Math.max(0, Math.min(1, p.score / 100));
      return { key: p.key, label: p.label, score: p.score, ratio, ratioStr: ratio.toFixed(3), valTxt: p.score == null ? '--' : String(p.score) };
    });
    const capInfo = juryPending ? null : pickJuryScoreCap(verdicts, score);
    const capHtml = buildJuryCapHtml(capInfo);
    const ariaScore =
      score == null
        ? 'Jury score pending'
        : `Jury score: ${score} out of 100${capInfo ? `, capped from ${capInfo.from}` : ''}`;
    const timingsHtml = !juryPending && phaseTimings.length > 0 ? formatPhaseTimingsHtml(phaseTimings) : '';
    const scopeKey = `${String(opts?.runId || latestRunId || '')}|${String(target ?? '')}`;
    const sig = JSON.stringify([scopeKey, score, scoreTone, evoHtml, pillars.map((p) => [p.key, p.label, p.score]), timingsHtml, capHtml]);
    return { scopeKey, sig, score, scoreTone, ariaScore, evoHtml, pillars, timingsHtml, capHtml, capFrom: capInfo ? capInfo.from : null };
  }

  function renderJuryQualityCardHtml(model) {
    const barsHtml = model.pillars
      .map((p) => {
        return `
          <div class="jq-pillar" data-pillar="${esc(p.key)}">
            <span class="jq-pillar-lbl">${esc(p.label)}</span>
            <span class="jq-pillar-track" aria-hidden="true">
              <span class="jq-pillar-fill" style="transform:scaleX(${p.ratioStr})"></span>
            </span>
            <span class="jq-pillar-val tnum${p.score == null ? ' is-empty' : ''}">${p.valTxt}</span>
          </div>
        `;
      })
      .join('');
    return `
      <div class="curve-head">
        <h2 class="card-title">Output quality</h2>
        <span class="jq-evo tnum">${model.evoHtml}</span>
      </div>
      <div class="jq-body">
        <div class="jq-score" aria-label="${esc(model.ariaScore)}">
          <span class="jq-score-val ${model.scoreTone} tnum">${model.score == null ? '--' : model.score}</span>
          <span class="jq-score-unit tnum">/100</span>
        </div>
        <div class="jq-sep" aria-hidden="true"></div>
        <div class="jq-pillars">${barsHtml}</div>
      </div>
      ${model.capHtml || ''}
      ${model.timingsHtml}
    `;
  }

  function patchJuryQualityCardInPlace(cardEl, model, opts = {}) {
    if (!cardEl || !model) return false;
    const prevScope = cardEl.dataset?.juryScopeKey || '';
    const scoreValEl = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-score-val') : null;
    const scoreBoxEl = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-score') : null;
    const evoEl = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-evo') : null;
    const pillarEls = typeof cardEl.querySelectorAll === 'function' ? Array.from(cardEl.querySelectorAll('.jq-pillar')) : [];
    const byKey = new Map();
    for (const row of pillarEls) {
      const k = row?.dataset?.pillar || row?.getAttribute?.('data-pillar') || '';
      const fill = typeof row?.querySelector === 'function' ? row.querySelector('.jq-pillar-fill') : null;
      const val = typeof row?.querySelector === 'function' ? row.querySelector('.jq-pillar-val') : null;
      const lbl = typeof row?.querySelector === 'function' ? row.querySelector('.jq-pillar-lbl') : null;
      if (k && fill && val) byKey.set(k, { row, fill, val, lbl });
    }
    const canPatch = Boolean(scoreValEl) && prevScope === model.scopeKey && model.pillars.length > 0 && model.pillars.length === pillarEls.length && model.pillars.every((p) => byKey.has(p.key));
    if (!canPatch) {
      cardEl.innerHTML = renderJuryQualityCardHtml(model);
      if (cardEl.dataset) cardEl.dataset.juryScopeKey = model.scopeKey;
      const freshVal = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-score-val') : null;
      if (freshVal?.dataset) freshVal.dataset.scoreNum = model.score == null ? '' : String(model.score);
      return false;
    }
    const reducedMotion = opts.reducedMotion !== undefined ? Boolean(opts.reducedMotion) : prefersReducedMotion();
    if (scoreBoxEl && scoreBoxEl.getAttribute?.('aria-label') !== model.ariaScore) scoreBoxEl.setAttribute('aria-label', model.ariaScore);
    if (scoreValEl.classList) {
      scoreValEl.classList.remove('is-empty', 'is-ok', 'is-warn', 'is-bad');
      scoreValEl.classList.add(model.scoreTone);
    }
    animateJuryScoreEl(scoreValEl, model.score, reducedMotion);
    if (evoEl && evoEl.innerHTML !== model.evoHtml) evoEl.innerHTML = model.evoHtml;
    for (const p of model.pillars) {
      const refs = byKey.get(p.key);
      if (!refs) continue;
      const nextTransform = `scaleX(${p.ratioStr})`;
      if (refs.fill.style && refs.fill.style.transform !== nextTransform) refs.fill.style.transform = nextTransform;
      if (refs.lbl && refs.lbl.textContent !== p.label) refs.lbl.textContent = p.label;
      if (refs.val.textContent !== p.valTxt) refs.val.textContent = p.valTxt;
      if (refs.val.classList) refs.val.classList.toggle('is-empty', p.score == null);
    }
    const existingCap = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-cap') : null;
    if (!model.capHtml) {
      if (existingCap && typeof existingCap.remove === 'function') existingCap.remove();
    } else {
      const keyMatch = model.capHtml.match(/data-cap-key="([^"]*)"/);
      const nextKey = keyMatch ? keyMatch[1] : '';
      const prevKey = existingCap && typeof existingCap.getAttribute === 'function' ? esc(existingCap.getAttribute('data-cap-key') || '') : null;
      if (existingCap && prevKey !== nextKey && typeof existingCap.insertAdjacentHTML === 'function') {
        existingCap.insertAdjacentHTML('afterend', model.capHtml);
        existingCap.remove();
      } else if (!existingCap) {
        const bodyEl = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-body') : null;
        if (bodyEl && typeof bodyEl.insertAdjacentHTML === 'function') bodyEl.insertAdjacentHTML('afterend', model.capHtml);
      }
    }
    const existingTimings = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.jq-timings') : null;
    if (!model.timingsHtml) {
      if (existingTimings && typeof existingTimings.remove === 'function') existingTimings.remove();
    } else {
      const innerMatch = model.timingsHtml.match(/^<div[^>]*>([\s\S]*)<\/div>$/i);
      const innerHtml = innerMatch ? innerMatch[1] : model.timingsHtml;
      if (existingTimings) {
        if (existingTimings.innerHTML !== innerHtml) existingTimings.innerHTML = innerHtml;
      } else if (typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof cardEl.appendChild === 'function') {
        const div = document.createElement('div');
        div.className = 'jq-timings tnum';
        div.setAttribute('aria-label', 'Phase durations');
        div.innerHTML = innerHtml;
        cardEl.appendChild(div);
      }
    }
    return true;
  }

  function renderJuryQualityCard(exps, verdicts, target, bestMin, preflight, opts = {}) {
    return renderJuryQualityCardHtml(computeJuryQualityModel(exps, verdicts, target, bestMin, preflight, opts));
  }

  function renderVerdictDetailsHtml(v, target) {
    const sc = Number(v?.score || 0);
    const issues = cleanTextList(v?.blocking_issues);
    const minor = cleanTextList(v?.minor_polish_issues);
    const strengths =
      Array.isArray(v?.strengths) && v.strengths.length > 0
        ? cleanTextList(v.strengths)
        : cleanTextList(v?.points_forts_fr);
    const caps = cleanTextList(v?.caps_applied);
    const rawScore = Number(v?.score_before_cap || 0);
    const capInfo = verdictCapInfo(v);
    const fullSummary = plainVerdictSummary(v, target);
    const blocks = [];

    blocks.push(`
      <div class="tl-sec">
        <div class="tl-sec-label">Summary</div>
        <p class="tl-sec-text">${esc(fullSummary)}</p>
      </div>
    `);

    if (caps.length > 0 || capInfo.hasReasonText || (rawScore > 0 && rawScore - sc >= 4)) {
      const capLabels = caps.map(formatCapLabel);
      const fromTxt = capInfo.from != null ? ` from ${capInfo.from}/100` : '';
      const capNote =
        caps.length > 0 || capInfo.hasReasonText
          ? `Capped at ${sc}/100${fromTxt}${capLabels.length > 0 ? ` by ${capLabels.join(', ')}` : ''}. Resolve the blocking issues to lift the cap.`
          : `Evaluated at ${rawScore}/100, adjusted to ${sc}/100 under strict Jury scoring rules.`;
      const reasonsHtml = capInfo.hasReasonText
        ? `<ul class="tl-checklist is-warn">${capInfo.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
        : '';
      blocks.push(`
        <div class="tl-sec">
          <div class="tl-sec-label is-warn">Score note</div>
          <p class="tl-sec-text">${esc(capNote)}</p>
          ${reasonsHtml}
        </div>
      `);
    }

    if (issues.length > 0) {
      blocks.push(`
        <div class="tl-sec">
          <div class="tl-sec-label is-bad">Blocking issues (${issues.length})</div>
          <ul class="tl-checklist is-bad">
            ${issues.slice(0, 5).map((x) => `<li>${esc(String(x))}</li>`).join('')}
          </ul>
        </div>
      `);
    }

    if (minor.length > 0) {
      blocks.push(`
        <div class="tl-sec">
          <div class="tl-sec-label is-warn">Minor polish (${minor.length})</div>
          <ul class="tl-checklist is-warn">
            ${minor.slice(0, 4).map((x) => `<li>${esc(String(x))}</li>`).join('')}
          </ul>
        </div>
      `);
    }

    if (strengths.length > 0) {
      blocks.push(`
        <div class="tl-sec">
          <div class="tl-sec-label is-ok">Strengths (${strengths.length})</div>
          <ul class="tl-checklist is-ok">
            ${strengths.slice(0, 4).map((x) => `<li>${esc(String(x))}</li>`).join('')}
          </ul>
        </div>
      `);
    }

    return blocks.join('');
  }

  function renderJuryHistoryBubble(snap) {
    const section = $('juryHistorySection');
    if (!section) return;
    const runs = Array.isArray(snap?.previous_jury_runs)
      ? snap.previous_jury_runs.filter((r) => r && typeof r === 'object')
      : [];
    if (runs.length === 0) {
      section.classList.add('hidden');
      if (state.lastJuryHistorySig !== '') {
        state.lastJuryHistorySig = '';
        section.innerHTML = '';
      }
      return;
    }

    section.classList.remove('hidden');
    const isOpen = Boolean(state.juryHistoryOpen);
    const sig = JSON.stringify([
      snap?.run_id || '',
      isOpen,
      runs.map((r, idx) => {
        const rk = String(r.run_id || `prev_run_${idx}`);
        return [
          rk,
          Boolean(state.juryHistoryRunOpen[rk]),
          r.min_score ?? null,
          r.rounds_count ?? null,
          r.title || '',
          r.finished_at || '',
          Array.isArray(r.verdicts) ? r.verdicts.length : 0,
        ];
      }),
    ]);
    if (sig === state.lastJuryHistorySig && section.childElementCount > 0) return;
    state.lastJuryHistorySig = sig;

    const latestRun = runs[0];
    const latestMin =
      latestRun?.min_score != null && Number.isFinite(Number(latestRun.min_score))
        ? Math.round(Number(latestRun.min_score))
        : null;
    const latestHintHtml =
      !isOpen && latestMin != null
        ? `<span class="jury-history-latest tnum">Latest ${latestMin}/100</span>`
        : '';

    let bodyHtml = '';
    if (isOpen) {
      const itemsHtml = runs
        .map((run, idx) => {
          const runKey = String(run.run_id || `prev_run_${idx}`);
          const runBodyId = `jury-history-run-${idx}`;
          const isRunOpen = Boolean(state.juryHistoryRunOpen[runKey]);
          const runTarget = Number(run.target_score || snap?.target_score || 93);
          const runVerdicts = Array.isArray(run.verdicts)
            ? run.verdicts.filter((v) => v && typeof v === 'object')
            : [];
          const scoreVals = runVerdicts
            .map((v) => (v.score != null ? Number(v.score) : NaN))
            .filter(Number.isFinite);
          const minScore =
            run.min_score != null && Number.isFinite(Number(run.min_score))
              ? Math.round(Number(run.min_score))
              : scoreVals.length > 0
                ? Math.round(Math.min(...scoreVals))
                : null;
          const hasBlockers = runVerdicts.some((v) => cleanTextList(v.blocking_issues).length > 0);
          const runTone =
            minScore == null
              ? ''
              : run.approved === true && !hasBlockers
                ? 'ok'
                : aggregateVerdictsTone(minScore, runVerdicts, runTarget);
          const runNum = Number(run.run_number);
          const fallbackTitle =
            Number.isFinite(runNum) && runNum > 0
              ? `Run #${Math.floor(runNum)}`
              : `Previous run ${runs.length - idx}`;
          const runTitle = stripLongDashes(String(run.title || '').trim()) || fallbackTitle;
          const roundsNum = Math.max(1, Math.floor(Number(run.rounds_count) || 1));
          const roundLbl = roundsNum > 1 ? `${roundsNum} rounds` : 'Round 1';
          const timeLbl = formatHistoryTimestamp(run.finished_at);
          const metaParts = [];
          if (Number.isFinite(runNum) && runNum > 0 && !/^run\s*#?\d+/i.test(runTitle)) {
            metaParts.push(`Run #${Math.floor(runNum)}`);
          }
          metaParts.push(roundLbl);
          if (runVerdicts.length > 0) {
            metaParts.push(`${runVerdicts.length} judge${runVerdicts.length > 1 ? 's' : ''}`);
          }
          if (timeLbl) metaParts.push(timeLbl);

          let runDetailHtml = '';
          if (isRunOpen) {
            const pObj = run.pillars && typeof run.pillars === 'object' ? run.pillars : null;
            const pickPillar = (val) =>
              val != null && val !== '' && Number.isFinite(Number(val)) ? Math.round(Number(val)) : null;
            const pEng = pickPillar(pObj?.engineering);
            const pDes = pickPillar(pObj?.design);
            const pPol = pickPillar(pObj?.polish);
            const pillarsList =
              pEng != null || pDes != null || pPol != null
                ? [
                    { label: 'Engineering', score: pEng },
                    { label: 'Design', score: pDes },
                    { label: 'Polish', score: pPol },
                  ].filter((p) => p.score != null)
                : runVerdicts.length > 0
                  ? computeJuryPillars(runVerdicts, null, minScore).filter((p) => p.score != null)
                  : [];

            const pillarsHtml = pillarsList.length
              ? `<div class="jury-history-pillars" aria-label="Pillar scores">${pillarsList
                  .map(
                    (p) =>
                      `<span class="jury-history-pillar-pill tnum"><span>${esc(p.label)}</span><strong>${p.score}</strong></span>`
                  )
                  .join('')}</div>`
              : '';

            const verdictsHtml =
              runVerdicts.length > 0
                ? `<div class="jury-history-verdicts">${runVerdicts
                    .map((v) => {
                      const sc = Number(v.score || 0);
                      const issues = cleanTextList(v.blocking_issues);
                      const vTone = verdictTone(v, runTarget);
                      const jm = mascotForJudge(v, true);
                      const jTitle = cleanJudgeTitle(v.judge || jm.shortRole);
                      const tagline = plainVerdictTagline(v, runTarget);
                      const statusTxt =
                        issues.length === 0 && (sc >= runTarget || isVerdictApproved(v))
                          ? 'Approved'
                          : 'Revision requested';
                      const judgeClk = formatClockHHMM(v.ts || v.finished_at || v.updated_at);
                      const linkHtml = v.conversation_id
                        ? `<button type="button" class="row-link-btn" style="margin:0" data-open-native-agent="${esc(v.conversation_id)}">Open chat</button>`
                        : '';
                      return `
                        <article class="jury-history-verdict">
                          <div class="jury-history-verdict-head">
                            <span class="jury-history-verdict-av" style="background:${esc(jm.tile)}">
                              <img src="${esc(jm.src)}" alt="${esc(jm.shortRole)}">
                            </span>
                            <div class="jury-history-verdict-info">
                              <span class="jury-history-verdict-title">${esc(jTitle)}</span>
                              <span class="jury-history-verdict-tag">${esc(tagline)}</span>
                            </div>
                            <span class="row-score is-compact ${vTone} tnum">${esc(sc)}/100</span>
                          </div>
                          ${renderVerdictDetailsHtml(v, runTarget)}
                          <div class="drawer-foot">
                            <span class="tnum">${esc(statusTxt)}${judgeClk ? ` · ${esc(judgeClk)}` : ''}</span>
                            ${linkHtml}
                          </div>
                        </article>
                      `;
                    })
                    .join('')}</div>`
                : '<p class="jury-history-empty">Score recorded without detailed judge notes.</p>';

            runDetailHtml = `
              <div class="jury-history-run-body" id="${esc(runBodyId)}">
                ${pillarsHtml}
                ${verdictsHtml}
              </div>
            `;
          }

          return `
            <article class="jury-history-run${isRunOpen ? ' is-open' : ''}" data-jury-history-run="${esc(runKey)}">
              <button type="button" class="jury-history-run-head" data-toggle-jury-history-run="${esc(runKey)}" aria-expanded="${String(isRunOpen)}"${isRunOpen ? ` aria-controls="${esc(runBodyId)}"` : ''}>
                <span class="row-score is-compact ${runTone} tnum">${minScore == null ? '--' : esc(minScore)}/100</span>
                <span class="jury-history-run-main">
                  <span class="jury-history-run-title" title="${esc(runTitle)}">${esc(runTitle)}</span>
                  <span class="jury-history-run-meta tnum">${esc(metaParts.join(' · '))}</span>
                </span>
                <svg class="jury-history-run-chev" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M4.5 6.5 8 10l3.5-3.5"/>
                </svg>
              </button>
              ${runDetailHtml}
            </article>
          `;
        })
        .join('');
      bodyHtml = `<div id="juryHistoryBody" class="jury-history-body">${itemsHtml}</div>`;
    }

    section.innerHTML = `
      <div class="jury-history-card${isOpen ? ' is-open' : ''}">
        <button type="button" class="jury-history-toggle" data-toggle-jury-history aria-expanded="${String(isOpen)}"${isOpen ? ' aria-controls="juryHistoryBody"' : ''}>
          <span class="jury-history-toggle-left">
            <svg class="jury-history-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="8" cy="8" r="6"/>
              <path d="M8 4.8V8l2.2 1.4"/>
            </svg>
            <span class="jury-history-label">Previous jury runs</span>
            <span class="jury-history-count tnum">${runs.length}</span>
          </span>
          <span class="jury-history-toggle-right">
            ${latestHintHtml}
            <svg class="jury-history-chev" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4.5 6.5 8 10l3.5-3.5"/>
            </svg>
          </span>
        </button>
        ${bodyHtml}
      </div>
    `;
  }

  function summarizePreflightChecks(preflight) {
    if (!preflight || typeof preflight !== 'object') return null;
    const rows = [];
    let issueCount = 0;
    let warnCount = 0;

    const sc = preflight.static_checks && typeof preflight.static_checks === 'object' ? preflight.static_checks : null;
    if (sc) {
      const staticDefs = [
        ['json_errors', 'JSON syntax'],
        ['py_syntax_errors', 'Python syntax'],
        ['js_syntax_errors', 'JavaScript syntax'],
        ['ruff_issues', 'Linter checks'],
        ['secret_hits', 'Secret scan'],
      ];
      const seenKeys = new Set();
      for (const [key, label] of staticDefs) {
        if (!Array.isArray(sc[key])) continue;
        seenKeys.add(key);
        const list = sc[key].map((x) => stripLongDashes(typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean);
        const isWarn = key === 'ruff_issues' && list.length > 0;
        if (list.length > 0) {
          if (isWarn) warnCount += list.length;
          else issueCount += list.length;
        }
        rows.push({
          label,
          tone: list.length === 0 ? 'ok' : isWarn ? 'warn' : 'bad',
          value: list.length === 0 ? 'Passed' : `${list.length} found`,
          items: list.slice(0, 4),
        });
      }
      for (const k of Object.keys(sc)) {
        if (seenKeys.has(k) || !Array.isArray(sc[k])) continue;
        const list = sc[k].map((x) => stripLongDashes(typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean);
        if (list.length > 0) issueCount += list.length;
        rows.push({
          label: stripLongDashes(k.replace(/_/g, ' ')),
          tone: list.length === 0 ? 'ok' : 'bad',
          value: list.length === 0 ? 'Passed' : `${list.length} found`,
          items: list.slice(0, 4),
        });
      }
    }

    const vis = preflight.visual_artifacts && typeof preflight.visual_artifacts === 'object' ? preflight.visual_artifacts : null;
    if (vis) {
      const missing = Array.isArray(vis.missing) ? cleanTextList(vis.missing) : [];
      const found = Array.isArray(vis.verified)
        ? vis.verified.length
        : Array.isArray(vis.found)
          ? vis.found.length
          : Array.isArray(vis.present)
            ? vis.present.length
            : null;
      if (missing.length > 0) issueCount += missing.length;
      rows.push({
        label: 'Visual artifacts',
        tone: missing.length > 0 ? 'bad' : 'ok',
        value:
          missing.length > 0
            ? `${missing.length} missing`
            : found != null
              ? `${found} verified`
              : 'Verified',
        items: missing.slice(0, 4),
      });
    }

    const dashes = preflight.disk_long_dashes && typeof preflight.disk_long_dashes === 'object' ? preflight.disk_long_dashes : null;
    if (dashes && dashes.total_count !== undefined) {
      const cnt = Math.max(0, Math.floor(Number(dashes.total_count) || 0));
      if (cnt > 0) warnCount += cnt;
      const files = Array.isArray(dashes.files) ? cleanTextList(dashes.files) : [];
      rows.push({
        label: 'Typography check',
        tone: cnt > 0 ? 'warn' : 'ok',
        value: cnt > 0 ? `${cnt} long dash${cnt > 1 ? 'es' : ''}` : 'Passed',
        items: files.slice(0, 4),
      });
    }

    if (Array.isArray(preflight.checks)) {
      for (const chk of preflight.checks) {
        if (!chk || typeof chk !== 'object') continue;
        const label = stripLongDashes(String(chk.label || chk.name || chk.id || 'Check').trim());
        const st = String(chk.status || (chk.ok === false ? 'failed' : chk.ok === true ? 'passed' : '')).toLowerCase();
        const isBad = st === 'fail' || st === 'failed' || st === 'error' || chk.ok === false;
        const isWarn = st === 'warn' || st === 'warning';
        if (isBad) issueCount += 1;
        else if (isWarn) warnCount += 1;
        const detail = stripLongDashes(String(chk.detail || chk.message || '').trim());
        rows.push({
          label,
          tone: isBad ? 'bad' : isWarn ? 'warn' : 'ok',
          value: isBad ? 'Failed' : isWarn ? 'Warning' : 'Passed',
          items: detail ? [detail] : [],
        });
      }
    }

    if (rows.length === 0) return null;
    const tone = issueCount > 0 ? 'bad' : warnCount > 0 ? 'warn' : 'ok';
    const summaryLabel =
      issueCount > 0
        ? `${issueCount} issue${issueCount > 1 ? 's' : ''}`
        : warnCount > 0
          ? `${warnCount} warning${warnCount > 1 ? 's' : ''}`
          : 'All passed';
    return { rows, issueCount, warnCount, tone, summaryLabel };
  }

  // -------------------------------------------------------------------------
  // JURY FINAL RENDER VIEWER, LIVE CHAT & FULLSCREEN LIGHTBOX
  // -------------------------------------------------------------------------
  const MAX_JURY_ATTACHMENTS = 5;
  const MAX_JURY_ATTACHMENT_BYTES = 10 * 1024 * 1024;
  const ALLOWED_JURY_ATTACHMENT_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif',
    '.pdf', '.txt', '.md', '.json', '.csv', '.log',
    '.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac',
    '.mp4', '.webm', '.mov',
  ]);
  const MIME_EXT_FALLBACK = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'image/avif': '.avif',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'application/json': '.json',
    'text/csv': '.csv',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/mp4': '.m4a',
    'audio/ogg': '.ogg',
    'audio/flac': '.flac',
    'audio/aac': '.aac',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
  };
  const JURY_NOTE_STATUS_META = {
    queued: { label: 'Queued', cls: 'is-queued' },
    seen_by_jury: { label: 'Read by Jury', cls: 'is-seen' },
    applying: { label: 'Applying fix', cls: 'is-applying' },
    resolved: { label: 'Resolved', cls: 'is-resolved' },
  };
  const JURY_NOTE_PLACEHOLDER = 'Note for the Jury\u2026';
  const JURY_NOTE_PLACEHOLDER_COMPACT = 'Note for Jury\u2026';

  function resolveRenderItemKind(item, fallbackKind) {
    const rawKind = String(item?.kind || '').toLowerCase().trim();
    if (rawKind === 'video' || rawKind === 'image') return rawKind;
    const mime = String(item?.mime || '').toLowerCase();
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('image/')) return 'image';
    const ext = String(item?.ext || item?.name || '').toLowerCase();
    if (/\.(mp4|webm|mov|m4v)$/.test(ext)) return 'video';
    if (/\.(png|jpe?g|webp|gif|bmp|avif)$/.test(ext)) return 'image';
    return fallbackKind === 'video' ? 'video' : 'image';
  }

  function cleanRenderFileName(rawName) {
    const base = String(rawName || '').split(/[\\/]/).pop() || '';
    return stripLongDashes(base.trim());
  }

  function normalizeFinalRenderData(fr) {
    if (!fr || typeof fr !== 'object' || fr.ready !== true) return null;
    const rawItems = Array.isArray(fr.items) ? fr.items.filter((x) => x && typeof x === 'object') : [];
    const merged = [];
    const seen = new Set();
    const pushUnique = (item) => {
      if (!item || typeof item !== 'object') return;
      const key = String(item.id || item.name || item.url_hint || '').trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      merged.push({
        id: String(item.id || item.name || `item_${merged.length}`).trim(),
        name: cleanRenderFileName(item.name || item.id || 'Final render'),
        kind: resolveRenderItemKind(item, fr.kind),
        ext: String(item.ext || '').toLowerCase().trim(),
        url_hint: typeof item.url_hint === 'string' ? item.url_hint.trim() : '',
        mime: String(item.mime || '').trim(),
        label: typeof item.label === 'string' ? item.label.trim() : '',
      });
    };
    if (fr.primary) pushUnique(fr.primary);
    for (const it of rawItems) pushUnique(it);
    if (merged.length === 0) return null;

    const primary = merged[0];
    const primaryKind = resolveRenderItemKind(primary, fr.kind);
    const imageItems = merged.filter((it) => it.kind === 'image');
    const switcherImages = primaryKind === 'image' && imageItems.length >= 2 ? imageItems.slice(0, 6) : [];
    const revision = String(fr.revision || primary.id || primary.name || 'ready').trim();
    return {
      revision,
      primary,
      primaryKind,
      items: merged,
      switcherImages,
    };
  }

  function formatBytesShort(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${Math.round(n)} B`;
  }

  function formatRenderItemPillLabels(items) {
    if (!Array.isArray(items) || items.length < 2) return [];
    const textOf = (it) => `${it.name || ''} ${it.id || ''}`.toLowerCase();
    const isMob = (s) => /\b(mobile|phone|portrait|390|420|narrow|sm)\b|_(mobile|390|420)\b/.test(s);
    const isDesk = (s) => /\b(desktop|wide|landscape|1280|1440|1920|lg)\b|_(desktop|1280|1440)\b/.test(s);
    const isTablet = (s) => /\b(tablet|ipad|768|834|md)\b|_(tablet|768)\b/.test(s);
    const isDark = (s) => /\bdark\b|_dark\b/.test(s);
    const isLight = (s) => /\blight\b|_light\b/.test(s);
    const isBefore = (s) => /\bbefore\b|_before\b/.test(s);
    const isAfter = (s) => /\bafter\b|_after\b/.test(s);
    const stemOf = (it) => {
      const s = cleanRenderFileName(it.name || '')
        .replace(/\.[a-z0-9]{2,5}$/i, '')
        .replace(/^(v\d+|final|hero|render|screen|shot|preview)[_-]+/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      if (!s || s.length > 16) return '';
      return s.charAt(0).toUpperCase() + s.slice(1);
    };

    if (items.length === 2) {
      const [a, b] = items;
      if (a.label && b.label && a.label.toLowerCase() !== b.label.toLowerCase()) {
        return [stripLongDashes(a.label), stripLongDashes(b.label)];
      }
      const ta = textOf(a);
      const tb = textOf(b);
      if ((isDesk(ta) && isMob(tb)) || (isMob(ta) && isDesk(tb))) {
        return [isMob(ta) ? 'Mobile' : 'Desktop', isMob(tb) ? 'Mobile' : 'Desktop'];
      }
      if ((isDark(ta) && isLight(tb)) || (isLight(ta) && isDark(tb))) {
        return [isDark(ta) ? 'Dark' : 'Light', isDark(tb) ? 'Dark' : 'Light'];
      }
      if ((isBefore(ta) && isAfter(tb)) || (isAfter(ta) && isBefore(tb))) {
        return [isBefore(ta) ? 'Before' : 'After', isBefore(tb) ? 'Before' : 'After'];
      }
      const sa = stemOf(a);
      const sb = stemOf(b);
      if (sa && sb && sa.toLowerCase() !== sb.toLowerCase()) return [sa, sb];
      return ['View 1', 'View 2'];
    }

    const rawLabels = items.map((it, idx) => {
      if (it.label && stripLongDashes(it.label).trim()) return stripLongDashes(it.label).trim();
      const t = textOf(it);
      const tokens = [];
      if (isDesk(t)) tokens.push('Desktop');
      else if (isTablet(t)) tokens.push('Tablet');
      else if (isMob(t)) tokens.push('Mobile');
      if (isDark(t)) tokens.push('Dark');
      else if (isLight(t)) tokens.push('Light');
      if (isBefore(t)) tokens.push('Before');
      else if (isAfter(t)) tokens.push('After');
      if (tokens.length > 0) return tokens.slice(0, 2).join(' ');
      const stem = stemOf(it);
      return stem || `View ${idx + 1}`;
    });

    const counts = new Map();
    for (const lbl of rawLabels) {
      const k = lbl.toLowerCase();
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const seen = new Map();
    return rawLabels.map((lbl, idx) => {
      const k = lbl.toLowerCase();
      if ((counts.get(k) || 0) <= 1) return lbl;
      const n = (seen.get(k) || 0) + 1;
      seen.set(k, n);
      return /^view \d+$/i.test(lbl) ? `View ${idx + 1}` : `${lbl} ${n}`;
    });
  }

  function appendArtifactRevision(url, revision) {
    if (!url || !revision || !url.startsWith('/api/artifact')) return url;
    if (/[?&]rev=/.test(url)) return url;
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}rev=${encodeURIComponent(revision)}`;
  }

  function resolveFinalRenderMediaUrlSync(runId, item, revision) {
    const cacheKey = `${runId}|${item.id}|${revision}`;
    if (state.finalRenderUrlCache.has(cacheKey)) {
      return state.finalRenderUrlCache.get(cacheKey);
    }
    const itemKind = resolveRenderItemKind(item, 'image');
    const hint = String(item.url_hint || '').trim();
    if (/^data:/i.test(hint)) {
      if (!isSafeMediaUrl(hint, itemKind)) {
        const blocked = { url: '', streamOnly: false, error: 'unsafe_media_url', oversized: false, name: item.name, mime: item.mime };
        state.finalRenderUrlCache.set(cacheKey, blocked);
        return blocked;
      }
      const res = { url: hint, streamOnly: false, error: '', oversized: false };
      state.finalRenderUrlCache.set(cacheKey, res);
      return res;
    }
    if (/^(?:https?:|\/\/|blob:|javascript:|vbscript:|file:)/i.test(hint)) {
      const blocked = { url: '', streamOnly: false, error: 'unsafe_media_url', oversized: false, name: item.name, mime: item.mime };
      state.finalRenderUrlCache.set(cacheKey, blocked);
      return blocked;
    }
    const mode = typeof window.ArenaBridge?.getMode === 'function' ? window.ArenaBridge.getMode() : 'http';
    if (mode === 'http' && hint.startsWith('/api/artifact') && isSafeMediaUrl(hint, itemKind)) {
      const res = { url: appendArtifactRevision(hint, revision), streamOnly: false, error: '', oversized: false };
      state.finalRenderUrlCache.set(cacheKey, res);
      return res;
    }
    return null;
  }

  async function resolveFinalRenderMediaUrl(runId, item, revision) {
    const syncHit = resolveFinalRenderMediaUrlSync(runId, item, revision);
    if (syncHit) return syncHit;
    const cacheKey = `${runId}|${item.id}|${revision}`;
    const itemKind = resolveRenderItemKind(item, 'image');
    try {
      const raw =
        typeof window.ArenaBridge?.getArtifactInfo === 'function'
          ? await window.ArenaBridge.getArtifactInfo(runId, item.id)
          : typeof window.ArenaBridge?.getArtifactUrl === 'function'
            ? await window.ArenaBridge.getArtifactUrl(runId, item.id)
            : `/api/artifact?${new URLSearchParams({ runId, artifactId: item.id }).toString()}`;
      let res = { url: '', streamOnly: false, error: '', oversized: false, size: null, maxBytes: null, name: item.name, mime: item.mime };
      if (typeof raw === 'string' && raw.trim()) {
        const candidate = appendArtifactRevision(raw.trim(), revision);
        if (isSafeMediaUrl(candidate, itemKind)) {
          res = { ...res, url: candidate };
        } else {
          res = { ...res, error: 'unsafe_media_url' };
        }
      } else if (raw && typeof raw === 'object') {
        const errCode = typeof raw.error === 'string' ? raw.error.trim() : '';
        const sizeNum = Number.isFinite(Number(raw.size)) ? Number(raw.size) : null;
        const maxBytesNum = Number.isFinite(Number(raw.maxBytes)) ? Number(raw.maxBytes) : null;
        const isOversized = Boolean(
          /too_large|oversiz|exceed|limit/i.test(errCode) ||
            (sizeNum !== null && maxBytesNum !== null && maxBytesNum > 0 && sizeNum > maxBytesNum)
        );
        if (raw.stream_only) {
          res = {
            url: '',
            streamOnly: true,
            error: errCode,
            oversized: isOversized,
            size: sizeNum,
            maxBytes: maxBytesNum,
            name: cleanRenderFileName(raw.name || item.name),
            mime: String(raw.mime || item.mime || ''),
          };
        } else {
          const rawUrl = typeof raw.url === 'string' && raw.url.trim()
            ? appendArtifactRevision(raw.url.trim(), revision)
            : typeof raw.dataUrl === 'string' && raw.dataUrl.trim()
              ? raw.dataUrl.trim()
              : '';
          const safeUrl = rawUrl && isSafeMediaUrl(rawUrl, itemKind) ? rawUrl : '';
          const finalErr = errCode || (rawUrl && !safeUrl ? 'unsafe_media_url' : '');
          res = {
            url: safeUrl,
            streamOnly: false,
            error: finalErr,
            oversized: isOversized,
            size: sizeNum,
            maxBytes: maxBytesNum,
            name: cleanRenderFileName(raw.name || item.name),
            mime: String(raw.mime || item.mime || ''),
          };
        }
      }
      if (!res.url && !res.streamOnly && !res.oversized && !res.error && item.kind === 'video') {
        res = { ...res, streamOnly: true };
      }
      if (state.finalRenderUrlCache.size >= 36) {
        const oldest = state.finalRenderUrlCache.keys().next().value;
        if (oldest !== undefined) state.finalRenderUrlCache.delete(oldest);
      }
      state.finalRenderUrlCache.set(cacheKey, res);
      return res;
    } catch {
      return {
        url: '',
        streamOnly: item.kind === 'video',
        error: '',
        oversized: false,
        size: null,
        maxBytes: null,
        name: item.name,
        mime: item.mime,
      };
    }
  }

  function renderFinalRenderSwitchers(switcherImages, activeId) {
    const sig = switcherImages.length >= 2
      ? `${switcherImages.map((x) => `${x.id}:${x.name}`).join('|')}|${activeId}`
      : '';
    if (sig === state.lastFinalRenderSwitchSig) return;
    state.lastFinalRenderSwitchSig = sig;

    const mainSwitch = $('juryFinalSwitch');
    const lbSwitch = $('renderLightboxSwitch');
    if (switcherImages.length < 2) {
      if (mainSwitch) {
        mainSwitch.classList.add('hidden');
        mainSwitch.innerHTML = '';
      }
      if (lbSwitch) {
        lbSwitch.classList.add('hidden');
        lbSwitch.innerHTML = '';
      }
      return;
    }
    const labels = formatRenderItemPillLabels(switcherImages);
    const html = switcherImages
      .map((it, idx) => {
        const active = it.id === activeId;
        const tip = it.name || labels[idx] || `View ${idx + 1}`;
        return `<button type="button" class="seg-btn" data-select-render-item="${esc(it.id)}" title="${esc(tip)}" aria-pressed="${String(active)}">${esc(labels[idx] || `View ${idx + 1}`)}</button>`;
      })
      .join('');
    if (mainSwitch) {
      mainSwitch.innerHTML = html;
      mainSwitch.classList.remove('hidden');
    }
    if (lbSwitch) {
      lbSwitch.innerHTML = html;
      lbSwitch.classList.remove('hidden');
    }
  }

  function setJuryChatError(msg) {
    const errEl = $('juryChatError');
    if (!errEl) return;
    const clean = stripLongDashes(String(msg || '').trim());
    errEl.textContent = clean;
    errEl.classList.toggle('hidden', !clean);
  }

  function autoResizeJuryInput() {
    const inp = $('juryNoteInput');
    if (!inp) return;
    inp.style.height = '28px';
    inp.style.height = `${Math.min(84, Math.max(28, inp.scrollHeight))}px`;
  }

  function resetJuryComposerUi() {
    const inp = $('juryNoteInput');
    if (inp) inp.value = '';
    autoResizeJuryInput();
    const fileInp = $('juryAttachInput');
    if (fileInp) fileInp.value = '';
    const chatBox = $('juryChatBox');
    if (chatBox) chatBox.classList.remove('is-dragover');
    setJuryChatError('');
    renderPendingJuryAttachments();
    updateJurySendButtonState();
  }

  function syncPinTimeButtonLabel() {
    const pinBtn = $('juryPinTimeBtn');
    const videoEl = $('juryFinalVideo');
    if (!pinBtn || !videoEl) return;
    const sec = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
    const tc = formatMMSS(sec);
    const label = `@ ${tc}`;
    if (pinBtn.textContent !== label) pinBtn.textContent = label;
  }

  function parseTimecodeToSeconds(tc) {
    const parts = String(tc || '').trim().replace(/^@\s*/, '').split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }

  function updateJurySendButtonState() {
    const sendBtn = $('jurySendBtn');
    const inp = $('juryNoteInput');
    if (!sendBtn) return;
    const hasText = Boolean(inp && inp.value.trim().length > 0);
    const hasAtts = state.juryPendingAttachments.length > 0;
    sendBtn.disabled = state.jurySending || (!hasText && !hasAtts);
  }

  function renderPendingJuryAttachments() {
    const wrap = $('juryPendingAttachments');
    if (!wrap) return;
    const list = state.juryPendingAttachments;
    const sig = Array.isArray(list) ? list.map((a) => a.localId).join('|') : '';
    if (sig === state.lastPendingAttsSig) return;
    state.lastPendingAttsSig = sig;
    if (!Array.isArray(list) || list.length === 0) {
      wrap.classList.add('hidden');
      wrap.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML = list
      .map((att) => {
        const thumbHtml = att.previewUrl && isSafeMediaUrl(att.previewUrl, 'image')
          ? `<img class="jury-att-thumb" src="${esc(att.previewUrl)}" alt="">`
          : `<svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M9.8 4.4 5.5 8.7a1.8 1.8 0 0 0 2.55 2.55l4.9-4.9a3 3 0 0 0-4.24-4.24L3.8 7a4.2 4.2 0 0 0 5.94 5.94l4.1-4.1"/></svg>`;
        return `
          <span class="jury-att-chip" title="${esc(att.name)}">
            ${thumbHtml}
            <span class="jury-att-name">${esc(att.name)}</span>
            <button type="button" class="jury-att-remove" data-remove-pending-att="${esc(att.localId)}" aria-label="Remove ${esc(att.name)}">
              <svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg>
            </button>
          </span>
        `;
      })
      .join('');
  }

  function renderJuryNotesList(snap, isPlayableVideo, readOnly = false) {
    const listEl = $('juryNotesList');
    if (!listEl) return;
    const notes = Array.isArray(snap?.jury_notes)
      ? snap.jury_notes.filter((n) => n && typeof n === 'object')
      : [];
    const delKey = Array.from(state.juryDeletingIds).sort().join(',');
    const sig = JSON.stringify([notes, Boolean(isPlayableVideo), Boolean(readOnly), delKey]);
    if (sig === state.lastJuryNotesSig) return;
    state.lastJuryNotesSig = sig;

    if (notes.length === 0) {
      listEl.classList.add('hidden');
      listEl.innerHTML = '';
      return;
    }

    listEl.classList.remove('hidden');
    listEl.innerHTML = notes
      .map((note) => {
        const nid = String(note.id || '');
        const stKey = String(note.status || 'queued').toLowerCase();
        const stMeta = JURY_NOTE_STATUS_META[stKey] || JURY_NOTE_STATUS_META.queued;
        const canDelete = !readOnly && stKey === 'queued' && Boolean(nid);
        const isDeleting = state.juryDeletingIds.has(nid);
        const clk = formatClockHHMM(note.created_at);
        const tcRaw = String(note.timecode || '').trim().replace(/^@\s*/, '');
        const tcHtml = tcRaw
          ? isPlayableVideo
            ? `<button type="button" class="jury-note-tc tnum" data-seek-video="${esc(tcRaw)}" title="Jump video to ${esc(tcRaw)}">@ ${esc(tcRaw)}</button>`
            : `<span class="jury-note-tc tnum">@ ${esc(tcRaw)}</span>`
          : '';
        const delHtml = canDelete
          ? `<button type="button" class="jury-note-del" data-delete-jury-note="${esc(nid)}" title="Delete queued note" aria-label="Delete queued note"${isDeleting ? ' disabled' : ''}>
              <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg>
            </button>`
          : '';
        const atts = Array.isArray(note.attachments) ? note.attachments.filter((a) => a && typeof a === 'object') : [];
        const attsHtml =
          atts.length > 0
            ? `<div class="jury-note-atts">${atts
                .map((a) => {
                  const aName = cleanRenderFileName(a.name || a.id || 'Attachment');
                  return `<span class="jury-note-att" title="${esc(aName)}"><svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M9.8 4.4 5.5 8.7a1.8 1.8 0 0 0 2.55 2.55l4.9-4.9a3 3 0 0 0-4.24-4.24L3.8 7a4.2 4.2 0 0 0 5.94 5.94l4.1-4.1"/></svg><span class="jury-note-att-name">${esc(aName)}</span></span>`;
                })
                .join('')}</div>`
            : '';
        const bodyText = stripLongDashes(String(note.text || '').trim());
        return `
          <div class="jury-note" data-jury-note-id="${esc(nid)}">
            <div class="jury-note-head">
              <div class="jury-note-head-left">
                <span class="jury-status-pill ${esc(stMeta.cls)}">${esc(stMeta.label)}</span>
                ${tcHtml}
              </div>
              <div class="jury-note-head-right">
                ${clk ? `<span class="jury-note-time tnum">${esc(clk)}</span>` : ''}
                ${delHtml}
              </div>
            </div>
            ${bodyText ? `<p class="jury-note-text">${esc(bodyText)}</p>` : ''}
            ${attsHtml}
          </div>
        `;
      })
      .join('');
  }

  function isJuryChatCurrentlyOpen(snap) {
    if (!snap || typeof snap !== 'object') return false;
    if (snap.status === 'done' || snap.status === 'failed' || snap.status === 'cancelled' || snap.status === 'paused_quota') return false;
    return snap.jury_chat_open === true && snap.final_render?.ready === true;
  }

  function syncJuryNotePlaceholder(isPlayableVideo = false) {
    const inp = $('juryNoteInput');
    if (!inp) return;
    const next = isPlayableVideo ? JURY_NOTE_PLACEHOLDER_COMPACT : JURY_NOTE_PLACEHOLDER;
    if (inp.placeholder !== next) inp.placeholder = next;
  }

  function renderJuryChat(snap, isPlayableVideo, opts = {}) {
    const chatBox = $('juryChatBox');
    if (!chatBox) return;
    const composerOpen = isJuryChatCurrentlyOpen(snap);
    const notes = Array.isArray(snap?.jury_notes)
      ? snap.jury_notes.filter((n) => n && typeof n === 'object')
      : [];
    const hasNotes = notes.length > 0;
    const composerEl = $('juryComposerDrop');
    const pendingAttsEl = $('juryPendingAttachments');
    const errEl = $('juryChatError');

    if (!composerOpen && !hasNotes) {
      setJuryChatOpen(false, opts);
      chatBox.classList.remove('is-dragover', 'is-readonly');
      if (composerEl) composerEl.classList.remove('hidden');
      setJuryChatError('');
      return;
    }

    chatBox.classList.toggle('is-readonly', !composerOpen && hasNotes);
    if (!composerOpen) {
      chatBox.classList.remove('is-dragover');
      if (composerEl) composerEl.classList.add('hidden');
      if (pendingAttsEl) pendingAttsEl.classList.add('hidden');
      if (errEl) {
        errEl.classList.add('hidden');
        errEl.textContent = '';
      }
      renderJuryNotesList(snap, isPlayableVideo, true);
      setJuryChatOpen(true, opts);
      return;
    }

    if (composerEl) composerEl.classList.remove('hidden');
    const pinBtn = $('juryPinTimeBtn');
    if (pinBtn) {
      const showPin = Boolean(isPlayableVideo);
      pinBtn.classList.toggle('hidden', !showPin);
      pinBtn.hidden = !showPin;
      if (showPin) syncPinTimeButtonLabel();
    }
    syncJuryNotePlaceholder(Boolean(isPlayableVideo));

    renderJuryNotesList(snap, isPlayableVideo, false);
    renderPendingJuryAttachments();
    updateJurySendButtonState();
    setJuryChatOpen(true, opts);
  }

  function openRenderLightbox() {
    const lb = $('renderLightbox');
    const lbImg = $('renderLightboxImg');
    const mainImg = $('juryFinalImg');
    const rawSrc = mainImg ? mainImg.getAttribute('src') || '' : '';
    if (!lb || !lbImg || !mainImg || !rawSrc || mainImg.classList.contains('hidden') || !isSafeMediaUrl(rawSrc, 'image')) return;
    state.lightboxReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : $('juryFinalImgBtn');
    lbImg.src = rawSrc;
    lbImg.alt = mainImg.alt || 'Final render full size';
    const cap = $('renderLightboxCaption');
    if (cap) cap.textContent = $('juryFinalMeta')?.textContent || 'Final render';
    state.lightboxOpen = true;
    const appShell = $('appShell');
    if (appShell) appShell.inert = true;
    lb.classList.remove('hidden');
    lb.hidden = false;
    lb.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => $('renderLightboxClose')?.focus());
  }

  function closeRenderLightbox(restoreFocus = true) {
    const lb = $('renderLightbox');
    const wasOpen = state.lightboxOpen || Boolean(lb && !lb.classList.contains('hidden'));
    state.lightboxOpen = false;
    const appShell = $('appShell');
    if (appShell) appShell.inert = false;
    if (lb) {
      lb.classList.add('hidden');
      lb.hidden = true;
      lb.setAttribute('aria-hidden', 'true');
    }
    if (wasOpen && restoreFocus) {
      const renderShell = $('juryFinalRenderShell');
      const shellOpen = !renderShell || renderShell.classList.contains('is-open');
      const saved = state.lightboxReturnFocusEl;
      const trigger = saved && saved.isConnected && !saved.classList.contains('hidden') ? saved : $('juryFinalImgBtn');
      if (shellOpen && trigger && !trigger.classList.contains('hidden')) trigger.focus({ preventScroll: true });
    }
    state.lightboxReturnFocusEl = null;
  }

  function applyFinalRenderMediaDom(kind, item, renderKey, mediaRes, snap, opts = {}) {
    const videoWrap = $('juryFinalVideoWrap');
    const videoEl = $('juryFinalVideo');
    const streamFallback = $('juryFinalStreamFallback');
    const imgBtn = $('juryFinalImgBtn');
    const imgEl = $('juryFinalImg');
    const errBox = $('juryFinalError');
    const isVideo = kind === 'video';
    const safeUrl = mediaRes?.url && isSafeMediaUrl(mediaRes.url, isVideo ? 'video' : 'image') ? mediaRes.url : '';
    const hasExplicitError = Boolean(mediaRes?.oversized || (!safeUrl && !mediaRes?.streamOnly && mediaRes?.error));

    if (hasExplicitError) {
      closeRenderLightbox(false);
      if (videoWrap) videoWrap.classList.add('hidden');
      if (videoEl) {
        if (!videoEl.paused) videoEl.pause();
        videoEl.classList.add('hidden');
        videoEl.hidden = true;
        videoEl.removeAttribute('src');
        delete videoEl.dataset.renderKey;
      }
      if (streamFallback) streamFallback.classList.add('hidden');
      if (imgBtn) imgBtn.classList.add('hidden');
      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
        delete imgEl.dataset.renderKey;
      }
      if (errBox) {
        const fname = cleanRenderFileName(mediaRes?.name || item.name || 'artifact');
        let msg = '';
        if (mediaRes.oversized) {
          const sizeStr = formatBytesShort(mediaRes.size);
          const maxStr = formatBytesShort(mediaRes.maxBytes);
          msg =
            sizeStr && maxStr
              ? `Preview unavailable: ${fname} (${sizeStr}) exceeds the ${maxStr} inline limit. Open in Sidecar panel to inspect.`
              : `Preview unavailable: ${fname} exceeds the inline preview size limit. Open in Sidecar panel to inspect.`;
        } else if (mediaRes.error === 'unsafe_media_url') {
          msg = `Preview blocked: unsafe media source for ${fname}.`;
        } else {
          msg = `Preview unavailable for ${fname} (${stripLongDashes(mediaRes.error)}).`;
        }
        errBox.textContent = msg;
        errBox.classList.remove('hidden');
      }
      renderJuryChat(snap, false, opts);
      return;
    }

    if (errBox) {
      errBox.classList.add('hidden');
      errBox.textContent = '';
    }

    if (isVideo) {
      closeRenderLightbox(false);
      if (imgBtn) imgBtn.classList.add('hidden');
      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
        delete imgEl.dataset.renderKey;
      }
      if (videoWrap) videoWrap.classList.remove('hidden');
      const playable = Boolean(safeUrl && !mediaRes?.streamOnly);
      if (videoEl) {
        videoEl.classList.toggle('hidden', !playable);
        videoEl.hidden = !playable;
        if (playable) {
          if (videoEl.dataset.renderKey !== renderKey) {
            videoEl.dataset.renderKey = renderKey;
            videoEl.src = safeUrl;
            videoEl.load();
          }
          syncPinTimeButtonLabel();
        } else {
          if (!videoEl.paused) videoEl.pause();
          videoEl.removeAttribute('src');
          delete videoEl.dataset.renderKey;
        }
      }
      if (streamFallback) {
        streamFallback.classList.toggle('hidden', playable);
        if (!playable) {
          const fname = cleanRenderFileName(mediaRes?.name || item.name || 'final video');
          streamFallback.textContent = `Video render ready (${fname}). Open in Sidecar panel for full streaming playback.`;
        }
      }
      renderJuryChat(snap, playable, opts);
    } else {
      if (videoWrap) videoWrap.classList.add('hidden');
      if (videoEl) {
        if (!videoEl.paused) videoEl.pause();
        videoEl.classList.add('hidden');
        videoEl.hidden = true;
        videoEl.removeAttribute('src');
        delete videoEl.dataset.renderKey;
      }
      if (streamFallback) streamFallback.classList.add('hidden');
      if (imgBtn) imgBtn.classList.remove('hidden');
      if (imgEl) {
        imgEl.classList.remove('hidden');
        imgEl.alt = item.name ? `Final render preview: ${item.name}` : 'Final render preview';
        if (safeUrl && imgEl.dataset.renderKey !== renderKey) {
          imgEl.dataset.renderKey = renderKey;
          imgEl.src = safeUrl;
        }
      }
      if (state.lightboxOpen && safeUrl) {
        const lbImg = $('renderLightboxImg');
        if (lbImg) {
          lbImg.src = safeUrl;
          lbImg.alt = item.name ? `Final render full size: ${item.name}` : 'Final render full size';
        }
        const cap = $('renderLightboxCaption');
        if (cap) cap.textContent = item.name || 'Final render';
      }
      renderJuryChat(snap, false, opts);
    }
  }

  function renderFinalRender(snap, opts = {}) {
    const card = $('juryFinalRender');
    if (!card) return;
    const data = normalizeFinalRenderData(snap?.final_render);
    if (!data) {
      setFinalRenderOpen(false, opts);
      state.lastFinalRenderKey = '';
      state.lastFinalRenderSwitchSig = '';
      state.lastJuryNotesSig = '';
      const videoEl = $('juryFinalVideo');
      if (videoEl) {
        if (!videoEl.paused) videoEl.pause();
        videoEl.removeAttribute('src');
        delete videoEl.dataset.renderKey;
      }
      const imgEl = $('juryFinalImg');
      if (imgEl) {
        imgEl.removeAttribute('src');
        delete imgEl.dataset.renderKey;
      }
      const errBox = $('juryFinalError');
      if (errBox) {
        errBox.classList.add('hidden');
        errBox.textContent = '';
      }
      closeRenderLightbox(false);
      renderJuryChat(snap, false, opts);
      return;
    }

    const selectable = data.switcherImages.length >= 2 ? data.switcherImages : [data.primary];
    let activeItem = selectable.find((it) => it.id === state.selectedFinalRenderId) || selectable[0];
    state.selectedFinalRenderId = activeItem.id;

    const metaEl = $('juryFinalMeta');
    if (metaEl && metaEl.textContent !== activeItem.name) {
      metaEl.textContent = activeItem.name;
      metaEl.title = activeItem.name;
    }

    renderFinalRenderSwitchers(data.switcherImages, activeItem.id);

    const runId = String(snap?.run_id || state.runId || '');
    const activeKind = resolveRenderItemKind(activeItem, data.primaryKind);
    const renderKey = `${runId}|${activeItem.id}|${data.revision}|${activeKind}`;
    const syncMedia = resolveFinalRenderMediaUrlSync(runId, activeItem, data.revision);
    if (syncMedia) {
      state.lastFinalRenderKey = renderKey;
      applyFinalRenderMediaDom(activeKind, activeItem, renderKey, syncMedia, snap, opts);
      setFinalRenderOpen(true, opts);
      return;
    }

    // Async path (MCP App bridge or uncached artifact URL)
    const isAlreadyLoadedVideo = Boolean(
      activeKind === 'video' &&
        $('juryFinalVideo')?.dataset.renderKey === renderKey &&
        !$('juryFinalVideo')?.classList.contains('hidden')
    );
    renderJuryChat(snap, isAlreadyLoadedVideo, opts);
    setFinalRenderOpen(true, opts);
    if (state.lastFinalRenderKey === renderKey) return;
    state.lastFinalRenderKey = renderKey;
    const seq = ++state.finalRenderMediaSeq;
    resolveFinalRenderMediaUrl(runId, activeItem, data.revision).then((mediaRes) => {
      if (seq !== state.finalRenderMediaSeq || !state.snap) return;
      if (String(state.snap.run_id || state.runId || '') !== runId) return;
      applyFinalRenderMediaDom(activeKind, activeItem, renderKey, mediaRes, state.snap);
    });
  }

  function fileToBase64Attachment(file, customName) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read file.'));
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx === -1) {
          reject(new Error('Invalid file encoding.'));
          return;
        }
        const dataBase64 = dataUrl.slice(commaIdx + 1);
        const mime = String(file.type || 'application/octet-stream').toLowerCase();
        const isImg = mime.startsWith('image/') && mime !== 'image/svg+xml';
        resolve({
          localId: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: customName,
          mime,
          size: Number(file.size || 0),
          dataBase64,
          previewUrl: isImg ? dataUrl : '',
        });
      };
      reader.readAsDataURL(file);
    });
  }

  async function addPendingJuryFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;
    setJuryChatError('');
    const errors = [];

    for (const file of files) {
      if (state.juryPendingAttachments.length >= MAX_JURY_ATTACHMENTS) {
        errors.push(`Up to ${MAX_JURY_ATTACHMENTS} attachments per note.`);
        break;
      }
      const mime = String(file.type || '').toLowerCase().trim();
      let name = cleanRenderFileName(file.name || '');
      let extMatch = name.toLowerCase().match(/(\.[a-z0-9]{2,6})$/);
      let ext = extMatch ? extMatch[1] : MIME_EXT_FALLBACK[mime] || '';
      if (!name || /^image\.(png|jpe?g|webp)$/i.test(name)) {
        const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
        name = `pasted_${stamp}${ext || '.png'}`;
        ext = ext || '.png';
      }
      if (mime === 'image/svg+xml' || ext === '.svg' || !ALLOWED_JURY_ATTACHMENT_EXTS.has(ext)) {
        errors.push(`Unsupported file type: ${name}`);
        continue;
      }
      if (Number(file.size || 0) > MAX_JURY_ATTACHMENT_BYTES) {
        errors.push(`${name} exceeds the 10 MiB limit.`);
        continue;
      }
      try {
        const att = await fileToBase64Attachment(file, name);
        state.juryPendingAttachments.push(att);
      } catch {
        errors.push(`Could not attach ${name}.`);
      }
    }

    renderPendingJuryAttachments();
    updateJurySendButtonState();
    if (errors.length > 0) setJuryChatError(errors[0]);
  }

  function captureVideoFramePng(videoEl, timecode) {
    if (!videoEl || videoEl.readyState < 2) return null;
    const vw = Number(videoEl.videoWidth || 0);
    const vh = Number(videoEl.videoHeight || 0);
    if (vw <= 0 || vh <= 0) return null;
    try {
      const scale = vw > 1280 ? 1280 / vw : 1;
      const cw = Math.max(1, Math.round(vw * scale));
      const ch = Math.max(1, Math.round(vh * scale));
      const cv = document.createElement('canvas');
      cv.width = cw;
      cv.height = ch;
      const ctx = cv.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(videoEl, 0, 0, cw, ch);
      const dataUrl = cv.toDataURL('image/png');
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx === -1) return null;
      const dataBase64 = dataUrl.slice(commaIdx + 1);
      const safeTc = String(timecode || '00:00').replace(/:/g, '-');
      return {
        localId: `frame_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: `frame_${safeTc}.png`,
        mime: 'image/png',
        size: Math.round((dataBase64.length * 3) / 4),
        dataBase64,
        previewUrl: dataUrl,
        isFrameSnap: true,
      };
    } catch {
      return null;
    }
  }

  function pinCurrentVideoFrame() {
    const videoEl = $('juryFinalVideo');
    const inp = $('juryNoteInput');
    if (!videoEl || videoEl.classList.contains('hidden')) return;
    setJuryChatError('');
    const sec = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
    const tc = formatMMSS(sec);
    state.juryPinnedTimecode = tc;

    if (inp) {
      const cur = inp.value;
      const prefixRe = /^@\s*\d{1,2}:\d{2}(?::\d{2})?\s*/;
      if (prefixRe.test(cur)) {
        inp.value = cur.replace(prefixRe, `@ ${tc} `);
      } else {
        inp.value = cur ? `@ ${tc} ${cur}` : `@ ${tc} `;
      }
      inp.focus();
      const endPos = inp.value.length;
      try { inp.setSelectionRange(endPos, endPos); } catch {}
      autoResizeJuryInput();
    }

    const snapAtt = captureVideoFramePng(videoEl, tc);
    if (snapAtt) {
      if (state.juryPendingAttachments.length >= MAX_JURY_ATTACHMENTS) {
        const prevFrameIdx = state.juryPendingAttachments.findIndex((a) => a.isFrameSnap);
        if (prevFrameIdx >= 0) {
          state.juryPendingAttachments.splice(prevFrameIdx, 1, snapAtt);
        } else {
          setJuryChatError(`Up to ${MAX_JURY_ATTACHMENTS} attachments per note.`);
        }
      } else {
        state.juryPendingAttachments.push(snapAtt);
      }
      renderPendingJuryAttachments();
    }
    updateJurySendButtonState();
  }

  async function sendJuryNoteViaBridge(runId, notePayload) {
    const fullPayload = { runId, ...notePayload };
    if (typeof window.ArenaBridge?.sendJuryNote === 'function') {
      const res = await window.ArenaBridge.sendJuryNote(runId, fullPayload);
      if (res && res.ok === false) {
        throw new Error(res.message || res.error || (res.status ? `HTTP ${res.status}` : 'Could not send note to Jury.'));
      }
      return res;
    }
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const r = await fetcher('/api/jury-note', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FoxSwarm-CSRF': '1' },
      body: JSON.stringify(fullPayload),
      cache: 'no-store',
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok || json?.ok === false) throw new Error(json?.message || json?.error || `HTTP ${r.status}`);
    return json;
  }

  async function deleteJuryNoteViaBridge(runId, noteId) {
    if (typeof window.ArenaBridge?.deleteJuryNote === 'function') {
      const res = await window.ArenaBridge.deleteJuryNote(runId, noteId);
      if (res && res.ok === false) {
        throw new Error(res.message || res.error || (res.status ? `HTTP ${res.status}` : 'Could not delete note.'));
      }
      return res;
    }
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const reqInit = {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-FoxSwarm-CSRF': '1' },
      body: JSON.stringify({ runId, noteId }),
      cache: 'no-store',
    };
    let r = await fetcher('/api/jury-note', reqInit);
    if (r.status === 405) {
      r = await fetcher('/api/jury-note/delete', { ...reqInit, method: 'POST' });
    }
    const json = await r.json().catch(() => ({}));
    if (!r.ok || json?.ok === false) throw new Error(json?.message || json?.error || `HTTP ${r.status}`);
    return json;
  }

  async function submitJuryNote() {
    if (state.jurySending || !state.snap || !isJuryChatCurrentlyOpen(state.snap)) return;
    const inp = $('juryNoteInput');
    const rawText = inp ? inp.value.trim() : '';
    const atts = state.juryPendingAttachments.map((a) => ({
      name: a.name,
      mime: a.mime,
      dataBase64: a.dataBase64,
    }));
    if (!rawText && atts.length === 0) return;

    const parsedTcMatch = rawText.match(/@\s*(\d{1,2}:\d{2}(?::\d{2})?)/);
    const timecode = parsedTcMatch ? parsedTcMatch[1] : state.juryPinnedTimecode || '';
    const text = rawText || (timecode ? `Review frame at @ ${timecode}` : 'Attached reference');
    const runId = String(state.snap.run_id || state.runId || '');
    if (!runId) return;

    state.jurySending = true;
    setJuryChatError('');
    updateJurySendButtonState();

    try {
      const res = await sendJuryNoteViaBridge(runId, {
        text,
        ...(timecode ? { timecode } : {}),
        ...(atts.length > 0 ? { attachments: atts } : {}),
      });
      if (inp) inp.value = '';
      autoResizeJuryInput();
      state.juryPendingAttachments = [];
      state.juryPinnedTimecode = '';
      renderPendingJuryAttachments();

      const createdNote = res?.note && typeof res.note === 'object' ? res.note : null;
      if (createdNote && state.snap && String(state.snap.run_id || state.runId || '') === runId) {
        const curNotes = Array.isArray(state.snap.jury_notes) ? state.snap.jury_notes.slice() : [];
        if (!curNotes.some((n) => n && n.id === createdNote.id)) {
          curNotes.push(createdNote);
          state.snap.jury_notes = curNotes;
          state.lastJuryNotesSig = '';
          const playableVideo = Boolean(
            $('juryFinalVideo') && !$('juryFinalVideo').classList.contains('hidden')
          );
          renderJuryNotesList(state.snap, playableVideo);
        }
      }
      refresh(true);
    } catch (err) {
      setJuryChatError(err?.message || 'Could not send note to Jury.');
    } finally {
      state.jurySending = false;
      updateJurySendButtonState();
    }
  }

  async function handleDeleteJuryNote(noteId) {
    if (!noteId || !state.snap || state.juryDeletingIds.has(noteId)) return;
    const notes = Array.isArray(state.snap.jury_notes) ? state.snap.jury_notes : [];
    const target = notes.find((n) => n && String(n.id) === noteId);
    if (!target || String(target.status || '').toLowerCase() !== 'queued') return;
    const runId = String(state.snap.run_id || state.runId || '');
    if (!runId) return;

    state.juryDeletingIds.add(noteId);
    setJuryChatError('');
    const playableVideo = Boolean(
      $('juryFinalVideo') && !$('juryFinalVideo').classList.contains('hidden')
    );
    renderJuryNotesList(state.snap, playableVideo);

    try {
      await deleteJuryNoteViaBridge(runId, noteId);
      if (state.snap && String(state.snap.run_id || state.runId || '') === runId) {
        state.snap.jury_notes = (state.snap.jury_notes || []).filter((n) => !n || String(n.id) !== noteId);
        state.lastJuryNotesSig = '';
        renderJuryNotesList(state.snap, playableVideo);
      }
      refresh(true);
    } catch (err) {
      setJuryChatError(err?.message || 'Could not delete note.');
      refresh(true);
    } finally {
      state.juryDeletingIds.delete(noteId);
      if (state.snap) renderJuryNotesList(state.snap, playableVideo);
    }
  }

  function renderJury(snap, opts = {}) {
    const verdicts = snap.verdicts || [];
    const exps = snap.experiment_log || [];
    const target = snap.target_score || 93;
    const sleeping = snap.status !== 'running';
    const noCurrentJury =
      verdicts.length === 0 &&
      (Boolean(snap.jury_pending_new_run) ||
        snap.jury?.current_run_ready === false ||
        snap.current_run_jury_done === false ||
        snap.best_min_score == null);
    const pendingLabel =
      snap.status === 'running'
        ? 'Pending'
        : snap.status === 'paused_quota'
          ? 'Quota paused'
          : snap.status === 'failed'
            ? 'Run failed'
            : 'No jury yet';

    const curveModel = computeJuryQualityModel(
      exps,
      verdicts,
      target,
      snap.best_min_score,
      snap.preflight,
      {
        runId: snap.latest_run_id || snap.run_id || state.runId || '',
        juryPending: noCurrentJury,
        pendingLabel,
        latestRunId: snap.latest_run_id || null,
        phaseTimings: snap.phase_timings || [],
      }
    );
    const curveCardEl = $('juryCurveCard');
    if (curveCardEl && curveModel.sig !== state.lastJuryCurveHtml) {
      const wasPending = curveCardEl.classList.contains('is-pending');
      const isPendingNow = curveModel.score == null;
      state.lastJuryCurveHtml = curveModel.sig;
      const patchedInPlace = patchJuryQualityCardInPlace(curveCardEl, curveModel);
      curveCardEl.classList.toggle('is-pending', isPendingNow);
      curveCardEl.classList.toggle('is-scored', !isPendingNow);
      if (patchedInPlace && wasPending !== isPendingNow && !opts?.instant && !prefersReducedMotion()) {
        if (curveCardEl._settleTimer) clearTimeout(curveCardEl._settleTimer);
        curveCardEl.classList.remove('is-settling');
        void curveCardEl.offsetWidth;
        curveCardEl.classList.add('is-settling');
        curveCardEl._settleTimer = setTimeout(() => {
          curveCardEl._settleTimer = 0;
          curveCardEl.classList.remove('is-settling');
        }, 320);
      }
    }

    renderFinalRender(snap, opts);

    const tlEl = $('juryTimeline');
    let tlEmpty = false;
    let tlHtml = '';
    if (verdicts.length === 0) {
      const livePartials = Array.isArray(snap.live_partial_verdicts) ? snap.live_partial_verdicts : [];
      const currentJudges = (snap.agents || []).filter(
        (a) => !a.is_historical && !a.is_planned && isJudgeAgent(a)
      );
      if (currentJudges.length > 0 || livePartials.length > 0) {
        const rows = currentJudges.length > 0 ? currentJudges : livePartials.map((p, idx) => ({
          id: `partial_j_${idx}`,
          role: p.judge,
          stage_id: 's4_jury_vision',
          raw_stage: 'stage_3_judge',
          mascot_key: p.mascot_key,
          status: 'done',
          conversation_id: p.conversation_id || '',
        }));
        tlHtml = rows
          .map((ag) => {
            const isWorking = isAgentActivelyRunning(ag, snap);
            const isCancelledJudge = snap.status === 'cancelled' && !isWorking && ag.status !== 'done';
            const isPausedQuotaJudge = snap.status === 'paused_quota' && !isWorking && ag.status !== 'done';
            const roleLow = String(ag.role || '').toLowerCase();
            const partial = livePartials.find((p) => {
              const pLow = String(p.judge || '').toLowerCase();
              return pLow === roleLow || (p.conversation_id && p.conversation_id === ag.conversation_id);
            });
            const isSleepingJudge = isAgentSleeping(ag, snap);
            const jm = mascotForAgent(ag, isSleepingJudge);
            const title = cleanJudgeTitle(ag.role || jm.shortRole);
            const summary = partial
              ? plainVerdictTagline(partial, target)
              : isWorking
                ? explainAgentMessage(ag, snap)
                : isCancelledJudge
                  ? 'Stopped when run was cancelled.'
                  : isPausedQuotaJudge
                    ? 'Paused for quota reset; will continue after resume.'
                    : ag.status === 'done'
                      ? 'Evaluation submitted; waiting for peer judge to finalize round.'
                      : 'Waiting for the Champion build before starting evaluation.';
            const partialTone = partial ? verdictTone(partial, target) : '';
            const rightBadge = partial
              ? `<span class="row-score ${partialTone} tnum">${esc(partial.score)}/100</span>`
              : isWorking
                ? '<span class="row-state-live">Live</span>'
                : isCancelledJudge
                  ? '<span class="row-time">Cancelled</span>'
                  : isPausedQuotaJudge
                    ? '<span class="row-time">Paused</span>'
                    : ag.status === 'done'
                      ? '<span class="row-time">Done</span>'
                      : '<span class="row-time">Pending</span>';
            const dotCls = partial ? partialTone : isWorking || ag.status === 'done' ? 'ok' : '';
            return `
              <article class="tl-item">
                <span class="tl-dot ${dotCls}" aria-hidden="true"></span>
                <div class="tl-card">
                  <div class="tl-row is-static">
                    <span class="row-tile ${isWorking ? 'is-working' : ''}" style="background:${esc(jm.tile)}">
                      ${mascotMediaHtml(jm, jm.shortRole)}
                      ${isWorking ? '<span class="row-dot running"></span>' : ''}
                    </span>
                    <div class="tl-main">
                      <div class="tl-title">${esc(title)}</div>
                      <p class="tl-summary${isWorking ? ' is-shimmer' : ''}">${esc(summary)}</p>
                      ${partial ? renderVerdictCapLineHtml(verdictCapInfo(partial)) : ''}
                    </div>
                    <span class="tl-right">${rightBadge}</span>
                  </div>
                </div>
              </article>
            `;
          })
          .join('');
      } else {
        tlEmpty = true;
        tlHtml =
          snap.status === 'cancelled'
            ? '<div id="juryEmptyState" class="wait-card jury-empty-state">Run cancelled before Jury evaluation.</div>'
            : snap.status === 'failed'
              ? '<div id="juryEmptyState" class="wait-card jury-empty-state">Run failed before Jury evaluation.</div>'
              : snap.status === 'paused_quota'
                ? '<div id="juryEmptyState" class="wait-card jury-empty-state">Run paused for quota reset. Jury evaluation will continue automatically after resume.</div>'
                : snap.status === 'done' && snap.current_run_jury_done === false
                  ? '<div id="juryEmptyState" class="wait-card jury-empty-state">No Jury evaluation ran for this request.</div>'
                  : '<div id="juryEmptyState" class="wait-card jury-empty-state">The Jury will evaluate the output automatically once the Champion is assembled.</div>';
      }
    } else {
      tlHtml = verdicts
        .map((v, idx) => {
          const sc = Number(v.score || 0);
          const issues = cleanTextList(v.blocking_issues);
          const isApproved = isVerdictApproved(v);
          const tone = verdictTone(v, target);
          const hasValidVerdictMascot =
            typeof v.mascot_key === 'string' && VALID_MASCOT_KEYS.has(v.mascot_key.trim());
          const matchedJudgeAg = (snap.agents || []).find(
            (a) =>
              a &&
              !a.is_planned &&
              isJudgeAgent(a) &&
              ((v.conversation_id && a.conversation_id === v.conversation_id) ||
                cleanJudgeTitle(a.role).toLowerCase() === cleanJudgeTitle(v.judge).toLowerCase())
          ) || null;
          const judgeSleeping = matchedJudgeAg ? isAgentSleeping(matchedJudgeAg, snap) : sleeping;
          const jm = hasValidVerdictMascot
            ? mascotForJudge(v, judgeSleeping)
            : matchedJudgeAg
              ? mascotForAgent(matchedJudgeAg, judgeSleeping)
              : mascotForJudge(v, judgeSleeping);
          const title = cleanJudgeTitle(v.judge || jm.shortRole);
          const tagline = plainVerdictTagline(v, target);
          const capInfo = verdictCapInfo(v);
          const capLineHtml = renderVerdictCapLineHtml(capInfo);
          const scoreAria = `${sc} out of 100${capInfo.from != null ? `, capped from ${capInfo.from}` : ''}`;
          const isOpen = state.openJudgeIdx === idx;
          const judgeClk = formatClockHHMM(v.ts || v.finished_at || v.updated_at);

          let drawerHtml = '';
          if (isOpen) {
            const statusTxt =
              issues.length === 0 && (sc >= target || isApproved)
                ? 'Approved'
                : 'Revision requested';
            const judgeLinkHtml = v.conversation_id
              ? `<button type="button" class="row-link-btn" style="margin:0" data-open-native-agent="${esc(v.conversation_id)}">Open chat</button>`
              : '';

            drawerHtml = `
              <div class="tl-drawer" id="tl-drawer-${idx}">
                ${renderVerdictDetailsHtml(v, target)}
                <div class="drawer-foot">
                  <span class="tnum">${esc(statusTxt)}${judgeClk ? ` · ${esc(judgeClk)}` : ''}</span>
                  ${judgeLinkHtml}
                </div>
              </div>
            `;
          }

          return `
            <article class="tl-item ${isOpen ? 'is-open' : ''}">
              <span class="tl-dot ${tone}" aria-hidden="true"></span>
              <div class="tl-card">
                <div class="tl-row" role="button" tabindex="0" aria-expanded="${String(isOpen)}"${isOpen ? ` aria-controls="tl-drawer-${idx}"` : ''} data-click-judge="${idx}">
                  <span class="row-tile" style="background:${esc(jm.tile)}">
                    ${mascotMediaHtml(jm, jm.shortRole)}
                  </span>
                  <div class="tl-main">
                    <div class="tl-title">${esc(title)}</div>
                    <p class="tl-summary">${esc(tagline)}</p>
                    ${capLineHtml}
                  </div>
                  <span class="tl-right">
                    <span class="row-score ${tone} tnum" aria-label="${esc(scoreAria)}">${esc(sc)}/100</span>
                    <span class="tl-right-meta">
                      ${judgeClk ? `<span class="row-time tnum">${esc(judgeClk)}</span>` : ''}
                      <svg class="tl-chev" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M4.5 6.5 8 10l3.5-3.5"/>
                      </svg>
                    </span>
                  </span>
                </div>
                ${drawerHtml}
              </div>
            </article>
          `;
        })
        .join('');
    }
    tlEl.classList.toggle('is-empty', tlEmpty);
    if (tlHtml !== state.lastJuryTimelineHtml) {
      const prevMode = tlEl.dataset.tlMode || '';
      const nextMode = tlEmpty ? 'empty' : verdicts.length > 0 ? 'verdicts' : 'live';
      state.lastJuryTimelineHtml = tlHtml;
      tlEl.innerHTML = tlHtml;
      tlEl.dataset.tlMode = nextMode;
      if (prevMode && prevMode !== nextMode && !opts?.instant && !prefersReducedMotion()) {
        if (tlEl._revealTimer) clearTimeout(tlEl._revealTimer);
        tlEl.classList.remove('is-revealing');
        void tlEl.offsetWidth;
        tlEl.classList.add('is-revealing');
        tlEl._revealTimer = setTimeout(() => {
          tlEl._revealTimer = 0;
          tlEl.classList.remove('is-revealing');
        }, 320);
      }
    }

    renderJuryHistoryBubble(snap);
  }

  // -------------------------------------------------------------------------
  // STRICT PER-CONVERSATION DATA LOADING & ZERO-WASTE POLLING
  // -------------------------------------------------------------------------
  const isHidden = () => document.hidden || window.innerWidth === 0 || window.innerHeight === 0;

  function showEmptyState() {
    const skel = $('skeleton');
    if (skel) {
      skel.classList.add('hidden');
      skel.setAttribute('aria-busy', 'false');
    }
    closeRenderLightbox(false);
    stopQuotaEtaTimer();
    setFocusIslandOpen(false);
    setGoalCardOpen(false, { instant: true });
    setHeroCardOpen(false, { instant: true });
    setFinalRenderOpen(false, { instant: true });
    setJuryChatOpen(false, { instant: true });
    bgNotifier.reset();
    if (graphCtrl?.reset) graphCtrl.reset();
    else if (graphCtrl?.setScopeMode) graphCtrl.setScopeMode('current');
    $('appShell').classList.add('hidden');
    const emptyEl = $('emptyShell');
    const wasEmptyHidden = Boolean(emptyEl?.classList.contains('hidden'));
    $('emptyFoxImg').src = mascotSrc('directeur', true);
    if (emptyEl) {
      emptyEl.classList.remove('hidden');
      if (wasEmptyHidden) triggerShellEntrance(emptyEl);
    }
    closeRunSwitcher(false);
    syncVisibleVideos();
  }

  function pickCanonicalRunId(runs) {
    if (!Array.isArray(runs) || runs.length === 0) return null;
    const cont = runs.find(
      (r) => r && (r.is_continuous_chat || String(r.run_id || '').startsWith('chat_'))
    );
    return cont?.run_id || runs[0]?.run_id || null;
  }

  async function loadRuns(preferred) {
    const cid = currentConversationId();
    state.lastConvId = cid;
    const strict = isStrictConversationScope(cid);

    try {
      state.runs = await window.ArenaBridge.listRuns({ convId: cid, strict });
      if (window.__ARENA_UI_PREFS__) {
        applySyncedPrefs(window.__ARENA_UI_PREFS__, false);
      }
    } catch {
      state.runs = [];
    }

    if (state.explicitRunParam && state.runId) {
      // Allow explicit standalone QA `?run=<id>` inspection
    } else if (preferred && state.runs.some((r) => r.run_id === preferred)) {
      state.runId = preferred;
    } else if (!state.runId || !state.runs.some((r) => r.run_id === state.runId)) {
      state.runId = pickCanonicalRunId(state.runs);
    }

    if (!state.runId) {
      state.snap = null;
      state.lastEtag = '';
      showEmptyState();
      syncSseSubscription();
      return;
    }

    await refresh(true);
    if (!state.snap) {
      showEmptyState();
    } else {
      applyFocusVisibility();
    }
    syncSseSubscription();
  }

  async function refresh(force = false, opts = {}) {
    const cid = currentConversationId();
    const convSwitched = cid !== state.lastConvId;
    const allowHidden = Boolean(opts && opts.allowHidden);
    if (!force && !convSwitched && ((!allowHidden && isHidden()) || state.refreshInFlight)) return;
    const rSeq = ++state.refreshSeq;
    state.refreshInFlight = true;
    try {
      // Detect if the user switched conversations in Antigravity!
      // If the user opened a CHILD SUB-AGENT of the current chat, backend resolves the SAME parent run_id -> ZERO reset!
      if (convSwitched) {
        state.lastConvId = cid;
        try {
          const nextRuns = await window.ArenaBridge.listRuns({ convId: cid, strict: isStrictConversationScope(cid) });
          if (rSeq !== state.refreshSeq) return;
          const nextId = pickCanonicalRunId(nextRuns);
          if (nextId && nextId === state.runId) {
            // Same parent Arena session (user opened a sub-agent child chat!) -> keep UI 100% steady!
            state.runs = nextRuns;
          } else {
            state.runs = nextRuns;
            resetRunScopedState(nextId);
            if (!state.runId) {
              state.snap = null;
              showEmptyState();
              return;
            }
            force = true;
          }
        } catch {
          // ignore transient glitch
        }
      }

      if (!state.runId) {
        if (rSeq === state.refreshSeq) state.refreshInFlight = false;
        await loadRuns(null);
        return;
      }

      // Continuous chat mode (chat_<rootConvId>): stay smoothly on the unified stream with zero reset!
      // When still on live_<convId>, seamlessly upgrade once to chat_<rootConvId> on the 1st tournament.
      state.pollTick = (state.pollTick || 0) + 1;
      const isContinuous = String(state.runId).startsWith('chat_');
      const isLiveOnly = String(state.runId).startsWith('live_');
      const shouldCheckNewRuns =
        !state.explicitRunParam && (isLiveOnly || state.pollTick % 3 === 0);
      if (shouldCheckNewRuns) {
        try {
          const freshRuns = await window.ArenaBridge.listRuns({ convId: cid, strict: isStrictConversationScope(cid) });
          if (rSeq !== state.refreshSeq) return;
          if (isStrictConversationScope(cid) && (!Array.isArray(freshRuns) || freshRuns.length === 0)) {
            state.runs = [];
            resetRunScopedState(null);
            state.snap = null;
            showEmptyState();
            return;
          }
          const continuousRun = freshRuns.find(
            (r) => r && (r.is_continuous_chat || String(r.run_id || '').startsWith('chat_'))
          );
          if (isContinuous) {
            state.runs = freshRuns;
            if (continuousRun && continuousRun.run_id !== state.runId) {
              resetRunScopedState(continuousRun.run_id);
              force = true;
            }
          } else if (isLiveOnly) {
            state.runs = freshRuns;
            const upgraded =
              continuousRun ||
              freshRuns.find((r) => !String(r.run_id || '').startsWith('live_'));
            if (upgraded && upgraded.run_id !== state.runId) {
              resetRunScopedState(upgraded.run_id);
              force = true;
            }
          } else {
            const curMeta = state.runs.find((r) => r.run_id === state.runId) || null;
            const curMtime = Number(curMeta?.mtimeMs || 0);
            state.runs = freshRuns;
            const nextRunning = freshRuns.find(
              (r) =>
                !String(r.run_id || '').startsWith('live_') &&
                r.status === 'running' &&
                r.run_id !== state.runId &&
                Number(r.mtimeMs || 0) > curMtime
            );
            const newerReal = !nextRunning
              ? freshRuns.find(
                  (r) =>
                    !String(r.run_id || '').startsWith('live_') &&
                    r.run_id !== state.runId &&
                    Number(r.mtimeMs || 0) > curMtime + 2000
                )
              : null;
            const targetRun = continuousRun || nextRunning || newerReal;
            const keepPinned = Boolean(
              state.userPinnedRunId &&
                state.userPinnedRunId === state.runId &&
                freshRuns.some((r) => r && r.run_id === state.userPinnedRunId)
            );
            if (!keepPinned && targetRun && targetRun.run_id !== state.runId) {
              resetRunScopedState(targetRun.run_id);
              force = true;
            }
          }
        } catch {
          // continue with current snapshot
        }
      }

      try {
        const reqRunId = state.runId;
        const runOpts = { etag: force ? '' : state.lastEtag };
        if (state.demoStep !== null && state.demoStep !== '') runOpts.demoStep = state.demoStep;
        const snap = await window.ArenaBridge.getRun(reqRunId, runOpts);
        if (rSeq !== state.refreshSeq || state.runId !== reqRunId) return;
        if (!snap || snap.error || snap.unchanged) return;
        const prevSnap = state.snap;
        const wasShellHidden = Boolean($('appShell')?.classList.contains('hidden'));
        if (isNewLaunchTransition(prevSnap, snap)) {
          state.tasksOpen = null;
          state.openJudgeIdx = null;
          state.lastAnimatedScore = null;
          state.lastGoalSig = '';
          state.lastGroupsStructSig = '';
          state.lastMembersStructSig = '';
          state.lastJuryCurveHtml = '';
          if ($('juryCurveCard')?.dataset) delete $('juryCurveCard').dataset.juryScopeKey;
          state.lastJuryTimelineHtml = '';
          state.seenFinalRenderRev = '';
          state.selectedFinalRenderId = '';
          state.lastFinalRenderKey = '';
          state.lastFinalRenderSwitchSig = '';
          state.lastJuryNotesSig = '';
          state.lastPendingAttsSig = '';
          state.juryPendingAttachments = [];
          state.juryPinnedTimecode = '';
          closeRenderLightbox(false);
          resetJuryComposerUi();
          if (state.openAgentId) {
            const stillCurrent = (snap.agents || []).some((a) => a && !a.is_historical && a.id === state.openAgentId);
            if (!stillCurrent) state.openAgentId = null;
          }
        }
        state.snap = snap;
        state.lastEtag = snap.etag || '';
        const skel = $('skeleton');
        if (skel) {
          skel.classList.add('hidden');
          skel.setAttribute('aria-busy', 'false');
        }
        $('emptyShell').classList.add('hidden');
        const appShellEl = $('appShell');
        appShellEl.classList.remove('hidden');
        if (wasShellHidden) triggerShellEntrance(appShellEl);
        if (snap.ui_prefs) applySyncedPrefs(snap.ui_prefs, false);
        const mountOpts = wasShellHidden ? { instant: true } : {};
        state.baseElapsed = Number(snap.live_bar?.elapsed_s || 0);
        renderFocusIsland(snap);
        renderHeader(snap);
        if (state.tab === 'overview') {
          state.dirtyTabs.overview = false;
          state.tabFirstMount.overview = false;
          renderGoalCard(snap, mountOpts);
          renderHero(snap, mountOpts);
          renderAgentGroups(snap);
          state.dirtyTabs.members = true;
          state.dirtyTabs.graph = true;
          state.dirtyTabs.jury = true;
        } else if (state.tab === 'members') {
          state.dirtyTabs.members = false;
          state.tabFirstMount.members = false;
          renderMembersTab(snap);
          state.dirtyTabs.overview = true;
          state.dirtyTabs.graph = true;
          state.dirtyTabs.jury = true;
        } else if (state.tab === 'graph') {
          state.dirtyTabs.graph = false;
          state.tabFirstMount.graph = false;
          if (graphCtrl) graphCtrl.update(snap);
          state.dirtyTabs.overview = true;
          state.dirtyTabs.members = true;
          state.dirtyTabs.jury = true;
        } else if (state.tab === 'jury') {
          state.dirtyTabs.jury = false;
          state.tabFirstMount.jury = false;
          renderJury(snap, mountOpts);
          state.dirtyTabs.overview = true;
          state.dirtyTabs.members = true;
          state.dirtyTabs.graph = true;
        }
        applyFocusVisibility();
        syncVisibleVideos();
        bgNotifier.observe(snap);
        if (wasShellHidden) {
          requestAnimationFrame(() => {
            updateTabIndicator(true);
            if (state.tab === 'graph' && graphCtrl) graphCtrl.resize();
          });
        }
        if (prevSnap?.status !== 'running' && snap.status === 'running') {
          scheduleAdaptivePoll(true);
        }
      } catch {
        // Keep last valid frame
      }
    } finally {
      if (rSeq === state.refreshSeq) {
        state.refreshInFlight = false;
        if (ssePendingRefresh && !isHidden()) {
          ssePendingRefresh = false;
          queueMicrotask(() => { if (!state.refreshInFlight) refresh(false); });
        }
      }
    }
  }

  // Event delegation + WCAG 2.2 AA APG keyboard navigation (tablist)
  const tabButtons = Array.from(document.querySelectorAll('.tab'));
  tabButtons.forEach((b, idx) => {
    b.addEventListener('click', () => setTab(b.dataset.tab));
    b.addEventListener('keydown', (e) => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      if (nextIdx !== -1) {
        e.preventDefault();
        const target = tabButtons[nextIdx];
        setTab(target.dataset.tab);
        target.focus();
      }
    });
  });

  $('heroCard')?.addEventListener('click', () => {
    if (canShowOverviewHero(state.snap)) setTab('jury');
  });
  $('heroCard')?.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && canShowOverviewHero(state.snap)) {
      e.preventDefault();
      setTab('jury');
    }
  });

  const focusIslandEl = $('focusIsland');
  if (focusIslandEl) {
    focusIslandEl.setAttribute('aria-expanded', 'false');
    focusIslandEl.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch') return;
      if (!$('focusIslandShell')?.classList.contains('is-open')) return;
      state.focusPointerInside = true;
      if (!state.focusExpanded) {
        scheduleFocusExpandIntent(FOCUS_HOVER_INTENT_MS);
      }
    });
    focusIslandEl.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'touch') return;
      cancelFocusEnterTimer();
      state.focusPointerInside = false;
      setFocusIslandExpanded(false);
    });
    focusIslandEl.addEventListener('pointerdown', () => {
      state.focusViaPointer = true;
    });
    const clearPointerFocusFlag = () => {
      setTimeout(() => {
        state.focusViaPointer = false;
      }, 0);
    };
    focusIslandEl.addEventListener('pointerup', clearPointerFocusFlag);
    focusIslandEl.addEventListener('pointercancel', clearPointerFocusFlag);
    focusIslandEl.addEventListener('focusin', () => {
      if (!$('focusIslandShell')?.classList.contains('is-open')) return;
      if (state.focusViaPointer) return;
      cancelFocusEnterTimer();
      setFocusIslandExpanded(true);
    });
    focusIslandEl.addEventListener('focusout', (e) => {
      if (e.relatedTarget && focusIslandEl.contains(e.relatedTarget)) return;
      cancelFocusEnterTimer();
      if (!state.focusPointerInside) {
        setFocusIslandExpanded(false);
      }
    });
    focusIslandEl.addEventListener('click', (e) => {
      cancelFocusEnterTimer();
      if (e.detail > 0) focusIslandEl.blur();
      openFocusIslandAgent();
    });
    focusIslandEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        cancelFocusEnterTimer();
        if (state.focusExpanded) {
          e.preventDefault();
          state.focusPointerInside = false;
          setFocusIslandExpanded(false);
        }
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        cancelFocusEnterTimer();
        openFocusIslandAgent();
      }
    });
  }

  // Only reveal keyboard focus rings during actual keyboard navigation, never on pointer selection
  document.addEventListener(
    'keydown',
    (e) => {
      if (
        e.key === 'Tab' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Home' ||
        e.key === 'End'
      ) {
        if (!document.documentElement.classList.contains('is-kbd-nav')) {
          document.documentElement.classList.add('is-kbd-nav');
        }
      }
    },
    true
  );
  document.addEventListener(
    'pointerdown',
    () => {
      if (document.documentElement.classList.contains('is-kbd-nav')) {
        document.documentElement.classList.remove('is-kbd-nav');
      }
    },
    true
  );

  document.addEventListener('click', (e) => {
    const switcherBtn = e.target.closest('#runSwitcherBtn');
    if (switcherBtn) {
      e.stopPropagation();
      toggleRunSwitcher('selected');
      return;
    }

    const switchRunOpt = e.target.closest('[data-global-run-id]');
    if (switchRunOpt) {
      e.stopPropagation();
      selectGlobalRun(switchRunOpt.getAttribute('data-global-run-id'));
      return;
    }

    if (state.runSwitcherOpen && !e.target.closest('#sessionTitleWrap')) {
      closeRunSwitcher(false);
    }

    // Explicit "Open chat" opens the real Antigravity conversation (or falls back to agent drawer outside Sidecar)
    const nativeBtn = e.target.closest('[data-open-native-agent]');
    if (nativeBtn) {
      e.stopPropagation();
      const cid = nativeBtn.getAttribute('data-open-native-agent');
      if (cid && window.ArenaBridge.canOpenNativeConversation()) {
        window.ArenaBridge.openNativeConversation(cid);
      } else if (cid && state.snap) {
        const matched = (state.snap.agents || []).find((a) => a.conversation_id === cid);
        if (matched) {
          if (state.tab !== 'members') setTab('members');
          ensureAgentVisibleInMembers(matched, state.snap);
          state.openAgentId = matched.id;
          state.lastMembersHtml = '';
          renderMembersTab(state.snap);
          requestAnimationFrame(() => {
            $('membersRoot')?.querySelector(`[data-row-wrap="${CSS.escape(matched.id)}"]`)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
          });
        }
      }
      return;
    }

    const ovFilter = e.target.closest('[data-overview-filter]');
    if (ovFilter && state.snap) {
      const nextF = ovFilter.getAttribute('data-overview-filter') || 'all';
      if (state.overviewFilter !== nextF) {
        state.overviewFilter = nextF;
        state.lastMembersHtml = '';
        renderMembersTab(state.snap);
        if (e.detail === 0) document.querySelector(`[data-overview-filter="${CSS.escape(nextF)}"]`)?.focus();
      }
      return;
    }

    if (e.target.closest('[data-reset-overview-filter]') && state.snap) {
      state.overviewFilter = 'all';
      state.lastMembersHtml = '';
      renderMembersTab(state.snap);
      if (e.detail === 0) document.querySelector('[data-overview-filter="all"]')?.focus();
      return;
    }

    const waveBtn = e.target.closest('[data-toggle-wave]');
    if (waveBtn && state.snap) {
      const wKey = waveBtn.getAttribute('data-toggle-wave');
      if (wKey) {
        const wasFocused = document.activeElement === waveBtn || e.detail === 0;
        const wasOpen = waveBtn.getAttribute('aria-expanded') === 'true';
        state.overviewGroupsOpen[wKey] = !wasOpen;
        state.lastMembersHtml = '';
        renderMembersTab(state.snap);
        if (wasFocused) document.querySelector(`[data-toggle-wave="${CSS.escape(wKey)}"]`)?.focus({ preventScroll: true });
      }
      return;
    }

    const allWavesBtn = e.target.closest('[data-toggle-all-waves]');
    if (allWavesBtn && state.snap) {
      const wasFocused = document.activeElement === allWavesBtn || e.detail === 0;
      const act = allWavesBtn.getAttribute('data-toggle-all-waves');
      const allAgents = (state.snap.agents || []).filter((a) => a && !a.is_planned);
      const lead = pickLeadAgents({ ...state.snap, agents: allAgents });
      const leadIds = new Set(lead.map((a) => a.id));
      const others = allAgents.filter((a) => !leadIds.has(a.id));
      const currentOthers = others.filter((a) => classifyMemberStatus(a, state.snap) !== 'inactive');
      for (const sec of buildOverviewWaveGroups(currentOthers)) {
        state.overviewGroupsOpen[sec.key] = act === 'expand';
      }
      if (others.some((a) => classifyMemberStatus(a, state.snap) === 'inactive')) {
        state.overviewGroupsOpen.inactive_members = act === 'expand';
      }
      state.lastMembersHtml = '';
      renderMembersTab(state.snap);
      if (wasFocused) document.querySelector('[data-toggle-all-waves]')?.focus({ preventScroll: true });
      return;
    }

    const jhToggle = e.target.closest('[data-toggle-jury-history]');
    if (jhToggle && state.snap) {
      const wasFocused = document.activeElement === jhToggle || e.detail === 0;
      state.juryHistoryOpen = !state.juryHistoryOpen;
      state.lastJuryHistorySig = '';
      renderJuryHistoryBubble(state.snap);
      if (wasFocused) document.querySelector('[data-toggle-jury-history]')?.focus({ preventScroll: true });
      return;
    }

    const jhRunToggle = e.target.closest('[data-toggle-jury-history-run]');
    if (jhRunToggle && state.snap) {
      const rKey = jhRunToggle.getAttribute('data-toggle-jury-history-run');
      if (rKey) {
        const wasFocused = document.activeElement === jhRunToggle || e.detail === 0;
        const wasOpen = jhRunToggle.getAttribute('aria-expanded') === 'true';
        state.juryHistoryRunOpen[rKey] = !wasOpen;
        state.lastJuryHistorySig = '';
        renderJuryHistoryBubble(state.snap);
        if (wasFocused) document.querySelector(`[data-toggle-jury-history-run="${CSS.escape(rKey)}"]`)?.focus({ preventScroll: true });
      }
      return;
    }

    const agRow = e.target.closest('[data-click-agent]');
    if (agRow && state.snap) {
      const aid = agRow.getAttribute('data-click-agent');
      const ag = (state.snap.agents || []).find((a) => a.id === aid);
      if (agRow.classList.contains('task-mascot-btn') && ag) {
        openTaskTargetAgent(ag);
      } else {
        const wasFocused = document.activeElement === agRow || agRow.contains(document.activeElement) || e.detail === 0;
        const scopeEl = agRow.closest('#membersRoot') || agRow.closest('#agentGroups');
        openAgentOrFallback(ag, null);
        if (wasFocused && aid) {
          (scopeEl || document).querySelector(`[data-click-agent="${CSS.escape(aid)}"]`)?.focus({ preventScroll: true });
        }
      }
      return;
    }

    const jRow = e.target.closest('[data-click-judge]');
    if (jRow && state.snap) {
      const raw = jRow.getAttribute('data-click-judge');
      const idx = Number(raw);
      if (raw !== null && raw !== '' && Number.isInteger(idx) && idx >= 0) {
        const wasFocused = document.activeElement === jRow || jRow.contains(document.activeElement) || e.detail === 0;
        state.openJudgeIdx = state.openJudgeIdx === idx ? null : idx;
        renderJury(state.snap);
        if (wasFocused) {
          $('juryTimeline')?.querySelector(`[data-click-judge="${idx}"]`)?.focus({ preventScroll: true });
        }
      } else if (raw) {
        const jAg = (state.snap.agents || []).find((a) => a && !a.is_planned && String(a.id) === raw);
        if (jAg) {
          if (jRow.classList.contains('task-mascot-btn')) {
            openTaskTargetAgent(jAg);
          } else {
            openAgentOrFallback(jAg, null);
          }
        } else {
          const vIdx = (state.snap.verdicts || []).findIndex(
            (v) => v && (String(v.id || '') === raw || String(v.conversation_id || '') === raw)
          );
          if (vIdx >= 0) state.openJudgeIdx = vIdx;
          setTab('jury');
        }
      }
      return;
    }

    const closeLb = e.target.closest('[data-close-lightbox]');
    if (closeLb) {
      closeRenderLightbox(true);
      return;
    }

    const renderSwitchBtn = e.target.closest('[data-select-render-item]');
    if (renderSwitchBtn && state.snap) {
      const nextItemId = renderSwitchBtn.getAttribute('data-select-render-item');
      if (nextItemId && state.selectedFinalRenderId !== nextItemId) {
        state.selectedFinalRenderId = nextItemId;
        state.lastFinalRenderKey = '';
        renderFinalRender(state.snap);
      }
      return;
    }

    const remAttBtn = e.target.closest('[data-remove-pending-att]');
    if (remAttBtn) {
      const localId = remAttBtn.getAttribute('data-remove-pending-att');
      state.juryPendingAttachments = state.juryPendingAttachments.filter((a) => a.localId !== localId);
      renderPendingJuryAttachments();
      updateJurySendButtonState();
      return;
    }

    const delNoteBtn = e.target.closest('[data-delete-jury-note]');
    if (delNoteBtn) {
      const noteId = delNoteBtn.getAttribute('data-delete-jury-note');
      if (noteId) handleDeleteJuryNote(noteId);
      return;
    }

    const seekBtn = e.target.closest('[data-seek-video]');
    if (seekBtn) {
      const tc = seekBtn.getAttribute('data-seek-video');
      const sec = parseTimecodeToSeconds(tc);
      const videoEl = $('juryFinalVideo');
      if (sec !== null && videoEl && !videoEl.classList.contains('hidden')) {
        try {
          videoEl.currentTime = sec;
          syncPinTimeButtonLabel();
          videoEl.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
        } catch {
          // ignore seek errors before metadata loads
        }
      }
      return;
    }
  });

  $('juryFinalImgBtn')?.addEventListener('click', () => {
    openRenderLightbox();
  });

  $('renderLightboxClose')?.addEventListener('click', () => {
    closeRenderLightbox(true);
  });

  $('juryAttachBtn')?.addEventListener('click', () => {
    $('juryAttachInput')?.click();
  });

  $('juryAttachInput')?.addEventListener('change', (e) => {
    const inp = e.currentTarget;
    if (inp?.files && inp.files.length > 0) {
      addPendingJuryFiles(inp.files);
      inp.value = '';
    }
  });

  $('juryPinTimeBtn')?.addEventListener('click', () => {
    pinCurrentVideoFrame();
  });

  const juryVideoEl = $('juryFinalVideo');
  if (juryVideoEl) {
    juryVideoEl.addEventListener('timeupdate', syncPinTimeButtonLabel);
    juryVideoEl.addEventListener('seeked', syncPinTimeButtonLabel);
    juryVideoEl.addEventListener('loadedmetadata', syncPinTimeButtonLabel);
  }

  syncJuryNotePlaceholder(false);

  $('juryNoteInput')?.addEventListener('input', () => {
    setJuryChatError('');
    autoResizeJuryInput();
    updateJurySendButtonState();
  });

  $('juryNoteInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitJuryNote();
    }
  });

  $('jurySendBtn')?.addEventListener('click', () => {
    submitJuryNote();
  });

  const juryChatBoxEl = $('juryChatBox');
  if (juryChatBoxEl) {
    let dragDepth = 0;
    const hasFiles = (e) => {
      const types = e.dataTransfer?.types;
      return Boolean(types && Array.from(types).includes('Files'));
    };
    juryChatBoxEl.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth += 1;
      juryChatBoxEl.classList.add('is-dragover');
    });
    juryChatBoxEl.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      juryChatBoxEl.classList.add('is-dragover');
    });
    juryChatBoxEl.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) juryChatBoxEl.classList.remove('is-dragover');
    });
    juryChatBoxEl.addEventListener('drop', (e) => {
      dragDepth = 0;
      juryChatBoxEl.classList.remove('is-dragover');
      if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
      e.preventDefault();
      addPendingJuryFiles(e.dataTransfer.files);
    });
  }

  document.addEventListener('paste', (e) => {
    if (!state.snap || !isJuryChatCurrentlyOpen(state.snap)) return;
    if (state.tab !== 'jury') return;
    const chatBox = $('juryChatBox');
    const chatShell = $('juryChatShell');
    if (!chatBox || (chatShell ? !chatShell.classList.contains('is-open') : chatBox.classList.contains('hidden'))) return;
    const active = document.activeElement;
    const renderCard = $('juryFinalRender');
    if (active && active !== document.body && renderCard && !renderCard.contains(active)) return;
    const items = Array.from(e.clipboardData?.items || []);
    const fileItems = items
      .filter((it) => it && it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    const directFiles = fileItems.length > 0 ? fileItems : Array.from(e.clipboardData?.files || []);
    if (directFiles.length === 0) return;
    e.preventDefault();
    addPendingJuryFiles(directFiles);
  });

  document.addEventListener('keydown', (e) => {
    state.focusViaPointer = false;
    if (e.key === 'Tab' && state.lightboxOpen) {
      const lb = $('renderLightbox');
      const focusables = lb
        ? Array.from(
            lb.querySelectorAll(
              'button:not([disabled]):not(.hidden), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )
          ).filter((el) => !el.closest('.hidden') && el.offsetParent !== null)
        : [];
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (!lb.contains(active) || active === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!lb.contains(active) || active === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key === 'Escape' && state.lightboxOpen) {
      e.preventDefault();
      closeRenderLightbox(true);
      return;
    }
    if (e.target?.id === 'runSwitcherBtn' && e.key === 'ArrowDown' && !state.runSwitcherOpen) {
      e.preventDefault();
      toggleRunSwitcher('first');
      return;
    }
    if (state.runSwitcherOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRunSwitcher(true);
        return;
      }
      if (e.key === 'Tab') {
        closeRunSwitcher(false);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const pop = $('runSwitcherPopover');
        const opts = pop ? Array.from(pop.querySelectorAll('.run-switcher-item')) : [];
        if (opts.length > 0) {
          e.preventDefault();
          const curIdx = opts.indexOf(document.activeElement);
          let nextIdx = 0;
          if (e.key === 'Home') nextIdx = 0;
          else if (e.key === 'End') nextIdx = opts.length - 1;
          else if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % opts.length : 0;
          else if (e.key === 'ArrowUp') nextIdx = curIdx >= 0 ? (curIdx - 1 + opts.length) % opts.length : opts.length - 1;
          opts[nextIdx]?.focus({ preventScroll: true });
          return;
        }
      }
    }
    if (e.key === 'Escape' && (state.focusExpanded || focusEnterTimer)) {
      e.preventDefault();
      cancelFocusEnterTimer();
      state.focusPointerInside = false;
      setFocusIslandExpanded(false);
    }
    if (
      (e.key === 'Enter' || e.key === ' ') &&
      e.target?.matches?.('[data-click-agent],[data-click-judge]') &&
      e.target.tagName !== 'BUTTON'
    ) {
      e.preventDefault();
      e.target.click();
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !state.lightboxOpen && !state.runSwitcherOpen) {
      const tabMap = { '1': 'overview', '2': 'members', '3': 'graph', '4': 'jury' };
      const targetTab = tabMap[e.key];
      if (targetTab) {
        const active = document.activeElement;
        const el = active || e.target;
        const isEditable = Boolean(
          el?.closest?.('input, textarea, select, [contenteditable="true"]') ||
          el?.isContentEditable
        );
        if (!isEditable) {
          e.preventDefault();
          setTab(targetTab);
          document.querySelector(`.tab[data-tab="${targetTab}"]`)?.focus?.();
        }
      }
    }
  });

  window.addEventListener('resize', () => {
    updateTabIndicator(true);
    if (state.tab === 'graph' && graphCtrl) graphCtrl.resize();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelFocusEnterTimer();
      stopQuotaEtaTimer();
      state.focusPointerInside = false;
      if (state.focusExpanded) setFocusIslandExpanded(false);
      scheduleAdaptivePoll(false);
      return;
    }
    bgNotifier.onFocus();
    refresh(false);
    syncVisibleVideos();
    updateQuotaEtaDisplay();
    syncQuotaEtaTimer();
    scheduleAdaptivePoll(true);
  });

  window.addEventListener('focus', () => {
    bgNotifier.onFocus();
    if (!isHidden()) {
      refresh(false);
      scheduleAdaptivePoll(true);
    }
  });

  let pollTimerId = 0;
  let sseUnsub = null, sseTargetKey = '', sseHealthy = false, sseUnavailable = false, ssePendingRefresh = false;

  function stopSseSubscription() {
    if (typeof sseUnsub === 'function') try { sseUnsub(); } catch {}
    sseUnsub = null; sseTargetKey = ''; sseHealthy = false; ssePendingRefresh = false;
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const rmQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (typeof rmQuery?.addEventListener === 'function') {
      rmQuery.addEventListener('change', () => syncVisibleVideos());
    }
  }

  function syncSseSubscription() {
    if (
      sseUnavailable ||
      (typeof window !== 'undefined' && Boolean(window.sidecar)) ||
      typeof window.ArenaBridge?.subscribe !== 'function' ||
      window.ArenaBridge.getMode?.() !== 'http'
    ) {
      return;
    }
    const convId = currentConversationId(), runId = state.runId || '', key = `${runId}|${convId}`;
    if (sseUnsub && sseTargetKey === key) return;
    stopSseSubscription();
    sseTargetKey = key;
    sseUnsub = window.ArenaBridge.subscribe({ runId, convId }, (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'open' || ev.type === 'ping') {
        if (!sseHealthy) { sseHealthy = true; scheduleAdaptivePoll(false); }
      } else if (ev.type === 'update') {
        if (!sseHealthy) { sseHealthy = true; scheduleAdaptivePoll(false); }
        if (state.refreshInFlight) ssePendingRefresh = true;
        else refresh(false);
      } else if (ev.type === 'error') {
        const was = sseHealthy;
        sseHealthy = false;
        if (ev.closed) { sseUnavailable = true; sseUnsub = null; sseTargetKey = ''; }
        if (was) scheduleAdaptivePoll(false);
      }
    });
  }

  window.addEventListener('pagehide', stopSseSubscription);

  function scheduleAdaptivePoll(immediateBoost = false) {
    if (pollTimerId) clearTimeout(pollTimerId);
    const isActive =
      immediateBoost ||
      (state.snap?.status !== 'cancelled' &&
        (state.snap?.status === 'running' ||
          getNeedsUserCount(state.snap) > 0 ||
          (state.snap?.agents || []).some((a) => a && !a.is_planned && a.status === 'running')));
    const hiddenNow = isHidden();
    const bgTitleWatch = Boolean(hiddenNow && isActive);
    const delayMs = sseHealthy ? 8000 : bgTitleWatch ? 3500 : isActive ? 800 : 2500;
    pollTimerId = setTimeout(async () => {
      const stillHidden = isHidden();
      if (!state.refreshInFlight && (!stillHidden || isActive)) {
        await refresh(false, { allowHidden: stillHidden });
      }
      scheduleAdaptivePoll(false);
    }, delayMs);
  }

  window.addEventListener('storage', (e) => {
    if (e.key !== PREFS_STORAGE_KEY || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue);
      applySyncedPrefs(parsed, false);
    } catch {
      // ignore
    }
  });

  async function boot() {
    setFocusIslandOpen(false);
    await window.ArenaBridge.init({
      onRunSelected: (runId, meta) => {
        if (runId) {
          state.explicitRunParam = Boolean(meta?.explicit);
          resetRunScopedState(runId);
          loadRuns(runId);
        }
      },
      onTeardown: () => {
        if (pollTimerId) {
          clearTimeout(pollTimerId);
          pollTimerId = 0;
        }
        if (_themeSyncTimer) {
          clearTimeout(_themeSyncTimer);
          _themeSyncTimer = 0;
        }
        closeRunSwitcher(false);
        stopSseSubscription();
        stopQuotaEtaTimer();
        cancelFocusEnterTimer();
        focusScheduler.cancel();
        if (graphCtrl?.destroy) graphCtrl.destroy();
        themeObserver.disconnect();
      },
    });
    if (graphCtrl?.setHideInactive) graphCtrl.setHideInactive(state.hideInactive);
    if (graphCtrl?.setViewMode) graphCtrl.setViewMode(state.graphView);
    if (typeof window.ArenaBridge?.getPrefs === 'function') {
      try {
        const serverPrefs = await window.ArenaBridge.getPrefs();
        if (serverPrefs) applySyncedPrefs(serverPrefs, Number(serverPrefs.updatedAt || 0) > 0);
      } catch {
        // continue with defaults
      }
    }
    setTab(state.tab);
    requestAnimationFrame(() => updateTabIndicator(true));
    if (document.fonts && typeof document.fonts.ready?.then === 'function') {
      document.fonts.ready.then(() => updateTabIndicator(true)).catch(() => {});
    }
    await loadRuns(state.runId);

    // Adaptive Swarm-grade live polling: 800 ms while active, automatically 2 500 ms when idle (-70% idle CPU!)
    scheduleAdaptivePoll(false);
  }

  const BOARD_KIND_LABEL = {
    brief: 'Brief',
    handoff: 'Handoff',
    verdict: 'Verdict',
    update: 'Update',
    steering: 'Steering',
  };

  window.FoxSwarmUi = {
    BOARD_KIND_LABEL,
    classifyMemberStatus,
    classifyTaskPhase,
    resolveTaskAgentTarget,
    groupGoalTasksByPhase,
    resolveOverviewHeroScore,
    canShowOverviewHero,
    buildFocusIslandPayload,
    formatQuotaResumeEta,
    createFocusCrossfadeScheduler,
    applyFocusCrossfade,
    createBackgroundNotifier,
    computeJuryQualityModel,
    patchJuryQualityCardInPlace,
    renderJuryQualityCard,
    verdictCapInfo,
    renderVerdictCapLineHtml,
    pickJuryScoreCap,
    esc,
    isSafeMediaUrl,
    canShowGlobalRunSwitcher,
    summarizePreflightChecks,
    formatRenderItemPillLabels,
    safeMascotKey,
    inferMascotKey,
    mascotForAgent,
    mascotForJudge,
    mascotSrc,
    VALID_MASCOT_KEYS: Array.from(VALID_MASCOT_KEYS),
  };

  boot();
})();
