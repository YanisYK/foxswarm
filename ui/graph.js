/**
 * FoxSwarm - 60 FPS Pixel-Exact Graph Engine (`Steps` + `Network`).
 *
 * - Calibrated 1:1 in CSS pixels against `.graph-stage` inner width (ZERO letterboxing,
 *   ZERO top/bottom empty whitespace).
 * - Column titles (`PREP`, `TRACKS`, `CHAMPION`, `JURY`) locked at constant Y across
 *   every width from 300 px to 1440 px+ (ZERO vertical jump on resize).
 * - Monochrome Swarm segmented view switcher (`Steps` 4-column constellation |
 *   `Network` radial hub-and-spoke topology with curved arrows and real exchange counters).
 * - State-scoped visibility projection: `Hide inactive` filters Steps and Network to
 *   running agents strictly in Live mode, shows a calm sleeping empty state with zero
 *   orphan message card when all agents sleep, and auto-bypasses during timeline replay.
 * - Single delegated click/keyboard handler on `#arenaGraphSvg` (0 listener leaks)
 *   and strict `prefers-reduced-motion` guard on SVG `<animateMotion>`.
 */
(function () {
  'use strict';

  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (t) => t * t * (3 - 2 * t);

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

  const LANES = [
    { id: 'prep', label: 'Prep', short: 'Prep', tight: 'Prep', mini: 'Prep' },
    { id: 'tracks', label: 'Tracks', short: 'Tracks', tight: 'Tracks', mini: 'Trk' },
    { id: 'groups', label: 'Groups', short: 'Groups', tight: 'Groups', mini: 'Grp' },
    { id: 'champion', label: 'Champion', short: 'Champion', tight: 'Champ', mini: 'Chmp' },
    { id: 'jury', label: 'Jury', short: 'Jury', tight: 'Jury', mini: 'Jury' },
  ];

  // Fixed header rail across every width (300px to 1440px+): zero vertical jump
  const TITLE_Y = 14;
  const HEADER_H = 26;

  function laneOfAgent(ag) {
    const rawSt = String(ag?.raw_stage || '').toLowerCase();
    const stId = String(ag?.stage_id || '').toLowerCase();
    const idStr = String(ag?.id || '').toLowerCase();
    const st = `${stId} ${rawSt} ${idStr}`;
    const r = String(ag?.role || '').toLowerCase();

    // 1. Explicit authoritative engine stage routing (never fooled by track topics containing words like "judge" or "jury")
    if (
      rawSt.includes('stage_2_semi') ||
      /(?:^|[_\-\s])semi(?:$|[_\-\s\d])/.test(st) ||
      st.includes('group_synth')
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
      stId === 'v4_2_tournoi' ||
      stId === 's2_focused' ||
      stId === 's2_single' ||
      stId === 's2_builder' ||
      idStr.startsWith('stage_2_focused') ||
      idStr.startsWith('stage_2_single') ||
      idStr.startsWith('stage_2_builder') ||
      idStr.startsWith('stage_2_specialist') ||
      idStr.startsWith('planned_track_')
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
      rawSt.includes('stage_3') ||
      rawSt.includes('judge') ||
      stId === 's4_jury_vision' ||
      stId === 'v4_4_jury' ||
      stId === 'v4_5_audit'
    ) {
      return 'jury';
    }
    if (
      rawSt === 'coordinator' ||
      idStr === 'live_lead' ||
      rawSt.includes('stage_1') ||
      rawSt === 'stage_0' ||
      stId === 's0_init' ||
      stId === 's1_director'
    ) {
      return 'prep';
    }

    // 2. Fallback role-based routing for live chat / legacy snapshots without explicit stage_id
    if (
      !r.includes('improver') &&
      !/^[vw]\d+\s*·/.test(r) &&
      (st.includes('jury') ||
        st.includes('audit') ||
        st.includes('judge') ||
        r.includes('juge') ||
        r.includes('judge') ||
        r.includes('avocat') ||
        r.includes('advocate') ||
        r.includes('devil'))
    ) {
      return 'jury';
    }
    if (
      r.includes('group synth') ||
      r.includes('demi-finaliste') ||
      r.includes('semifinal') ||
      r.includes('wave synth')
    ) {
      return 'groups';
    }
    if (
      st.includes('fusion') ||
      st.includes('finale') ||
      st.includes('synth') ||
      r.includes('fusion') ||
      r.includes('synthesiz') ||
      r.includes('champion') ||
      r.includes('improver') ||
      r.includes('sélecteur') ||
      r.includes('selecteur') ||
      r.includes('selector')
    ) {
      return 'champion';
    }
    if (
      st.includes('tournoi') ||
      st.includes('compete') ||
      st.includes('focused') ||
      st.includes('builder') ||
      /(?:^|[_\-\s])single(?:$|[_\-\s\d])/.test(st) ||
      st.includes('subagent') ||
      /^[vw]\d+\s*·/.test(r) ||
      r.startsWith('v1') ||
      r.startsWith('v2') ||
      r.startsWith('v3') ||
      r.includes('piste') ||
      r.includes('track') ||
      st.includes('specialist') ||
      r.includes('specialist') ||
      r.includes('builder') ||
      r.includes('focused')
    ) {
      return 'tracks';
    }
    return 'prep';
  }

  function partitionBalancedGroups(items, maxGroup = 10) {
    const seq = Array.isArray(items) ? items : [];
    const n = seq.length;
    if (n === 0) return [];
    if (n <= maxGroup) return [seq];
    const count = Math.ceil(n / maxGroup);
    const base = Math.floor(n / count);
    const rem = n % count;
    const out = [];
    let i = 0;
    for (let g = 0; g < count; g++) {
      const size = base + (g < rem ? 1 : 0);
      out.push(seq.slice(i, i + size));
      i += size;
    }
    return out;
  }

  function makeClusterNode(id, tag, title, shortLabel, lane, members, isCancelledRun = false) {
    const list = Array.isArray(members) ? members : [];
    const needsUserCount = isCancelledRun ? 0 : list.filter((m) => Boolean(m.needs_user)).length;
    const activeCount = isCancelledRun ? 0 : list.filter((m) => m.status === 'running' || Boolean(m.needs_user)).length;
    const errorCount = list.filter((m) => m.status === 'error' && !m.needs_user).length;
    const pendingCount = list.filter((m) => m.status === 'pending' && !m.needs_user).length;
    const doneCount = Math.max(0, list.length - activeCount - errorCount - pendingCount);
    const exchangeCount = list.reduce(
      (sum, m) => sum + Math.max(1, Number(m.exchange_count || m.step_count || 1)),
      0
    );
    const status =
      activeCount > 0
        ? 'running'
        : errorCount > 0 && doneCount === 0
          ? 'error'
          : doneCount > 0 || errorCount > 0
            ? 'done'
            : 'pending';
    return {
      id,
      is_cluster: true,
      tag,
      title,
      shortLabel,
      role: title,
      lane,
      members: list,
      needsUserCount,
      activeCount,
      doneCount,
      errorCount,
      pendingCount,
      exchange_count: exchangeCount,
      status,
    };
  }

  function computeStepsTrackLayout(trackCount, W, colCount = 4) {
    const n = Math.max(0, Math.floor(Number(trackCount) || 0));
    const width = Math.max(220, Number(W) || 220);
    const colsTotal = Math.max(1, Math.floor(Number(colCount) || 4));
    const otherCols = Math.max(0, colsTotal - 1);
    if (n <= 8) return { mode: 'single', cols: 1, cellW: 0, cellH: 0, showLabels: true, laneWeight: 1 };

    let maxCols = 0;
    let maxRows = 0;
    if (width >= 1080) { maxCols = 6; maxRows = 10; }
    else if (width >= 860) { maxCols = 5; maxRows = 8; }
    else if (width >= 680) { maxCols = 4; maxRows = 7; }
    else if (width >= 540) { maxCols = 3; maxRows = 6; }
    else if (width >= 300) { maxCols = 2; maxRows = 6; }

    if (maxCols < 2 || n > maxCols * maxRows) {
      return { mode: 'stacked', cols: 1, cellW: 0, cellH: 0, showLabels: true, laneWeight: width < 480 ? 1.28 : 1.18 };
    }

    const minCols = Math.max(2, Math.ceil(n / maxRows));
    const targetRows = width >= 860 ? 5 : 6;
    let cols = clamp(Math.ceil(n / targetRows), minCols, maxCols);
    if (cols > minCols && n % cols === 1 && Math.ceil(n / (cols - 1)) <= Math.min(maxRows, 6)) cols -= 1;

    const weights = { 2: 1.45, 3: 1.95, 4: 2.35, 5: 2.75, 6: 3.25 };
    let laneWeight = weights[cols] || 1.5;
    if (width < 460 && colsTotal >= 5) laneWeight = Math.min(laneWeight, 1.42);

    const padX = colsTotal >= 5 ? (width < 360 ? 4 : 6) : width < 340 ? 4 : 10;
    const gapX = clamp(Math.round(width * (colsTotal >= 5 ? 0.024 : 0.03)), colsTotal >= 5 ? 8 : 10, 32);
    const availAll = Math.max(160, width - padX * 2 - gapX * Math.max(0, colsTotal - 1));
    const tracksLaneW = availAll * (laneWeight / (otherCols + laneWeight));
    const innerPad = width >= 680 ? 16 : 10;
    const subGapX = width >= 900 ? 8 : width >= 540 ? 6 : 4;
    const rawCellW = Math.floor((tracksLaneW - innerPad - subGapX * (cols - 1)) / cols);
    if (rawCellW < 34) return { mode: 'stacked', cols: 1, cellW: 0, cellH: 0, showLabels: true, laneWeight: 1.24 };

    const cellW = clamp(rawCellW, 34, 72);
    const showLabels = cellW >= 52;
    return { mode: 'grid', cols, cellW, cellH: showLabels ? 54 : cellW >= 42 ? 42 : 38, showLabels, laneWeight };
  }

  function computeNetworkRingLayout(rawSpokes, W) {
    const spokeCount = Array.isArray(rawSpokes) ? rawSpokes.length : Math.max(0, Math.floor(Number(rawSpokes) || 0));
    const width = Math.max(220, Number(W) || 220);
    if (spokeCount <= 10) return { mode: 'single', innerCap: spokeCount, outerCap: 0 };

    let innerCap = 0;
    let outerCap = 0;
    if (width >= 1100) { innerCap = 12; outerCap = 52; }
    else if (width >= 900) { innerCap = 10; outerCap = 34; }
    else if (width >= 760) { innerCap = 9; outerCap = 24; }
    else if (width >= 660) { innerCap = 8; outerCap = 18; }

    if (innerCap + outerCap === 0 || spokeCount > innerCap + outerCap) {
      return { mode: 'stacked', innerCap, outerCap };
    }
    return { mode: 'dual_ring', innerCap, outerCap };
  }

  const LANE_CLUSTER_META = {
    prep: { tagPrefix: 'P', titleBase: 'Prep', noun: 'agents' },
    tracks: { tagPrefix: 'G', titleBase: 'Group', noun: 'tracks' },
    groups: { tagPrefix: 'S', titleBase: 'Synth', noun: 'synths' },
    champion: { tagPrefix: 'C', titleBase: 'Champion', noun: 'agents' },
    jury: { tagPrefix: 'J', titleBase: 'Jury', noun: 'judges' },
  };

  function isSoloAgent(ag) {
    return Boolean(ag && (ag.is_solo_turn === true || ag.source_run_id === '__solo_live__'));
  }

  function computePlayIntervalMs(stepCount) {
    const n = Math.max(0, Math.floor(Number(stepCount) || 0));
    if (n > 100) return 250;
    if (n > 60) return 280;
    if (n > 30) return 320;
    return 820;
  }

  function extractItemRunInfo(item) {
    if (!item) return { ids: new Set(), hasAny: false, allSolo: false, isHist: false, isCluster: false };
    if (item.is_cluster && Array.isArray(item.members)) {
      const ids = new Set();
      let nonSoloCount = 0;
      for (const m of item.members) {
        if (!m || isSoloAgent(m)) continue;
        nonSoloCount += 1;
        const rid = String(m.source_run_id || '').trim();
        if (rid) ids.add(rid);
      }
      return {
        ids,
        hasAny: ids.size > 0,
        allSolo: item.members.length > 0 && nonSoloCount === 0,
        isHist: false,
        isCluster: true,
      };
    }
    if (isSoloAgent(item)) {
      return { ids: new Set(), hasAny: false, allSolo: true, isHist: Boolean(item.is_historical), isCluster: false };
    }
    const rid = String(item.source_run_id || '').trim();
    return {
      ids: rid ? new Set([rid]) : new Set(),
      hasAny: Boolean(rid),
      allSolo: false,
      isHist: Boolean(item.is_historical),
      isCluster: false,
    };
  }

  function canConnectCrossRun(fromItem, toItem, isSoloTurn = false) {
    if (isSoloTurn === true) return false;
    if (!fromItem || !toItem || fromItem.is_ghost || toItem.is_ghost) return false;
    const fromInfo = extractItemRunInfo(fromItem);
    const toInfo = extractItemRunInfo(toItem);
    if (fromInfo.allSolo || toInfo.allSolo) return false;
    if (!fromInfo.isCluster && !toInfo.isCluster && fromInfo.isHist !== toInfo.isHist) {
      return false;
    }
    if (fromInfo.hasAny && toInfo.hasAny) {
      for (const id of fromInfo.ids) {
        if (toInfo.ids.has(id)) return true;
      }
      return false;
    }
    return true;
  }

  function buildRunOrderInfo(snap, rawAgents) {
    const isSpecial = (rid) => rid === '__solo_live__' || rid === '__live_followup__';
    const runOrderMap = {};
    if (snap?.run_order_map && typeof snap.run_order_map === 'object') {
      for (const [k, v] of Object.entries(snap.run_order_map)) {
        const num = Number(v);
        if (k && !isSpecial(k) && Number.isFinite(num) && num > 0) runOrderMap[k] = Math.floor(num);
      }
    }
    const distinctAll = new Set();
    const missing = new Map();
    for (const ag of rawAgents) {
      const rid = String(ag.source_run_id || '').trim();
      if (!rid) continue;
      distinctAll.add(rid);
      if (isSpecial(rid) || Object.prototype.hasOwnProperty.call(runOrderMap, rid)) continue;
      const ts = Date.parse(ag.started_at || ag.updated_at || ag.finished_at || '') || 0;
      const prev = missing.get(rid);
      if (!prev) missing.set(rid, { rid, minTs: ts, anyHist: Boolean(ag.is_historical) });
      else {
        if (ts > 0 && (prev.minTs === 0 || ts < prev.minTs)) prev.minTs = ts;
        if (ag.is_historical) prev.anyHist = true;
      }
    }
    if (missing.size > 0) {
      let nextRank = Object.values(runOrderMap).reduce((m, v) => Math.max(m, v), 0);
      const sorted = [...missing.values()].sort((a, b) =>
        a.anyHist !== b.anyHist ? (a.anyHist ? -1 : 1) : a.minTs && b.minTs && a.minTs !== b.minTs ? a.minTs - b.minTs : a.rid.localeCompare(b.rid)
      );
      for (const item of sorted) runOrderMap[item.rid] = ++nextRank;
    }
    const runsCount = Math.max(Math.max(0, Math.floor(Number(snap?.runs_count) || 0)), Object.keys(runOrderMap).length);
    const hasHistoricalAndCurrent =
      rawAgents.some((a) => Boolean(a.is_historical)) && rawAgents.some((a) => !a.is_historical);
    return {
      runOrderMap,
      runsCount,
      hasMultipleRuns: runsCount > 1 || distinctAll.size > 1 || hasHistoricalAndCurrent,
    };
  }

  function scopeGraphAgents(snap, scopeMode = 'current') {
    const rawAgents = (Array.isArray(snap?.agents) ? snap.agents : []).filter((a) => a && !a.is_planned);
    const { runOrderMap, runsCount, hasMultipleRuns } = buildRunOrderInfo(snap, rawAgents);
    const isCancelled = snap?.status === 'cancelled';
    const isCurrentAgent = (a) => !a.is_historical || (!isCancelled && (a.status === 'running' || Boolean(a.needs_user)));
    const currentAgents = rawAgents.filter(isCurrentAgent);
    const liveLead =
      currentAgents.find((a) => a.id === 'live_lead' || isSoloAgent(a)) ||
      currentAgents.find((a) => a.raw_stage === 'coordinator') ||
      rawAgents.find((a) => a.id === 'live_lead') ||
      rawAgents.find((a) => isSoloAgent(a)) ||
      null;
    const followUps = currentAgents.filter((a) => a.source_run_id === '__live_followup__');
    const isFollowUp = followUps.length > 0 && snap?.is_solo_turn !== true;
    const isSolo =
      !isFollowUp &&
      Boolean(
        snap?.is_solo_turn === true ||
          (isSoloAgent(liveLead) &&
            (currentAgents.length === 0 || currentAgents.every((a) => a.id === liveLead.id || isSoloAgent(a))))
      );
    const laneOrder = { prep: 0, tracks: 1, groups: 2, champion: 3, jury: 4 };
    const mode = scopeMode === 'history' ? 'history' : 'current';
    const base = { scopeMode: mode, isSoloTurn: false, hasSoloAgent: isSolo, isFollowUp: false, hasMultipleRuns, runsCount, runOrderMap };

    if (mode === 'history') {
      const rankOf = (ag) => {
        const rid = String(ag?.source_run_id || '').trim();
        if (rid && Object.prototype.hasOwnProperty.call(runOrderMap, rid)) return runOrderMap[rid];
        if (rid === '__live_followup__') return runsCount + 1;
        if (isSoloAgent(ag) || (ag?.id === 'live_lead' && !ag?.is_historical)) return runsCount + 2;
        return ag?.is_historical ? 0 : Math.max(1, runsCount);
      };
      const sorted = rawAgents
        .map((ag, idx) => ({ ag, idx, rr: rankOf(ag), lo: laneOrder[laneOfAgent(ag)] ?? 1 }))
        .sort((a, b) => (a.rr !== b.rr ? a.rr - b.rr : a.lo !== b.lo ? a.lo - b.lo : a.idx - b.idx))
        .map((x) => x.ag);
      return { ...base, agents: sorted };
    }

    if (isSolo) {
      const soloNode =
        liveLead ||
        currentAgents.find((a) => a.raw_stage === 'coordinator') ||
        currentAgents[0] ||
        rawAgents.find((a) => a.raw_stage === 'coordinator') ||
        rawAgents[0] ||
        null;
      return { ...base, agents: soloNode ? [soloNode] : [], isSoloTurn: true };
    }

    if (isFollowUp) {
      const followPool = currentAgents.length > 0 ? currentAgents : followUps;
      const sorted = followPool
        .map((ag, idx) => ({ ag, idx, lead: ag.id === 'live_lead' || ag.raw_stage === 'coordinator' ? 0 : 1, lo: laneOrder[laneOfAgent(ag)] ?? 1 }))
        .sort((a, b) => (a.lo !== b.lo ? a.lo - b.lo : a.lead !== b.lead ? a.lead - b.lead : a.idx - b.idx))
        .map((x) => x.ag);
      return { ...base, agents: sorted, isFollowUp: true };
    }

    const hasHistorical = rawAgents.some((a) => Boolean(a.is_historical));
    const activeWave =
      hasHistorical || snap?.is_continuous_chat || snap?.jury_pending_new_run || snap?.current_run_jury_done === false
        ? currentAgents
        : rawAgents;
    const pool = activeWave.length > 0 ? activeWave : rawAgents;
    const sorted = pool
      .map((ag, idx) => ({ ag, idx, lo: laneOrder[laneOfAgent(ag)] ?? 1 }))
      .sort((a, b) => (a.lo !== b.lo ? a.lo - b.lo : a.idx - b.idx))
      .map((x) => x.ag);
    return { ...base, agents: sorted };
  }

  function partitionLaneForSteps(laneId, agents, opts = {}) {
    const list = Array.isArray(agents) ? agents.filter(Boolean) : [];
    const maxUnstacked = Math.max(1, Math.floor(Number(opts.maxUnstacked) || 6));
    const maxStacks = clamp(Math.floor(Number(opts.maxStacks) || 6), 1, 6);
    const shouldStack =
      opts.forceStack === true || (opts.forceStack !== false && list.length > maxUnstacked);
    if (!shouldStack || list.length <= 1) {
      return { items: list, pinned: [], clusters: [], isStacked: false };
    }

    const maxPinned = Math.max(0, Math.min(2, Number.isFinite(opts.maxPinned) ? Math.floor(opts.maxPinned) : 2));
    const pinned = [];
    const pinnedIds = new Set();
    const tryPin = (ag) => {
      if (!ag || pinnedIds.has(ag.id) || pinned.length >= maxPinned) return;
      pinned.push(ag);
      pinnedIds.add(ag.id);
    };

    for (const ag of list) {
      if ((ag.id === 'live_lead' || ag.raw_stage === 'coordinator' || isSoloAgent(ag)) && !ag.is_historical) {
        tryPin(ag);
      }
    }
    for (let i = list.length - 1; i >= 0 && pinned.length < maxPinned; i--) {
      if (!opts.isCancelled && list[i].status === 'running') tryPin(list[i]);
    }

    const rest = list.filter((ag) => !pinnedIds.has(ag.id));
    if (rest.length <= 1) {
      return { items: [...pinned, ...rest], pinned, clusters: [], isStacked: false };
    }

    const effectiveMaxStacks = Math.max(1, Math.min(maxStacks, maxStacks - pinned.length));
    const minGroup = laneId === 'tracks' ? 10 : 5;
    const groupMax = Math.max(minGroup, Math.ceil(rest.length / effectiveMaxStacks));
    const parts = partitionBalancedGroups(rest, groupMax);
    const meta = LANE_CLUSTER_META[laneId] || { tagPrefix: 'G', titleBase: 'Group', noun: 'agents' };
    const clusterNodes = parts.map((grp, idx) => {
      const gNum = idx + 1;
      const cid = `__cluster_${laneId}_${gNum}`;
      return makeClusterNode(
        cid,
        `${meta.tagPrefix}${gNum}`,
        `${meta.titleBase} ${gNum} · ${grp.length} ${meta.noun}`,
        `${meta.titleBase} ${gNum}`,
        laneId,
        grp,
        Boolean(opts.isCancelled)
      );
    });
    return {
      items: [...pinned, ...clusterNodes],
      pinned,
      clusters: clusterNodes,
      isStacked: true,
    };
  }

  function pickStackPreviewMembers(members, maxCount, getMascot, isSleeping, snap) {
    const list = Array.isArray(members) ? members : [];
    const tiers = [
      list.filter((m) => m.status === 'running'),
      list.filter((m) => m.status === 'error'),
      list.filter((m) => m.status !== 'running' && m.status !== 'error' && m.status !== 'pending'),
      list.filter((m) => m.status === 'pending'),
    ];
    const picked = [];
    const seenIds = new Set();
    const seenKeys = new Set();
    for (const tier of tiers) {
      const deferred = [];
      for (const ag of tier) {
        if (picked.length >= maxCount) break;
        if (!ag || seenIds.has(ag.id)) continue;
        const slp = typeof isSleeping === 'function' ? isSleeping(ag, snap) : ag.status !== 'running';
        const m = getMascot(ag, slp);
        const key = m?.key || m?.src || ag.id;
        if (!seenKeys.has(key)) { seenIds.add(ag.id); seenKeys.add(key); picked.push({ ag, m }); }
        else deferred.push({ ag, m });
      }
      for (const item of deferred) {
        if (picked.length >= maxCount) break;
        if (!seenIds.has(item.ag.id)) { seenIds.add(item.ag.id); picked.push(item); }
      }
      if (picked.length >= maxCount) break;
    }
    return picked;
  }

  function renderMascotStackCardSvg(o) {
    const { ag, x, y, w, h, rx, shown, isFocus, isNet, dataAttrs, bottomLabel, bottomLabelX, getMascot, isSleeping, snap } = o;
    const hasNeedsUser = Number(ag.needsUserCount || 0) > 0;
    const isRunning = ag.activeCount > 0;
    const isErrOnly = ag.errorCount > 0 && ag.doneCount === 0;
    const cls = ['g-node', isNet ? 'g-net-node' : '', 'g-cluster-node', shown ? '' : 'is-dim', hasNeedsUser ? 'is-needs-you' : isRunning ? 'is-active' : '', isFocus ? 'is-focus' : ''].filter(Boolean).join(' ');
    const dotColor = hasNeedsUser ? 'var(--warn)' : isRunning ? 'var(--ok)' : isErrOnly ? 'var(--bad)' : 'var(--ar-fg-2)';
    const isNarrowCard = w < 66;
    const isUltraNarrow = w < 54;
    const statText = hasNeedsUser
      ? (isNarrowCard ? `${ag.needsUserCount} need` : `${ag.needsUserCount} need you`)
      : isRunning
      ? (w >= 112
          ? `${ag.activeCount} live · ${ag.doneCount}/${ag.members.length}`
          : isNarrowCard
            ? `${ag.activeCount} live`
            : `${ag.activeCount} live · ${ag.members.length}`)
      : isErrOnly
        ? (isNarrowCard ? `${ag.errorCount} err` : `${ag.errorCount} err · ${ag.members.length}`)
        : ag.doneCount > 0
          ? (ag.doneCount === ag.members.length
              ? `${ag.doneCount} done`
              : isNarrowCard
                ? `${ag.doneCount}/${ag.members.length}`
                : `${ag.doneCount}/${ag.members.length} done`)
          : `${ag.members.length} wait`;
    const statWide = hasNeedsUser ? `${ag.needsUserCount} needs you · ${ag.activeCount} active` : isRunning ? `${ag.activeCount} active · ${ag.doneCount} done` : ag.errorCount > 0 ? `${ag.doneCount} done · ${ag.errorCount} err` : `${ag.doneCount}/${ag.members.length} done`;
    const statCls = [hasNeedsUser ? 'g-cluster-stat is-needs-you' : isRunning ? 'g-cluster-stat is-live' : isErrOnly ? 'g-cluster-stat is-err' : 'g-cluster-stat', isUltraNarrow ? 'is-tight' : ''].filter(Boolean).join(' ');
    const preview = pickStackPreviewMembers(ag.members, isUltraNarrow ? 2 : 3, getMascot, isSleeping, snap);
    const more = Math.max(0, ag.members.length - preview.length);
    const avS = w >= 108 ? 22 : w >= 86 ? 20 : w >= 66 ? 17 : isUltraNarrow ? 13 : 14;
    const avR = avS / 2;
    const step = Math.round(avS * (isNarrowCard ? 0.48 : 0.56));
    const pillW = more > 0 ? (more >= 10 ? (isUltraNarrow ? 17 : isNarrowCard ? 18 : 22) : (isNarrowCard ? 15 : 18)) : 0;
    const stackW = preview.length > 0 ? avS + (preview.length - 1) * step : 0;
    const gapP = pillW > 0 && stackW > 0 ? (isNarrowCard ? 1.5 : 3) : 0;
    const rowX = x + (w - (stackW + gapP + pillW)) / 2;
    const avCy = y + (isNet ? (h <= 40 ? 13 : 14.5) : 16.5);
    const imgS = Math.max(10, avS - (isNarrowCard ? 3 : 4));
    const cx = x + w / 2;
    const tip = isNet ? `${ag.title} · ${ag.exchange_count} exchanges · ${statWide} · Click to inspect members` : `${ag.title} · ${statWide} · Click to inspect members`;

    let out = `<g class="${cls}" data-g-cluster="${esc(ag.id)}"${dataAttrs || ''} tabindex="0" role="button" aria-label="${esc(`${ag.title}, ${statWide}. Click to inspect members.`)}">`;
    out += `<title>${esc(tip)}</title>`;
    out += `<rect class="g-cluster-stack" x="${(x + 2.5).toFixed(1)}" y="${(y + 2.5).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}"/>`;
    out += `<rect class="g-node-box g-cluster-box" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}"/>`;
    if (more > 0) {
      const px = rowX + stackW + gapP;
      const pillH = isNarrowCard ? 12.5 : 14;
      out += `<rect class="g-cluster-more-bg" x="${px.toFixed(1)}" y="${(avCy - pillH / 2).toFixed(1)}" width="${pillW}" height="${pillH}" rx="${(pillH / 2).toFixed(1)}" fill="var(--ar-fill)" stroke="var(--ar-border-strong)" stroke-width="1"/>`;
      out += `<text class="g-cluster-more-txt" x="${(px + pillW / 2).toFixed(1)}" y="${(avCy + (isNarrowCard ? 2.6 : 3)).toFixed(1)}" text-anchor="middle" fill="var(--ar-fg-2)" font-size="${isNarrowCard ? '7.5' : '8.5'}" font-weight="650">+${more}</text>`;
    }
    for (let k = preview.length - 1; k >= 0; k--) {
      const { m } = preview[k];
      const acx = rowX + avR + k * step;
      out += `<circle cx="${acx.toFixed(1)}" cy="${avCy.toFixed(1)}" r="${avR.toFixed(1)}" fill="var(--g-node-bg)"/>`;
      out += `<circle class="g-cluster-av-ring" cx="${acx.toFixed(1)}" cy="${avCy.toFixed(1)}" r="${avR.toFixed(1)}" fill="${esc(m?.tile || 'var(--ar-fill)')}" stroke="var(--g-node-bg)" stroke-width="1.5"/>`;
      out += `<image href="${esc(m?.src || '')}" x="${(acx - imgS / 2).toFixed(1)}" y="${(avCy - imgS / 2).toFixed(1)}" width="${imgS}" height="${imgS}" preserveAspectRatio="xMidYMid meet"/>`;
    }
    out += `<text class="${statCls}" x="${cx.toFixed(1)}" y="${(y + h - (isNet ? 7.5 : 8.5)).toFixed(1)}" text-anchor="middle">${esc(statText)}</text>`;
    if (isRunning) {
      out += `<circle class="g-cluster-dot-halo" cx="${(x + w - 3).toFixed(1)}" cy="${(y + 3).toFixed(1)}" r="4.5" fill="none" stroke="var(--ok)" stroke-width="1"/>`;
    }
    out += `<circle class="g-cluster-dot${isRunning ? ' is-live' : ''}" cx="${(x + w - 3).toFixed(1)}" cy="${(y + 3).toFixed(1)}" r="3.2" fill="${dotColor}" stroke="var(--g-node-bg)" stroke-width="1.5"/>`;
    if (bottomLabel) {
      const cleanLbl = String(bottomLabel).replace(/^G(\d+)\s*\(\d+\)$/, 'Group $1').replace(/^Champ\s*\(\d+\)$/, 'Champion').replace(/\s*\(\d+\)$/, '');
      out += `<text class="g-node-lbl" x="${(bottomLabelX != null ? bottomLabelX : cx).toFixed(1)}" y="${(y + h + 12).toFixed(1)}" text-anchor="middle">${esc(cleanLbl)}</text>`;
    }
    return `${out}</g>`;
  }

  function syncStackedLegendHint(legendEl, isStacked, byScale = false) {
    if (!legendEl) return;
    let hint = legendEl.querySelector('.g-legend-hint');
    if (isStacked) {
      if (!hint) {
        hint = document.createElement('span');
        hint.className = 'g-legend-hint';
        legendEl.appendChild(hint);
      }
      hint.textContent = byScale
        ? 'Grouped for scale · click any stack to inspect'
        : 'Stacked for compact width · widen to unpack';
    } else if (hint) {
      hint.remove();
    }
  }

  function computeNetNodeExtent(n, shortName) {
    const rawLbl = n.showLabel !== false ? (n.ag?.is_cluster ? n.ag.shortLabel : compactNodeLabel(n.ag, shortName)) : '';
    const lbl = rawLbl.replace(/^G(\d+)\s*\(\d+\)$/, 'Group $1').replace(/^Champ\s*\(\d+\)$/, 'Champion').replace(/\s*\(\d+\)$/, '');
    const lblHalfW = lbl ? Math.max(n.halfW, Math.min(44, (lbl.length * 6.4) / 2 + 2)) : n.halfW;
    const extra = n.ag?.is_cluster ? 3 : 0;
    return { halfW: Math.max(n.halfW + 3 + extra, lblHalfW), top: n.halfH + 3, bot: n.halfH + extra + (n.showLabel !== false ? 15 : 3) };
  }

  function netNodesOverlap(a, b, pad = 4) {
    const sepX = Math.abs(a.cx - b.cx);
    const sepY = Math.abs(a.cy - b.cy);
    const needY = a.cy <= b.cy ? a.ext.bot + b.ext.top + pad : b.ext.bot + a.ext.top + pad;
    return sepX < a.ext.halfW + b.ext.halfW + pad && sepY < needY;
  }

  function placeOrbitalRing(list, cx, rx, ry, r, ring, phase, showLabel, shortName) {
    const n = list.length;
    const nodes = new Array(n);
    const cosArr = new Float64Array(n);
    const sinArr = new Float64Array(n);
    const step = (2 * Math.PI) / Math.max(1, n);
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + phase + step * i;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      cosArr[i] = ca;
      sinArr[i] = sa;
      const node = { ag: list[i], cx: cx + rx * ca, cy: ry * sa, isHub: false, ring, r, halfW: r, halfH: r, showLabel };
      node.ext = computeNetNodeExtent(node, shortName);
      nodes[i] = node;
    }
    return { nodes, cosArr, sinArr };
  }

  function placeDualRingNodes(hub, rawSpokes, ringLayout, W, shortName) {
    const byLane = { prep: [], groups: [], champion: [], jury: [], tracks: [] };
    for (const ag of rawSpokes) (byLane[laneOfAgent(ag)] || byLane.tracks).push(ag);
    const core = [...byLane.prep, ...byLane.groups, ...byLane.champion, ...byLane.jury];
    const tracks = byLane.tracks;
    let innerAgents = core;
    let outerAgents = tracks;
    if (tracks.length > ringLayout.outerCap) {
      outerAgents = tracks.slice(0, ringLayout.outerCap);
      innerAgents = [...core, ...tracks.slice(ringLayout.outerCap)];
    } else if (core.length > ringLayout.innerCap) {
      innerAgents = core.slice(0, ringLayout.innerCap);
      outerAgents = [...core.slice(ringLayout.innerCap), ...tracks];
    }

    const cx = W / 2;
    const hubR = W >= 960 ? 22 : 20;
    const innerR = innerAgents.length > 8 ? 15 : 17;
    const outerR = outerAgents.length > 34 ? 14 : outerAgents.length > 22 ? 15 : 17;

    const buildRing = (showOuterLabels) => {
      const hubNode = { ag: hub, cx, cy: 0, isHub: true, ring: 'hub', r: hubR, halfW: hubR, halfH: hubR, showLabel: true };
      hubNode.ext = computeNetNodeExtent(hubNode, shortName);
      const m = innerAgents.length;
      const k = outerAgents.length;
      const minIn = hubR + innerR + 40;
      const needIn = m <= 1 ? minIn : Math.ceil((m * Math.SQRT2 * Math.max(52, innerR * 2 + 16)) / (2 * Math.PI));
      const maxInX = Math.max(minIn, Math.floor(W * 0.25));
      let rInnerX = m > 0 ? clamp(Math.max(minIn + 10, needIn), minIn, maxInX) : 0;
      let rInnerY = m > 0 ? clamp(Math.max(minIn + 6, needIn), minIn, maxInX + 20) : 0;

      const innerRing = placeOrbitalRing(innerAgents, cx, rInnerX, rInnerY, innerR, 'inner', 0, true, shortName);
      const innerNodes = innerRing.nodes;
      const innerCos = innerRing.cosArr;
      const innerSin = innerRing.sinArr;
      for (let it = 0; it < 14 && m > 0; it++) {
        let bad = false;
        for (let i = 0; i < m; i++) {
          const n = innerNodes[i];
          if (netNodesOverlap(hubNode, n, 6)) {
            bad = true;
            break;
          }
          for (let j = i + 1; j < m; j++) {
            if (netNodesOverlap(n, innerNodes[j], 5)) {
              bad = true;
              break;
            }
          }
          if (bad) break;
        }
        if (!bad) break;
        rInnerX = Math.min(maxInX, rInnerX + 8);
        rInnerY += 10;
        for (let i = 0; i < m; i++) {
          innerNodes[i].cx = cx + rInnerX * innerCos[i];
          innerNodes[i].cy = rInnerY * innerSin[i];
        }
      }

      const maxOutX = Math.max(140, Math.floor(W / 2 - (showOuterLabels ? outerR + 30 : outerR + 10)));
      const gapR = m > 0 ? innerR + outerR + 36 : hubR + outerR + 40;
      const minOutX = m > 0 ? Math.min(maxOutX, rInnerX + gapR) : gapR + 32;
      const minOutY = m > 0 ? rInnerY + gapR : gapR + 32;
      const reqW = showOuterLabels ? 50 : outerR * 2 + 5;
      const reqH = showOuterLabels ? outerR * 2 + 17 : outerR * 2 + 5;
      let rOuterX = clamp(Math.max(minOutX, Math.ceil((k * Math.SQRT2 * reqW) / (2 * Math.PI))), Math.min(minOutX, maxOutX), maxOutX);
      let rOuterY = Math.max(minOutY, Math.min(rOuterX, Math.ceil((k * Math.SQRT2 * reqH) / (2 * Math.PI))));

      const phase = Math.PI / Math.max(1, k);
      const outerRing = placeOrbitalRing(outerAgents, cx, rOuterX, rOuterY, outerR, 'outer', phase, showOuterLabels, shortName);
      const outerNodes = outerRing.nodes;
      const outerCos = outerRing.cosArr;
      const outerSin = outerRing.sinArr;
      let clean = k === 0;
      for (let it = 0; it < 24 && k > 0; it++) {
        let bad = false;
        for (let i = 0; i < k; i++) {
          const n = outerNodes[i];
          if (netNodesOverlap(hubNode, n, 6)) {
            bad = true;
            break;
          }
          for (let q = 0; q < m; q++) {
            if (netNodesOverlap(innerNodes[q], n, 6)) {
              bad = true;
              break;
            }
          }
          if (bad) break;
          for (let j = i + 1; j < k; j++) {
            if (netNodesOverlap(n, outerNodes[j], 4)) {
              bad = true;
              break;
            }
          }
          if (bad) break;
        }
        if (!bad) {
          clean = true;
          break;
        }
        if (rOuterX < maxOutX) rOuterX = Math.min(maxOutX, rOuterX + 12);
        rOuterY += 12;
        for (let i = 0; i < k; i++) {
          outerNodes[i].cx = cx + rOuterX * outerCos[i];
          outerNodes[i].cy = rOuterY * outerSin[i];
        }
      }
      return { clean, hubNode, innerNodes, outerNodes, rInnerX, rInnerY, rOuterX, rOuterY, showOuterLabels };
    };

    const wantLbl = outerAgents.length <= 22 && W >= 660;
    let sol = buildRing(wantLbl);
    if (wantLbl && !sol.clean) sol = buildRing(false);
    const placed = [sol.hubNode, ...sol.innerNodes, ...sol.outerNodes];
    let minTop = Infinity;
    let maxBot = -Infinity;
    for (let i = 0; i < placed.length; i++) {
      const n = placed[i];
      const t = n.cy - n.ext.top;
      const b = n.cy + n.ext.bot;
      if (t < minTop) minTop = t;
      if (b > maxBot) maxBot = b;
    }
    const shiftY = 10 - minTop;
    for (let i = 0; i < placed.length; i++) placed[i].cy += shiftY;
    return { ...sol, placed, spokeNodes: [...sol.innerNodes, ...sol.outerNodes], H: Math.ceil(maxBot + shiftY + 8) };
  }

  const MAX_STEPS_SMIL_PULSES = 6;

  function renderStepsBusEdges(activeLanes, displayBuckets, gridMeta, pos, isItemVisible, isItemFocused, reducedMotion, isSoloTurn = false, isCancelledRun = false, pulseBudget = null) {
    const budget = pulseBudget || { count: 0, max: MAX_STEPS_SMIL_PULSES };
    const isRunningItem = (item) => !isCancelledRun && item?.status === 'running';
    let edgesBaseSvg = '';
    let edgesHotSvg = '';
    let pulsesSvg = '';
    let seq = 0;
    const emitCurve = (x0, y0, x1, y1, lit, cur, arrow, pulse) => {
      const dx = Math.max(8, (x1 - x0) * 0.52);
      const d = `M ${x0.toFixed(1)} ${y0.toFixed(1)} C ${(x0 + dx).toFixed(1)} ${y0.toFixed(1)}, ${(x1 - dx).toFixed(1)} ${y1.toFixed(1)}, ${x1.toFixed(1)} ${y1.toFixed(1)}`;
      const eid = `ar-bus-${seq++}`;
      if (cur) {
        edgesHotSvg += `<path id="${eid}" class="g-edge g-grid-bus is-cur" d="${d}"${arrow ? ' marker-end="url(#ar-arrow-cur)"' : ''}/>`;
        if (pulse && !reducedMotion && budget.count < budget.max) {
          budget.count += 1;
          pulsesSvg += `<circle r="2.4" fill="var(--g-edge-cur)"><animateMotion dur="1.7s" repeatCount="indefinite"><mpath href="#${eid}"/></animateMotion></circle>`;
        }
      } else {
        edgesBaseSvg += `<path id="${eid}" class="g-edge g-grid-bus ${lit ? 'is-lit' : 'is-dim'}" d="${d}"/>`;
      }
    };

    const rows = gridMeta.rows;
    const allGridItems = rows.flatMap((r) => r.items);
    const anyLit = rows.some((r) => r.items.some(isItemVisible));

    for (let i = 0; i < activeLanes.length - 1; i++) {
      const fId = activeLanes[i].id;
      const tId = activeLanes[i + 1].id;
      const fList = displayBuckets[fId];
      const tList = displayBuckets[tId];

      if (tId === 'tracks') {
        const fNodes = fList
          .map((ag) => pos.get(ag.id))
          .filter((n) => n && (!isSoloAgent(n.ag) || allGridItems.some((t) => canConnectCrossRun(n.ag, t, isSoloTurn))));
        if (!fNodes.length || !rows.length) continue;
        const railX = (Math.max(...fNodes.map((n) => n.rx)) + gridMeta.leftX) / 2;
        let minY = gridMeta.firstCy, maxY = gridMeta.lastCy, fLit = false, fCur = false, pb = 2;
        for (const a of fNodes) {
          const ey = clamp(a.cy, gridMeta.firstCy, gridMeta.lastCy);
          minY = Math.min(minY, ey); maxY = Math.max(maxY, ey);
          const matchingTargets = allGridItems.filter((t) => canConnectCrossRun(a.ag, t, isSoloTurn));
          const lit = isItemVisible(a.ag) && anyLit;
          const cur =
            lit &&
            matchingTargets.length > 0 &&
            (isItemFocused(a.ag) ||
              matchingTargets.some((t) => isItemVisible(t) && (isItemFocused(t) || isRunningItem(t))));
          if (lit) fLit = true; if (cur) fCur = true;
          emitCurve(a.rx, a.cy, railX, ey, lit, cur, false, cur && pb-- > 0);
          if (cur) edgesHotSvg += `<circle cx="${a.rx.toFixed(1)}" cy="${a.cy.toFixed(1)}" r="2.2" fill="var(--g-edge-cur)"/>`;
        }
        if (maxY - minY > 1) {
          const sp = `<path class="g-edge g-grid-bus ${fCur ? 'is-cur' : fLit ? 'is-lit' : 'is-dim'}" d="M ${railX.toFixed(1)} ${minY.toFixed(1)} L ${railX.toFixed(1)} ${maxY.toFixed(1)}"/>`;
          if (fCur) edgesHotSvg += sp; else edgesBaseSvg += sp;
        }
        for (const row of rows) {
          const rLit = fLit && row.items.some(isItemVisible);
          const rHot =
            rLit &&
            fCur &&
            fNodes.some(
              (a) =>
                isItemVisible(a.ag) &&
                row.items.some(
                  (t) =>
                    isItemVisible(t) &&
                    canConnectCrossRun(a.ag, t, isSoloTurn) &&
                    (isItemFocused(a.ag) || isItemFocused(t) || isRunningItem(t))
                )
            );
          const d = `M ${railX.toFixed(1)} ${row.cy.toFixed(1)} L ${(row.leftX - 1.5).toFixed(1)} ${row.cy.toFixed(1)}`;
          if (rHot) edgesHotSvg += `<path class="g-edge g-grid-bus is-cur" d="${d}" marker-end="url(#ar-arrow-cur)"/>`;
          else edgesBaseSvg += `<path class="g-edge g-grid-bus ${rLit ? 'is-lit' : 'is-dim'}" d="${d}"/>`;
        }
      } else if (fId === 'tracks') {
        const tNodes = tList.map((ag) => pos.get(ag.id)).filter(Boolean);
        if (!tNodes.length || !rows.length) continue;
        const railX = (gridMeta.rightX + Math.min(...tNodes.map((n) => n.lx))) / 2;
        let minY = gridMeta.firstCy, maxY = gridMeta.lastCy, tLit = false, tCur = false, pb = 2;
        for (const row of rows) {
          const rLit = row.items.some(isItemVisible);
          const rHot =
            rLit &&
            tNodes.some(
              (b) =>
                isItemVisible(b.ag) &&
                row.items.some(
                  (src) =>
                    isItemVisible(src) &&
                    canConnectCrossRun(src, b.ag, isSoloTurn) &&
                    (isItemFocused(src) || isRunningItem(src) || isItemFocused(b.ag) || isRunningItem(b.ag))
                )
            );
          const d = `M ${row.rightX.toFixed(1)} ${row.cy.toFixed(1)} L ${railX.toFixed(1)} ${row.cy.toFixed(1)}`;
          if (rHot) edgesHotSvg += `<path class="g-edge g-grid-bus is-cur" d="${d}"/>`;
          else edgesBaseSvg += `<path class="g-edge g-grid-bus ${rLit ? 'is-lit' : 'is-dim'}" d="${d}"/>`;
        }
        tNodes.forEach((b) => {
          const ey = clamp(b.cy, gridMeta.firstCy, gridMeta.lastCy);
          minY = Math.min(minY, ey); maxY = Math.max(maxY, ey);
          const matchingSources = allGridItems.filter((src) => canConnectCrossRun(src, b.ag, isSoloTurn));
          const lit = anyLit && isItemVisible(b.ag);
          const cur =
            lit &&
            matchingSources.length > 0 &&
            (isItemFocused(b.ag) ||
              isRunningItem(b.ag) ||
              matchingSources.some((src) => isItemVisible(src) && (isItemFocused(src) || isRunningItem(src))));
          if (lit) tLit = true; if (cur) tCur = true;
          emitCurve(railX, ey, b.lx - 1.5, b.cy, lit, cur, true, cur && pb-- > 0);
        });
        if (maxY - minY > 1) {
          const sp = `<path class="g-edge g-grid-bus ${tCur ? 'is-cur' : tLit ? 'is-lit' : 'is-dim'}" d="M ${railX.toFixed(1)} ${minY.toFixed(1)} L ${railX.toFixed(1)} ${maxY.toFixed(1)}"/>`;
          if (tCur) edgesHotSvg += sp; else edgesBaseSvg += sp;
        }
      }
    }
    return { edgesBaseSvg, edgesHotSvg, pulsesSvg };
  }

  function compactNodeLabel(ag, shortName) {
    if (laneOfAgent(ag) === 'groups') {
      const r = String(ag?.role || '');
      const pg = r.match(/P(\d+)\s*·\s*G(\d+)/i);
      if (pg) return Number(pg[1]) > 1 ? `P${pg[1]} · G${pg[2]}` : `Group ${pg[2]}`;
      const gm = r.match(/\bG(\d+)\b/i) || r.match(/(\d+)/);
      if (gm) return `Group ${gm[1]}`;
      return 'Group';
    }
    const lbl = shortName(ag.role);
    const scoreMatch = String(ag.detail_fr || ag.summary_fr || '').match(/\b(\d{2,3})\/100\b/);
    if (scoreMatch && laneOfAgent(ag) === 'jury') {
      const jl = String(ag.role || '').toLowerCase();
      const jTag = jl.includes('diable') || jl.includes('avocat') || jl.includes('devil') || jl.includes('advocate')
        ? 'Advocate'
        : jl.includes('design') || jl.includes('qualit') || jl.includes('skill')
          ? 'Design'
          : jl.includes('mondial') || jl.includes('world') || jl.includes('benchmark')
            ? 'World'
            : 'Tech';
      return `${jTag} ${scoreMatch[1]}`;
    }
    return lbl.length > 10 ? lbl.slice(0, 9) + '…' : lbl;
  }

  function isReducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  }

  function currentRunRoundsCount(snap) {
    if (!snap || typeof snap !== 'object') return 0;
    if (snap.jury_pending_new_run) return 0;
    const raw = snap.current_run_rounds;
    if (
      raw !== null &&
      raw !== undefined &&
      raw !== '' &&
      typeof raw !== 'boolean' &&
      Number.isFinite(Number(raw))
    ) {
      return Math.max(0, Math.floor(Number(raw)));
    }
    if (snap.current_run_jury_done === false && (!Array.isArray(snap.verdicts) || snap.verdicts.length === 0)) {
      return 0;
    }
    const log = Array.isArray(snap.experiment_log) ? snap.experiment_log : [];
    if (snap.is_continuous_chat && snap.latest_run_id && log.some((r) => r && r.source_run_id)) {
      return log.filter((r) => r && r.source_run_id === snap.latest_run_id).length;
    }
    return log.length;
  }

  function createGraphController(opts) {
    const {
      getMascot,
      shortName,
      isSleeping,
      explainMessage,
      onOpenAgentChat,
      onHideInactiveChange,
      onGraphViewChange,
      onGraphScopeChange,
    } = opts;

    const gState = {
      snap: null,
      replayIdx: null, // null = Live (all steps reached)
      playing: false,
      timer: 0,
      selectedId: null,
      selectedClusterId: null,
      hideInactive: false,
      viewMode: 'steps', // 'steps' | 'network'
      scopeMode: 'current', // 'current' | 'history'
      lastKey: '',
      lastLayoutSig: '',
      lastMarkup: '',
      lastTopoSig: '',
      lastClusters: null,
      cachedStageW: 0,
      morphTimer: 0,
      lastMsgKey: '',
      msgUpdateTimer: 0,
      msgCardMode: '',
      msgCardTarget: '',
      rafId: 0,
      ro: null,
    };

    function pulseMessageCardUpdate(card) {
      if (!card || isReducedMotion()) return;
      if (gState.msgUpdateTimer) {
        clearTimeout(gState.msgUpdateTimer);
        gState.msgUpdateTimer = 0;
      }
      card.classList.remove('is-updating');
      void card.offsetWidth;
      card.classList.add('is-updating');
      gState.msgUpdateTimer = setTimeout(() => {
        gState.msgUpdateTimer = 0;
        card.classList.remove('is-updating');
      }, 240);
    }

    function setGraphEmptyVisible(emptyNote, show) {
      if (!emptyNote) return;
      const isShown = Boolean(show);
      if (!isShown && typeof document !== 'undefined' && document.activeElement && emptyNote.contains(document.activeElement)) {
        try { document.activeElement.blur(); } catch {}
      }
      emptyNote.classList.toggle('hidden', !isShown);
      emptyNote.setAttribute('aria-hidden', String(!isShown));
      emptyNote.inert = !isShown;
    }

    function stopPlay() {
      gState.playing = false;
      if (gState.timer) {
        clearInterval(gState.timer);
        gState.timer = 0;
      }
    }

    function scheduleRender(force = false) {
      if (force) gState.lastKey = '';
      if (gState.rafId) return;
      gState.rafId = requestAnimationFrame(() => {
        gState.rafId = 0;
        render(false);
      });
    }

    function ensureResizeObserver(svg) {
      if (gState.ro || typeof ResizeObserver === 'undefined') return;
      const stage = svg?.parentElement;
      if (!stage) return;
      gState.ro = new ResizeObserver((entries) => {
        const entry = entries && entries[0];
        const rawW = entry?.contentRect?.width;
        if (Number.isFinite(rawW) && rawW > 40) {
          const nextW = Math.max(220, Math.floor(rawW));
          if (nextW === gState.cachedStageW) return;
          gState.cachedStageW = nextW;
        }
        if (!gState.snap) return;
        const panel = document.getElementById('panel-graph');
        if (!panel || !panel.classList.contains('is-active')) return;
        scheduleRender(false);
      });
      gState.ro.observe(stage);
    }

    function scopedSteps(snap) {
      return scopeGraphAgents(snap, gState.scopeMode);
    }

    function orderedSteps(snap) {
      return scopedSteps(snap).agents;
    }

    function computeRecipientsLabel(ag, buckets, snap, scopeInfo = null) {
      if (isSoloAgent(ag) || (scopeInfo?.isSoloTurn && scopeInfo?.scopeMode === 'current')) {
        return 'Direct action · No sub-agents';
      }
      let scopedBuckets = buckets;
      if (scopeInfo?.scopeMode === 'history' && ag?.source_run_id) {
        const rid = String(ag.source_run_id);
        const byRun = {
          prep: (buckets.prep || []).filter((a) => String(a?.source_run_id || '') === rid),
          tracks: (buckets.tracks || []).filter((a) => String(a?.source_run_id || '') === rid),
          groups: (buckets.groups || []).filter((a) => String(a?.source_run_id || '') === rid),
          champion: (buckets.champion || []).filter((a) => String(a?.source_run_id || '') === rid),
          jury: (buckets.jury || []).filter((a) => String(a?.source_run_id || '') === rid),
        };
        if (byRun.tracks.length + byRun.groups.length + byRun.champion.length + byRun.jury.length > 0) {
          scopedBuckets = byRun;
        }
      }
      const lane = laneOfAgent(ag);
      if (lane === 'prep') {
        const n = scopedBuckets.tracks.length;
        if (n === 1) return `${shortName(scopedBuckets.tracks[0].role)} (1 track)`;
        if (n > 1) return `Tracks (${n} parallel)`;
        if (scopedBuckets.groups.length > 0) return `Groups (${scopedBuckets.groups.length})`;
        if (scopedBuckets.champion.length > 0) return 'Champion';
        if (scopedBuckets.jury.length > 0) return `Jury (${scopedBuckets.jury.length} judge${scopedBuckets.jury.length > 1 ? 's' : ''})`;
        return 'FoxSwarm Squad';
      }
      if (lane === 'tracks') {
        if (scopedBuckets.groups.length > 0) {
          return `Groups (${scopedBuckets.groups.length} synth${scopedBuckets.groups.length > 1 ? 's' : ''})`;
        }
        const champs = scopedBuckets.champion.map((c) => shortName(c.role)).slice(0, 2);
        if (champs.length) return champs.join(', ');
        if (scopedBuckets.jury.length > 0) {
          return `Jury (${scopedBuckets.jury.length} judge${scopedBuckets.jury.length > 1 ? 's' : ''})`;
        }
        return snap?.is_live_chat || ag?.source_run_id === '__live_followup__' ? 'Orchestrator' : 'Synthesizer';
      }
      if (lane === 'groups') {
        const champs = scopedBuckets.champion.map((c) => shortName(c.role)).slice(0, 2);
        return champs.length ? champs.join(', ') : 'Lead Synthesizer';
      }
      if (lane === 'champion') {
        const n = scopedBuckets.jury.length;
        return n > 0 ? `Jury (${n} judge${n > 1 ? 's' : ''})` : 'Final validation';
      }
      const rounds = currentRunRoundsCount(snap);
      if (rounds >= 2 && scopedBuckets.champion.length > 0) {
        return `Champion (revision loop · ${rounds} rounds)`;
      }
      if (rounds >= 2 && scopedBuckets.tracks.length > 0) {
        return `${scopedBuckets.tracks.length === 1 ? 'Specialist' : 'Tracks'} (revision loop · ${rounds} rounds)`;
      }
      return 'Final verdict';
    }

    function syncScopeControl(hasMultipleRuns, effectiveScope = gState.scopeMode) {
      const wrap = document.getElementById('gScopeControl');
      const btnCur = document.getElementById('gScopeCurrent');
      const btnHist = document.getElementById('gScopeHistory');
      if (wrap) wrap.classList.toggle('hidden', !hasMultipleRuns);
      if (btnCur) btnCur.setAttribute('aria-pressed', String(effectiveScope !== 'history'));
      if (btnHist) btnHist.setAttribute('aria-pressed', String(effectiveScope === 'history'));
    }

    function syncHideInactiveButton(isLive = gState.replayIdx === null) {
      const btnHide = document.getElementById('gHideInactive');
      if (!btnHide) return;
      const on = Boolean(gState.hideInactive);
      btnHide.setAttribute('aria-pressed', String(on));
      btnHide.classList.toggle('is-active', on);
      btnHide.title =
        on && !isLive
          ? 'Hide inactive is paused during replay and resumes in Live'
          : 'Show only active agents in live view';
    }

    function bindControls() {
      const btnStart = document.getElementById('gStart');
      const btnPrev = document.getElementById('gPrev');
      const btnPlay = document.getElementById('gPlay');
      const btnNext = document.getElementById('gNext');
      const slider = document.getElementById('gSlider');
      const btnLive = document.getElementById('gLive');
      const btnHide = document.getElementById('gHideInactive');
      const btnShowAll = document.getElementById('gShowAll');
      const btnScopeCurrent = document.getElementById('gScopeCurrent');
      const btnScopeHistory = document.getElementById('gScopeHistory');
      const btnSteps = document.getElementById('gViewSteps');
      const btnNetwork = document.getElementById('gViewNetwork');
      const svgEl = document.getElementById('arenaGraphSvg');

      // Single delegated listener on #arenaGraphSvg (0 listener leaks during 60fps resize)
      if (svgEl && !svgEl.dataset.delegated) {
        svgEl.dataset.delegated = '1';
        const activateTarget = (target, viaKeyboard = false) => {
          const clusterEl = target?.closest?.('[data-g-cluster]');
          if (clusterEl) {
            const cid = clusterEl.getAttribute('data-g-cluster');
            if (!cid) return false;
            gState.selectedClusterId = gState.selectedClusterId === cid ? null : cid;
            gState.selectedId = null;
            render(true);
            if (viaKeyboard) {
              svgEl.querySelector(`[data-g-cluster="${CSS.escape(cid)}"]`)?.focus?.();
            }
            return true;
          }
          const nodeEl = target?.closest?.('[data-g-agent]');
          if (!nodeEl) return false;
          const aid = nodeEl.getAttribute('data-g-agent');
          if (!aid) return false;
          gState.selectedClusterId = null;
          gState.selectedId = aid;
          render(true);
          if (viaKeyboard) {
            svgEl.querySelector(`[data-g-agent="${CSS.escape(aid)}"]`)?.focus?.();
          }
          return true;
        };
        svgEl.addEventListener('click', (e) => {
          if (e.detail > 0) {
            e.target?.closest?.('.g-node')?.blur?.();
          }
          activateTarget(e.target, false);
        });
        svgEl.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          if (activateTarget(e.target, true)) {
            e.preventDefault();
          }
        });
      }

      if (!btnPlay || btnPlay.dataset.wired) return;
      btnPlay.dataset.wired = '1';

      const reachedSteps = (snap) => {
        const list = orderedSteps(snap);
        const started = list.filter((a) => a.status !== 'pending');
        return started.length > 0 ? started : list;
      };
      const stepTotal = () => reachedSteps(gState.snap).length;

      btnStart.addEventListener('click', () => {
        stopPlay();
        gState.selectedId = null;
        gState.selectedClusterId = null;
        gState.replayIdx = stepTotal() > 0 ? 1 : 0;
        render(true);
      });

      btnPrev.addEventListener('click', () => {
        stopPlay();
        gState.selectedId = null;
        gState.selectedClusterId = null;
        const total = stepTotal();
        const cur = gState.replayIdx === null ? total : gState.replayIdx;
        gState.replayIdx = Math.max(1, cur - 1);
        render(true);
      });

      btnNext.addEventListener('click', () => {
        stopPlay();
        gState.selectedId = null;
        gState.selectedClusterId = null;
        const total = stepTotal();
        const cur = gState.replayIdx === null ? total : gState.replayIdx;
        if (cur >= total) gState.replayIdx = null;
        else gState.replayIdx = cur + 1;
        render(true);
      });

      btnPlay.addEventListener('click', () => {
        const total = stepTotal();
        if (total === 0) return;
        if (gState.playing) {
          stopPlay();
          render(true);
          return;
        }
        gState.selectedId = null;
        gState.selectedClusterId = null;
        gState.playing = true;
        if (gState.replayIdx === null || gState.replayIdx >= total) {
          gState.replayIdx = 1;
        }
        render(true);
        const intervalMs = computePlayIntervalMs(total);
        gState.timer = setInterval(() => {
          const maxN = stepTotal();
          if (gState.replayIdx === null || gState.replayIdx >= maxN) {
            stopPlay();
            gState.replayIdx = null;
            render(true);
            return;
          }
          gState.replayIdx += 1;
          render(true);
        }, intervalMs);
      });

      slider.addEventListener('input', (e) => {
        stopPlay();
        gState.selectedId = null;
        gState.selectedClusterId = null;
        const v = Number(e.target.value);
        const total = stepTotal();
        gState.replayIdx = v >= total ? null : Math.max(1, v);
        render(true);
      });

      btnLive.addEventListener('click', () => {
        stopPlay();
        gState.selectedId = null;
        gState.selectedClusterId = null;
        gState.replayIdx = null;
        render(true);
      });

      const switchView = (mode) => {
        const next = mode === 'network' ? 'network' : 'steps';
        if (gState.viewMode === next) return;
        gState.viewMode = next;
        gState.selectedClusterId = null;
        if (typeof onGraphViewChange === 'function') {
          onGraphViewChange(next);
        }
        const svgEl = document.getElementById('arenaGraphSvg');
        if (svgEl) {
          svgEl.classList.remove('is-swapping');
          void svgEl.offsetWidth;
          svgEl.classList.add('is-swapping');
        }
        render(true);
      };

      btnSteps?.addEventListener('click', () => switchView('steps'));
      btnNetwork?.addEventListener('click', () => switchView('network'));

      const switchScope = (scope) => {
        const next = scope === 'history' ? 'history' : 'current';
        if (gState.scopeMode === next) return;
        stopPlay();
        gState.scopeMode = next;
        gState.replayIdx = null;
        gState.selectedId = null;
        gState.selectedClusterId = null;
        gState.lastKey = '';
        gState.lastMsgKey = '';
        if (typeof onGraphScopeChange === 'function') {
          onGraphScopeChange(next);
        }
        const svgTarget = document.getElementById('arenaGraphSvg');
        if (svgTarget) {
          svgTarget.classList.remove('is-swapping');
          void svgTarget.offsetWidth;
          svgTarget.classList.add('is-swapping');
        }
        render(true);
      };

      btnScopeCurrent?.addEventListener('click', () => switchScope('current'));
      btnScopeHistory?.addEventListener('click', () => switchScope('history'));

      const applyHideToggle = (nextVal) => {
        const next = Boolean(nextVal);
        if (gState.hideInactive === next) {
          syncHideInactiveButton();
          return;
        }
        gState.hideInactive = next;
        gState.selectedClusterId = null;
        syncHideInactiveButton();
        if (typeof onHideInactiveChange === 'function') {
          onHideInactiveChange(next);
        }
        render(true);
      };

      btnHide?.addEventListener('click', () => applyHideToggle(!gState.hideInactive));
      btnShowAll?.addEventListener('click', () => {
        const moveFocus = document.activeElement === btnShowAll;
        applyHideToggle(false);
        if (moveFocus) btnHide?.focus({ preventScroll: true });
      });
    }

    function updateControls(steps, upto, applyHideInactive = false, activeCount = 0) {
      const total = steps.length;
      const isLive = gState.replayIdx === null;
      const shown = Math.min(upto, total);
      const slider = document.getElementById('gSlider');
      const btnLive = document.getElementById('gLive');
      const btnPlay = document.getElementById('gPlay');
      const btnStart = document.getElementById('gStart');
      const btnPrev = document.getElementById('gPrev');
      const btnNext = document.getElementById('gNext');
      const meta = document.getElementById('gStepMeta');
      const btnSteps = document.getElementById('gViewSteps');
      const btnNetwork = document.getElementById('gViewNetwork');

      if (!slider) return;
      const maxVal = Math.max(1, total);
      const curVal = Math.max(1, shown);
      slider.max = String(maxVal);
      slider.value = String(curVal);
      slider.disabled = total <= 1;
      const pct = maxVal <= 1 ? 100 : Math.round(((curVal - 1) / (maxVal - 1)) * 100);
      slider.style.setProperty('--pct', `${pct}%`);

      btnLive.classList.toggle('on', isLive);
      btnLive.classList.toggle('is-active-live', Boolean(isLive && gState.snap?.status === 'running'));
      btnLive.setAttribute('aria-pressed', String(isLive));
      if (btnStart) btnStart.disabled = total <= 1 || (!isLive && curVal <= 1);
      if (btnPrev) btnPrev.disabled = total <= 1 || (!isLive && curVal <= 1);
      if (btnPlay) {
        btnPlay.disabled = total <= 1;
        btnPlay.setAttribute('aria-pressed', String(Boolean(gState.playing)));
      }
      if (btnNext) btnNext.disabled = total <= 1 || isLive;
      if (btnSteps) btnSteps.setAttribute('aria-pressed', String(gState.viewMode === 'steps'));
      if (btnNetwork) btnNetwork.setAttribute('aria-pressed', String(gState.viewMode === 'network'));
      syncHideInactiveButton(isLive);

      const playKey = gState.playing ? '1' : '0';
      if (btnPlay.dataset.playState !== playKey) {
        btnPlay.dataset.playState = playKey;
        btnPlay.innerHTML = gState.playing
          ? '<svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect class="fill" x="4" y="3.5" width="2.8" height="9" rx="0.8"/><rect class="fill" x="9.2" y="3.5" width="2.8" height="9" rx="0.8"/></svg>'
          : '<svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path class="fill" d="M5 3.6v8.8a.45.45 0 0 0 .7.37l6.6-4.4a.45.45 0 0 0 0-.74L5.7 3.23a.45.45 0 0 0-.7.37z"/></svg>';
      }

      if (meta) {
        if (total === 0) {
          meta.textContent = 'No steps';
        } else if (applyHideInactive) {
          meta.innerHTML = `<b>${activeCount}</b> of ${total} active`;
        } else {
          const curAg = steps[Math.max(0, curVal - 1)];
          const clk = formatClockHHMM(curAg?.finished_at || curAg?.updated_at || curAg?.started_at);
          const dur = curAg?.duration_s ? `${Math.round(curAg.duration_s)}s` : '';
          const parts = [clk, dur].filter(Boolean).join(' · ');
          meta.innerHTML = `<b>${curVal}</b> of ${total} · #${curVal}${parts ? ' · ' + esc(parts) : ''}`;
        }
        meta.title = meta.textContent || '';
      }
    }

    function renderMessageCard(focusAg, stepNumber, total, buckets, snap, scopeInfo = null) {
      const card = document.getElementById('graphMessageCard');
      if (!card) return;
      if (!focusAg) {
        if (gState.msgUpdateTimer) {
          clearTimeout(gState.msgUpdateTimer);
          gState.msgUpdateTimer = 0;
        }
        if (typeof document !== 'undefined' && document.activeElement && card.contains(document.activeElement)) {
          try { document.activeElement.blur(); } catch {}
        }
        card.classList.remove('is-needs-you', 'is-updating');
        card.classList.add('hidden');
        card.setAttribute('aria-hidden', 'true');
        card.inert = true;
        card.innerHTML = '';
        gState.lastMsgKey = '';
        gState.msgCardMode = '';
        gState.msgCardTarget = '';
        return;
      }

      const scopeMode = scopeInfo?.scopeMode || gState.scopeMode;
      const isSoloMsg = isSoloAgent(focusAg) || Boolean(scopeInfo?.isSoloTurn && scopeMode === 'current');
      const runNum =
        scopeMode === 'history' && focusAg.source_run_id && scopeInfo?.runOrderMap
          ? scopeInfo.runOrderMap[focusAg.source_run_id] || null
          : null;
      const runsCount = Number(scopeInfo?.runsCount || 0);
      const isRecovered = Boolean(focusAg.recovered_from_stall && focusAg.status === 'done');
      const isStalled = Boolean(focusAg.stalled && focusAg.status === 'error');
      const isNeeds = Boolean(snap?.status !== 'cancelled' && focusAg.needs_user);
      const msgKey = `${snap.run_id}|${snap.etag}|${currentRunRoundsCount(snap)}|${focusAg.id}|${focusAg.mascot_key || ''}|${focusAg.status || ''}|${isNeeds ? 1 : 0}|${isNeeds ? focusAg.needs_user_reason || '' : ''}|${focusAg.recovered_from_stall ? 1 : 0}|${focusAg.stalled ? 1 : 0}|${stepNumber}|${gState.viewMode}|${scopeMode}|${isSoloMsg ? 1 : 0}|${runNum || 0}/${runsCount}`;
      if (msgKey === gState.lastMsgKey) return;
      gState.lastMsgKey = msgKey;

      const sleeping = typeof isSleeping === 'function' ? isSleeping(focusAg, snap) : false;
      const m = getMascot(focusAg, sleeping);
      const recipients = computeRecipientsLabel(focusAg, buckets, snap, scopeInfo);
      const clock = formatClockHHMM(focusAg.finished_at || focusAg.updated_at || focusAg.started_at);
      const dur = focusAg.duration_s ? `${Math.round(focusAg.duration_s)}s` : '';
      const timeBits = [clock, dur, `#${stepNumber}/${total}`].filter(Boolean);
      const timeLabel = timeBits.join(' · ');
      const bodyText =
        typeof explainMessage === 'function'
          ? explainMessage(focusAg, snap)
          : focusAg.live_action_fr || focusAg.detail_fr || focusAg.summary_fr || 'Step completed.';

      const laneInfo = LANES.find((l) => l.id === laneOfAgent(focusAg));
      const isFocusedTrack =
        !isSoloMsg &&
        String(snap?.execution_mode || '').toLowerCase() === 'focused' &&
        laneInfo?.id === 'tracks';
      const stageBase = isSoloMsg
        ? 'Stage: Prep · Direct turn'
        : isFocusedTrack
          ? 'Stage: Tracks · Focused'
          : `Stage: ${laneInfo ? laneInfo.label : 'FoxSwarm'}`;
      let stageFooter = stageBase;
      if (!isSoloMsg && scopeMode === 'history') {
        if (focusAg.source_run_id === '__live_followup__') {
          stageFooter = `${stageBase} · Follow-up`;
        } else if (runNum && runsCount >= 1) {
          stageFooter = `${stageBase} · Run ${runNum}/${runsCount}`;
        }
      }
      if (isRecovered) {
        stageFooter = `${stageFooter} · Recovered`;
      } else if (isStalled) {
        stageFooter = `${stageFooter} · Stalled`;
      }
      const hasNative = Boolean(focusAg.conversation_id);
      const btnText = hasNative ? 'Open chat' : 'View details';

      const avMedia =
        !isReducedMotion() && m?.videoSrc
          ? `<video src="${esc(m.videoSrc)}" poster="${esc(m.src)}" autoplay loop muted playsinline disablepictureinpicture aria-label="${esc(m.shortRole)}"></video>`
          : `<img src="${esc(m?.src || '')}" alt="${esc(m?.shortRole || '')}">`;

      const wasHidden = card.classList.contains('hidden');
      const nextTarget = String(focusAg.id || '');
      const targetChanged = gState.msgCardMode !== 'agent' || gState.msgCardTarget !== nextTarget;
      gState.msgCardMode = 'agent';
      gState.msgCardTarget = nextTarget;

      card.classList.remove('hidden');
      card.setAttribute('aria-hidden', 'false');
      card.inert = false;
      card.classList.toggle('is-needs-you', isNeeds);
      if (!wasHidden && targetChanged) {
        pulseMessageCardUpdate(card);
      }
      const needsBadgeHtml = isNeeds
        ? '<span class="row-needs-badge">Needs you</span>'
        : '';
      card.innerHTML = `
        <div class="msg-head">
          <div class="msg-author-row">
            <span class="msg-av" style="background:${esc(m?.tile || 'var(--ar-fill)')}">
              ${avMedia}
            </span>
            <span class="msg-author">${esc(focusAg.role)}</span>
            ${needsBadgeHtml}
          </div>
          <span class="msg-time tnum">${esc(timeLabel)}</span>
        </div>
        <div class="msg-to">
          <span aria-hidden="true">→</span>
          <span>${esc(recipients)}</span>
        </div>
        <p class="msg-body${focusAg.status === 'running' && !isNeeds && snap?.status !== 'cancelled' ? ' is-shimmer' : ''}">${esc(bodyText)}</p>
        <div class="msg-foot">
          <span class="card-sub tnum">${esc(stageFooter)}</span>
          <button type="button" class="msg-open-btn" data-graph-open-chat="${esc(focusAg.id)}">${esc(btnText)}</button>
        </div>
        <div id="graphMsgPeek" class="hidden"></div>
      `;

      const openBtn = card.querySelector('[data-graph-open-chat]');
      if (openBtn && typeof onOpenAgentChat === 'function') {
        openBtn.addEventListener('click', () => {
          onOpenAgentChat(focusAg, document.getElementById('graphMsgPeek'));
        });
      }
    }

    function renderClusterCard(cluster, buckets, snap) {
      const card = document.getElementById('graphMessageCard');
      if (!card || !cluster) return;
      const isCancelledRun = snap?.status === 'cancelled';
      const msgKey = `cluster|${snap.run_id}|${snap.status || ''}|${snap.etag}|${cluster.id}|${gState.viewMode}|${cluster.needsUserCount || 0}|${cluster.activeCount}|${cluster.doneCount}`;
      if (msgKey === gState.lastMsgKey) return;
      gState.lastMsgKey = msgKey;
      card.classList.toggle('is-needs-you', Number(cluster.needsUserCount || 0) > 0);

      const metaParts = [];
      if (Number(cluster.needsUserCount || 0) > 0) metaParts.push(`${cluster.needsUserCount} need you`);
      if (cluster.activeCount > 0) metaParts.push(`${cluster.activeCount} active`);
      if (cluster.doneCount > 0) metaParts.push(`${cluster.doneCount} done`);
      if (cluster.errorCount > 0) metaParts.push(`${cluster.errorCount} error`);
      if (cluster.pendingCount > 0) metaParts.push(`${cluster.pendingCount} pending`);
      const metaText = metaParts.join(' · ') || `${cluster.members.length} agents`;

      const rowsHtml = cluster.members
        .map((member, mIdx) => {
          const isMemberNeeds = !isCancelledRun && Boolean(member.needs_user);
          const isMemberRunning = !isCancelledRun && member.status === 'running';
          const sleeping = typeof isSleeping === 'function' ? isSleeping(member, snap) : !isMemberRunning && !isMemberNeeds;
          const m = getMascot(member, sleeping);
          const subLine =
            typeof explainMessage === 'function'
              ? explainMessage(member, snap)
              : member.live_action_fr || member.detail_fr || member.summary_fr || 'Completed';
          const stateTxt = isMemberNeeds
            ? 'Needs you'
            : isMemberRunning
              ? 'Active'
              : member.status === 'error'
                ? 'Error'
                : member.status === 'pending'
                  ? 'Pending'
                  : isCancelledRun && (member.status === 'paused' || member.status === 'running')
                    ? 'Cancelled'
                    : member.duration_s
                      ? `${Math.round(member.duration_s)}s`
                      : member.status === 'paused'
                        ? 'Idle'
                        : 'Done';
          const stateCls = isMemberNeeds ? 'is-warn' : isMemberRunning ? 'is-live' : member.status === 'error' ? 'is-err' : '';
          const btnLbl = member.conversation_id ? 'Open chat' : 'Details';
          const memberDot = isMemberNeeds
            ? '<span class="row-dot needs-you" aria-hidden="true"></span>'
            : isMemberRunning
              ? '<span class="row-dot running" aria-hidden="true"></span>'
              : member.status === 'error'
                ? '<span class="row-dot error" aria-hidden="true"></span>'
                : '';
          return `
            <div class="cluster-member" role="listitem" data-cluster-member="${esc(member.id)}">
              <div class="cluster-member-row">
                <span class="cluster-member-av" style="background:${esc(m?.tile || 'var(--ar-fill)')}">
                  <img src="${esc(m?.src || '')}" alt="${esc(m?.shortRole || '')}">
                  ${memberDot}
                </span>
                <span class="cluster-member-main">
                  <span class="cluster-member-name" title="${esc(member.role)}">${esc(member.role)}</span>
                  <span class="cluster-member-sub" title="${esc(subLine)}">${esc(subLine)}</span>
                </span>
                <span class="cluster-member-right">
                  <span class="cluster-member-state ${stateCls} tnum">${esc(stateTxt)}</span>
                  <button type="button" class="cluster-open-btn" data-cluster-open-idx="${mIdx}">${esc(btnLbl)}</button>
                </span>
              </div>
              <div class="cluster-member-peek hidden" id="clusterPeek_${mIdx}"></div>
            </div>
          `;
        })
        .join('');

      const wasHidden = card.classList.contains('hidden');
      const nextTarget = String(cluster.id || '');
      const targetChanged = gState.msgCardMode !== 'cluster' || gState.msgCardTarget !== nextTarget;
      gState.msgCardMode = 'cluster';
      gState.msgCardTarget = nextTarget;

      card.classList.remove('hidden');
      card.setAttribute('aria-hidden', 'false');
      card.inert = false;
      if (!wasHidden && targetChanged) {
        pulseMessageCardUpdate(card);
      }
      card.innerHTML = `
        <div class="cluster-head">
          <div class="cluster-title-wrap">
            <span class="cluster-badge tnum">${esc(cluster.tag)}</span>
            <div class="cluster-title-col">
              <span class="cluster-title">${esc(cluster.title)}</span>
              <span class="cluster-meta tnum">${esc(metaText)}</span>
            </div>
          </div>
          <button type="button" class="cluster-close-btn" data-close-cluster aria-label="Close group list">Close</button>
        </div>
        <div class="cluster-peek-list" role="list">
          ${rowsHtml}
        </div>
      `;

      card.querySelector('[data-close-cluster]')?.addEventListener('click', () => {
        gState.selectedClusterId = null;
        render(true);
      });
      card.querySelectorAll('[data-cluster-open-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-cluster-open-idx'));
          const member = cluster.members[idx];
          if (!member || typeof onOpenAgentChat !== 'function') return;
          const peekEl = document.getElementById(`clusterPeek_${idx}`);
          onOpenAgentChat(member, peekEl);
        });
      });
    }

    function buildCommonDefs() {
      return `
        <defs>
          <marker id="ar-arrow-lit" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
            <path d="M1 1.5L7 4L1 6.5z" fill="var(--g-edge-lit)"/>
          </marker>
          <marker id="ar-arrow-cur" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto">
            <path d="M1 1.5L7 4L1 6.5z" fill="var(--g-edge-cur)"/>
          </marker>
          <marker id="ar-arrow-loop" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto">
            <path d="M1 1.5L7 4L1 6.5z" fill="var(--g-loop)"/>
          </marker>
        </defs>
      `;
    }

    function renderStepsSvg(drawnSteps, buckets, visibleIds, focusId, selectedClusterId, snap, W, reducedMotion, hideInactiveActive = false, scopeInfo = null) {
      const isCancelledRun = snap?.status === 'cancelled' || snap?.status === 'failed';
      const soloOnlyDrawn = drawnSteps.length === 1 && isSoloAgent(drawnSteps[0]);
      const suppressGhosts = Boolean(scopeInfo?.isSoloTurn || soloOnlyDrawn);
      const isDoneOrCancelled = snap?.status === 'done' || isCancelledRun;
      const showGhostSlots =
        !hideInactiveActive &&
        !suppressGhosts &&
        !isDoneOrCancelled &&
        (Boolean(snap.is_live_chat) || drawnSteps.length <= 3);
      const hasDownstream = {
        prep: buckets.tracks.length + buckets.groups.length + buckets.champion.length + buckets.jury.length > 0,
        tracks: buckets.groups.length + buckets.champion.length + buckets.jury.length > 0,
        groups: buckets.champion.length + buckets.jury.length > 0,
        champion: buckets.jury.length > 0,
        jury: false,
      };
      const activeLanes = LANES.filter((l) => {
        if (l.id === 'groups') return buckets.groups.length > 0;
        if (buckets[l.id].length > 0) return true;
        return showGhostSlots && !hasDownstream[l.id];
      });
      const colCount = activeLanes.length;
      const trackLayout = computeStepsTrackLayout(buckets.tracks.length, W, colCount);
      const isGridTracks = trackLayout.mode === 'grid';
      const tracksClustered = trackLayout.mode === 'stacked';
      const clusters = new Map();
      const displayBuckets = {};
      const laneStacked = {};
      for (const lane of activeLanes) {
        const listInLane = buckets[lane.id];
        if (listInLane.length === 0) {
          displayBuckets[lane.id] = [{ id: `__ghost_${lane.id}`, is_ghost: true, role: 'Pending', lane: lane.id }];
          laneStacked[lane.id] = false;
          continue;
        }
        const part =
          lane.id === 'tracks'
            ? partitionLaneForSteps('tracks', listInLane, { forceStack: tracksClustered, maxStacks: 6, isCancelled: isCancelledRun })
            : partitionLaneForSteps(lane.id, listInLane, { maxUnstacked: 6, maxStacks: 6, isCancelled: isCancelledRun });
        displayBuckets[lane.id] = part.items;
        laneStacked[lane.id] = part.isStacked;
        for (const cObj of part.clusters) {
          clusters.set(cObj.id, cObj);
        }
      }
      const anyLaneStacked = Object.values(laneStacked).some(Boolean);
      const otherLanesStacked = activeLanes.some((l) => l.id !== 'tracks' && laneStacked[l.id]);

      // Smooth morph factor e in [0, 1] with fixed vertical column header rail (TITLE_Y = 14, HEADER_H = 26)
      const rawT = clamp((W - 390) / 190, 0, 1);
      const e = smoothstep(rawT);
      const bottomLabelAlpha = clamp(1 - e * 2.25, 0, 1);
      const sideLabelAlpha = clamp((e - 0.45) * 1.9, 0, 1);
      const laneBgAlpha = e * 0.45;

      const padX = colCount >= 5 ? (W < 360 ? 4 : 6) : W < 340 ? 4 : 10;
      const baseGap = colCount >= 5 ? (W < 380 ? 6 : 10) : W < 340 ? 10 : 14;
      const gapX = isGridTracks
        ? clamp(Math.round(W * (colCount >= 5 ? 0.024 : 0.03)), colCount >= 5 ? 8 : 10, 32)
        : clamp(Math.round(lerp(baseGap, Math.min(colCount >= 5 ? 40 : 44, W * (colCount >= 5 ? 0.036 : 0.04)), e)), colCount >= 5 ? 6 : 8, 44);
      const tracksLaneWeight =
        tracksClustered && otherLanesStacked && W < 540 ? 1.08 : trackLayout.laneWeight;
      const laneWeights = activeLanes.map((l) => (l.id === 'tracks' ? tracksLaneWeight : 1));
      const totalWeight = laneWeights.reduce((s, w) => s + w, 0);
      const availLaneSpan = W - padX * 2 - gapX * Math.max(0, colCount - 1);
      const maxSingleLaneW = colCount <= 2 ? 220 : colCount === 3 ? 248 : colCount === 4 ? 268 : Infinity;
      const laneWidths = activeLanes.map((l, idx) => {
        const raw = (availLaneSpan * laneWeights[idx]) / Math.max(1, totalWeight);
        return trackLayout.mode === 'single' ? Math.min(raw, maxSingleLaneW) : raw;
      });
      const totalColsW = laneWidths.reduce((s, w) => s + w, 0) + Math.max(0, colCount - 1) * gapX;
      const startX = (W - totalColsW) / 2;
      const laneXs = [];
      for (let i = 0, curLx = startX; i < colCount; i++) { laneXs.push(curLx); curLx += laneWidths[i] + gapX; }
      const otherWidths = activeLanes.map((l, i) => (l.id === 'tracks' ? null : laneWidths[i])).filter((v) => v != null);
      const laneW = otherWidths.length > 0 ? Math.min(...otherWidths) : laneWidths[0] || W;
      const nodeInset = colCount >= 5 ? 10 : 16;
      const nodeW = lerp(Math.min(36, Math.max(32, laneW - 6)), Math.max(46, laneW - nodeInset), e);
      const nodeH = lerp(36, 44, e);

      const availTextW = Math.max(0, nodeW - 46);
      const sideK = clamp((availTextW - 22) / 18, 0, 1);
      const bottomK = 1 - sideK;

      const itemPitch = bottomK > 0.05 ? Math.max(56, Math.ceil(nodeH + 18)) : 52;
      const stackH = 50;
      const stackPitch = 62;
      const stepGapNode = Math.max(8, Math.ceil(itemPitch - nodeH));
      const stepGapCluster = stackPitch - stackH;
      const itemHeightOf = (ag) => (ag.is_cluster ? stackH : nodeH);
      const itemGapAfter = (ag) => (ag.is_cluster ? stepGapCluster : stepGapNode);
      const gridCols = isGridTracks ? trackLayout.cols : 1;
      const gridSubGapX = W >= 900 ? 8 : W >= 540 ? 6 : 4;
      const gridRowPitch = trackLayout.cellH + 6;
      const roundsCount = currentRunRoundsCount(snap);
      const lastChampAg = buckets.champion.length > 0 ? buckets.champion[buckets.champion.length - 1] : null;
      const lastRevTargetAg = lastChampAg || (buckets.tracks.length > 0 ? buckets.tracks[buckets.tracks.length - 1] : null);
      const revLaneId = lastChampAg ? 'champion' : 'tracks';
      const lastJuryAg = buckets.jury.length > 0 ? buckets.jury[buckets.jury.length - 1] : null;
      const hasLoop =
        roundsCount >= 2 &&
        Boolean(lastJuryAg && lastRevTargetAg) &&
        visibleIds.has(lastJuryAg.id) &&
        visibleIds.has(lastRevTargetAg.id) &&
        canConnectCrossRun(lastJuryAg, lastRevTargetAg, suppressGhosts);
      const laneColHeight = (l) => {
        const arr = displayBuckets[l.id] || [];
        if (arr.length === 0) return nodeH;
        if (l.id === 'tracks' && isGridTracks) return Math.max(1, Math.ceil(arr.length / gridCols)) * gridRowPitch - 6;
        let totalH = 0;
        for (let i = 0; i < arr.length; i++) {
          totalH += itemHeightOf(arr[i]);
          if (i < arr.length - 1) totalH += itemGapAfter(arr[i]);
        }
        return totalH;
      };
      const maxRows = Math.max(1, ...activeLanes.map((l) => (l.id === 'tracks' && isGridTracks ? Math.ceil(displayBuckets[l.id].length / gridCols) : displayBuckets[l.id].length)));
      const isLargeSteps = drawnSteps.length >= 10 || anyLaneStacked || isGridTracks || maxRows >= 5;
      const contentTop = HEADER_H + 4;
      const colBodyH = Math.max(nodeH, ...activeLanes.map(laneColHeight));
      const labelDrop = bottomK > 0.05 ? 16 : 4;
      const baseBottom = contentTop + colBodyH + labelDrop;
      const cjColH = Math.max(
        displayBuckets[revLaneId] ? laneColHeight({ id: revLaneId }) : nodeH,
        displayBuckets.jury ? laneColHeight({ id: 'jury' }) : nodeH
      );
      const cjStartY = isLargeSteps ? contentTop : contentTop + Math.max(0, (colBodyH - cjColH) / 2);
      const H = Math.ceil(Math.max(baseBottom + 6, hasLoop ? cjStartY + cjColH + labelDrop + 58 : 0));
      const laneBgH = isLargeSteps ? baseBottom + 2 : H - 4 - (hasLoop ? 40 : 0);

      const pos = new Map();
      let colsSvg = '';
      let gridMeta = null;

      activeLanes.forEach((lane, colIdx) => {
        const lx = laneXs[colIdx];
        const thisLaneW = laneWidths[colIdx];
        const cx = lx + thisLaneW / 2;
        const list = displayBuckets[lane.id];
        const realCount = buckets[lane.id].length;
        const colH = laneColHeight(lane);
        const startY = isLargeSteps ? contentTop : contentTop + Math.max(0, (colBodyH - colH) / 2);

        if (laneBgAlpha > 0.01) {
          colsSvg += `<rect x="${lx.toFixed(1)}" y="2" width="${thisLaneW.toFixed(1)}" height="${laneBgH.toFixed(1)}" rx="12" fill="var(--ar-fill)" opacity="${laneBgAlpha.toFixed(3)}"/>`;
        }

        const baseTitle =
          thisLaneW < 60
            ? lane.mini
            : thisLaneW < 84
              ? lane.tight
              : thisLaneW >= 124
                ? lane.label
                : lane.short;
        const titleTxt = thisLaneW < 56 ? `${baseTitle} ${realCount}` : `${baseTitle} · ${realCount}`;
        const titleCls = thisLaneW < 68 ? 'g-col-title is-compact' : 'g-col-title';
        colsSvg += `<text class="${titleCls}" data-g-col-title="${esc(lane.id)}" x="${cx.toFixed(1)}" y="${TITLE_Y}" text-anchor="middle">${esc(titleTxt)}</text>`;

        if (lane.id === 'tracks' && isGridTracks) {
          const totalGridW = gridCols * trackLayout.cellW + Math.max(0, gridCols - 1) * gridSubGapX;
          const gridOriginX = lx + (thisLaneW - totalGridW) / 2;
          const boxS = trackLayout.showLabels ? 36 : Math.min(36, Math.max(30, Math.min(trackLayout.cellW - 2, trackLayout.cellH - 2)));
          const rowsMeta = [];
          list.forEach((ag, idx) => {
            const r = Math.floor(idx / gridCols);
            const c = idx % gridCols;
            const cellCx = gridOriginX + c * (trackLayout.cellW + gridSubGapX) + trackLayout.cellW / 2;
            const nx = cellCx - boxS / 2;
            const ny = startY + r * gridRowPitch + (trackLayout.showLabels ? 0 : (trackLayout.cellH - boxS) / 2);
            const cy = ny + boxS / 2;
            pos.set(ag.id, { x: nx, y: ny, w: boxS, h: boxS, cx: cellCx, cy, lx: nx, rx: nx + boxS, bottomY: ny + boxS + (trackLayout.showLabels ? 14 : 2), lane: lane.id, isGridCell: true, gridCellW: trackLayout.cellW, showGridLabel: trackLayout.showLabels, ag });
            if (!rowsMeta[r]) rowsMeta[r] = { cy, leftX: nx, rightX: nx + boxS, items: [] };
            rowsMeta[r].leftX = Math.min(rowsMeta[r].leftX, nx);
            rowsMeta[r].rightX = Math.max(rowsMeta[r].rightX, nx + boxS);
            rowsMeta[r].items.push(ag);
          });
          if (rowsMeta.length > 0) {
            gridMeta = { rows: rowsMeta, firstCy: rowsMeta[0].cy, lastCy: rowsMeta[rowsMeta.length - 1].cy, leftX: Math.min(...rowsMeta.map((rm) => rm.leftX)), rightX: Math.max(...rowsMeta.map((rm) => rm.rightX)) };
          }
          return;
        }

        let curY = startY;
        list.forEach((ag) => {
          const cw = ag.is_cluster
            ? Math.min(168, Math.max(38, Math.floor(thisLaneW - (thisLaneW < 52 ? 2 : thisLaneW < 76 ? 4 : 8))))
            : nodeW;
          const ch = itemHeightOf(ag);
          const nx = cx - cw / 2;
          const ny = curY;
          pos.set(ag.id, {
            x: nx,
            y: ny,
            w: cw,
            h: ch,
            cx,
            cy: ny + ch / 2,
            lx: nx,
            rx: nx + cw,
            bottomY: ny + ch + (!ag.is_cluster && bottomK > 0.05 ? 14 * bottomK : ag.is_cluster ? 4 : 2),
            laneW: thisLaneW,
            lane: lane.id,
            ag,
          });
          curY += ch + itemGapAfter(ag);
        });
      });

      const edges = [];
      for (let i = 0; i < activeLanes.length - 1; i++) {
        const fromLaneId = activeLanes[i].id;
        const toLaneId = activeLanes[i + 1].id;
        if (isGridTracks && (fromLaneId === 'tracks' || toLaneId === 'tracks')) continue;
        const fromList = displayBuckets[fromLaneId];
        const toList = displayBuckets[toLaneId];
        const nonSoloFrom = fromList.filter((x) => !isSoloAgent(x));
        const nonSoloTo = toList.filter((x) => !isSoloAgent(x));
        const fromHub = nonSoloFrom.length > 0 ? nonSoloFrom[nonSoloFrom.length - 1] : fromList[fromList.length - 1];
        const toHub = nonSoloTo.length > 0 ? nonSoloTo[0] : toList[0];

        const fromHasCluster = nonSoloFrom.some((x) => x.is_cluster);
        const toHasCluster = nonSoloTo.some((x) => x.is_cluster);

        if (fromHasCluster && toHasCluster && nonSoloFrom.length > 1 && nonSoloTo.length > 1) {
          // Parallel 1-to-1 horizontal handoffs between stacked columns: zero vertical alpha-stacked laser bars
          const seenPairs = new Set();
          const pushPair = (f, t) => {
            const key = `${f.id}->${t.id}`;
            if (seenPairs.has(key)) return;
            seenPairs.add(key);
            edges.push({ from: f.id, to: t.id, ghost: Boolean(f.is_ghost || t.is_ghost), bundled: true });
          };
          for (let k = 0; k < nonSoloFrom.length; k++) {
            const targetIdx = Math.min(nonSoloTo.length - 1, Math.floor((k * nonSoloTo.length) / nonSoloFrom.length));
            pushPair(nonSoloFrom[k], nonSoloTo[targetIdx]);
          }
          for (let k = 0; k < nonSoloTo.length; k++) {
            const srcIdx = Math.min(nonSoloFrom.length - 1, Math.floor((k * nonSoloFrom.length) / nonSoloTo.length));
            pushPair(nonSoloFrom[srcIdx], nonSoloTo[k]);
          }
        } else if (fromLaneId === 'tracks' && toLaneId === 'groups' && fromList.length > 1 && toList.length > 1) {
          if (fromList.length === toList.length) {
            for (let k = 0; k < fromList.length; k++) {
              edges.push({ from: fromList[k].id, to: toList[k].id, ghost: false });
            }
          } else {
            for (let k = 0; k < fromList.length; k++) {
              const targetIdx = Math.min(toList.length - 1, Math.floor((k * toList.length) / fromList.length));
              edges.push({ from: fromList[k].id, to: toList[targetIdx].id, ghost: false });
            }
          }
        } else if (fromList.length === 1) {
          for (const t of toList) edges.push({ from: fromList[0].id, to: t.id, ghost: Boolean(fromList[0].is_ghost || t.is_ghost) });
        } else if (toList.length === 1) {
          for (const f of fromList) edges.push({ from: f.id, to: toList[0].id, ghost: Boolean(f.is_ghost || toList[0].is_ghost) });
        } else if (fromList.length <= 4 && toList.length <= 4) {
          for (const f of fromList) edges.push({ from: f.id, to: toHub.id, ghost: Boolean(f.is_ghost || toHub.is_ghost) });
          for (let j = 1; j < toList.length; j++) {
            edges.push({ from: fromHub.id, to: toList[j].id, ghost: Boolean(fromHub.is_ghost || toList[j].is_ghost) });
          }
        } else {
          for (const f of fromList) edges.push({ from: f.id, to: toHub.id, ghost: Boolean(f.is_ghost || toHub.is_ghost) });
          for (const t of toList) {
            if (t.id !== toHub.id) edges.push({ from: fromHub.id, to: t.id, ghost: Boolean(fromHub.is_ghost || t.is_ghost) });
          }
        }
      }

      const isItemVisible = (item) =>
        item?.is_cluster ? item.members.some((m) => visibleIds.has(m.id)) : visibleIds.has(item?.id);
      const isItemFocused = (item) =>
        item?.is_cluster
          ? selectedClusterId === item.id || (!selectedClusterId && item.members.some((m) => m.id === focusId))
          : !selectedClusterId && focusId === item?.id;

      let edgesBaseSvg = '';
      let edgesHotSvg = '';
      let pulsesSvg = '';
      const pulseBudget = { count: 0, max: MAX_STEPS_SMIL_PULSES };
      if (isGridTracks && gridMeta) {
        ({ edgesBaseSvg, edgesHotSvg, pulsesSvg } = renderStepsBusEdges(activeLanes, displayBuckets, gridMeta, pos, isItemVisible, isItemFocused, reducedMotion, suppressGhosts, isCancelledRun, pulseBudget));
      }

      edges.forEach((edge, idx) => {
        const a = pos.get(edge.from);
        const b = pos.get(edge.to);
        if (!a || !b) return;
        const crossRunOk = canConnectCrossRun(a.ag, b.ag, suppressGhosts);
        if (!edge.ghost && (isSoloAgent(a.ag) || isSoloAgent(b.ag)) && !crossRunOk) {
          return;
        }
        const dx = Math.max(10, (b.lx - a.rx) * 0.54);
        const d = `M ${a.rx.toFixed(1)} ${a.cy.toFixed(1)} C ${(a.rx + dx).toFixed(1)} ${a.cy.toFixed(1)}, ${(b.lx - dx).toFixed(1)} ${b.cy.toFixed(1)}, ${(b.lx - 1.5).toFixed(1)} ${b.cy.toFixed(1)}`;
        const eid = `ar-edge-${idx}`;
        if (edge.ghost) {
          edgesBaseSvg += `<path id="${eid}" class="g-edge is-ghost" d="${d}"/>`;
          return;
        }
        const lit = isItemVisible(a.ag) && isItemVisible(b.ag);
        const isCurrent = crossRunOk && lit && (isItemFocused(a.ag) || isItemFocused(b.ag) || (!isCancelledRun && b.ag.status === 'running'));

        if (isCurrent) {
          edgesHotSvg += `<path id="${eid}" class="g-edge is-cur" d="${d}" marker-end="url(#ar-arrow-cur)"/>`;
          edgesHotSvg += `<circle cx="${a.rx.toFixed(1)}" cy="${a.cy.toFixed(1)}" r="2.2" fill="var(--g-edge-cur)"/>`;
          if (!reducedMotion && pulseBudget.count < pulseBudget.max) {
            pulseBudget.count += 1;
            pulsesSvg += `<circle r="2.5" fill="var(--g-edge-cur)"><animateMotion dur="1.7s" repeatCount="indefinite"><mpath href="#${eid}"/></animateMotion></circle>`;
          }
        } else {
          const bundledOpacity = edge.bundled && lit ? ' opacity="0.45"' : '';
          edgesBaseSvg += `<path id="${eid}" class="g-edge ${lit ? 'is-lit' : 'is-dim'}" d="${d}"${bundledOpacity}/>`;
        }
      });

      if (hasLoop) {
        const jLast =
          pos.get(lastJuryAg.id) ||
          (displayBuckets.jury || []).map((x) => pos.get(x.id)).filter(Boolean).pop();
        const cLast =
          pos.get(lastRevTargetAg.id) ||
          (displayBuckets[revLaneId] || []).map((x) => pos.get(x.id)).filter(Boolean).pop();
        if (jLast && cLast) {
          const startY = jLast.bottomY + 4;
          const endY = cLast.bottomY + 4;
          const baseY = Math.max(startY, endY);
          const ctrlY = Math.min(H - 18, baseY + 38);
          const midX = (jLast.cx + cLast.cx) / 2;
          const denom = startY - 2 * ctrlY + endY;
          const tMax = Math.abs(denom) > 1e-3 ? clamp((startY - ctrlY) / denom, 0, 1) : 0.5;
          const mt = 1 - tMax;
          const curveLowY = mt * mt * startY + 2 * mt * tMax * ctrlY + tMax * tMax * endY;
          const lblX = clamp(midX, 66, W - 66);
          const lblY = Math.min(H - 5, Math.max(curveLowY, baseY) + 14);
          const dLoop = `M ${jLast.cx.toFixed(1)} ${startY.toFixed(1)} Q ${midX.toFixed(1)} ${ctrlY.toFixed(1)} ${cLast.cx.toFixed(1)} ${endY.toFixed(1)}`;
          const loopLbl = e < 0.5 ? `Revision (${roundsCount} rounds)` : `Revision loop (${roundsCount} rounds)`;
          edgesHotSvg += `<path id="ar-loop-arc" class="g-edge is-loop" data-rounds="${roundsCount}" d="${dLoop}" marker-end="url(#ar-arrow-loop)"/>`;
          edgesHotSvg += `<text x="${lblX.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="var(--g-loop)">${esc(loopLbl)}</text>`;
          if (!reducedMotion && pulseBudget.count < pulseBudget.max) {
            pulseBudget.count += 1;
            pulsesSvg += `<circle r="2.5" fill="var(--g-loop)"><animateMotion dur="2.3s" repeatCount="indefinite"><mpath href="#ar-loop-arc"/></animateMotion></circle>`;
          }
        }
      }

      let nodesSvg = '';
      for (const [, p] of pos) {
        const ag = p.ag;
        const rx = lerp(10, 11, e).toFixed(1);

        if (ag.is_ghost) {
          nodesSvg += `<g class="g-node is-dim">`;
          nodesSvg += `<rect class="g-ghost-box" x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" width="${p.w.toFixed(1)}" height="${p.h.toFixed(1)}" rx="${rx}"/>`;
          if (bottomLabelAlpha > 0.02) {
            nodesSvg += `<circle cx="${p.cx.toFixed(1)}" cy="${p.cy.toFixed(1)}" r="2.8" fill="var(--ar-faint)" opacity="${bottomLabelAlpha.toFixed(2)}"/>`;
            nodesSvg += `<text class="g-node-sub" x="${p.cx.toFixed(1)}" y="${(p.y + p.h + 12).toFixed(1)}" text-anchor="middle" opacity="${bottomLabelAlpha.toFixed(2)}">Pending</text>`;
          }
          if (sideLabelAlpha > 0.02) {
            nodesSvg += `<text class="g-node-sub" x="${p.cx.toFixed(1)}" y="${(p.cy + 3.5).toFixed(1)}" text-anchor="middle" opacity="${sideLabelAlpha.toFixed(2)}">Pending</text>`;
          }
          nodesSvg += `</g>`;
          continue;
        }

        if (ag.is_cluster) {
          nodesSvg += renderMascotStackCardSvg({
            ag, x: p.x, y: p.y, w: p.w, h: p.h, rx, shown: isItemVisible(ag), isFocus: isItemFocused(ag), isNet: false,
            dataAttrs: ` data-cx="${p.cx.toFixed(1)}" data-cy="${p.cy.toFixed(1)}"`, getMascot, isSleeping, snap,
          });
          continue;
        }

        const isNeedsUser = !isCancelledRun && Boolean(ag.needs_user);
        const isRunning = !isCancelledRun && ag.status === 'running';
        const sleeping = isCancelledRun || (typeof isSleeping === 'function' ? isSleeping(ag, snap) : !isRunning && !isNeedsUser);
        const m = getMascot(ag, sleeping);
        const shown = visibleIds.has(ag.id);
        const isFocus = !selectedClusterId && focusId === ag.id;
        const cls = ['g-node', p.isGridCell ? 'g-grid-node' : '', shown ? '' : 'is-dim', isNeedsUser ? 'is-needs-you' : isRunning ? 'is-active' : '', isFocus ? 'is-focus' : '']
          .filter(Boolean)
          .join(' ');
        const lbl = shortName(ag.role);
        const scoreMatch = String(ag.detail_fr || ag.summary_fr || '').match(/\b(\d{2,3})\/100\b/);
        const dotColor = isNeedsUser
          ? 'var(--warn)'
          : isRunning
            ? 'var(--ok)'
            : ag.status === 'error'
              ? 'var(--bad)'
              : sleeping
                ? 'var(--ar-faint)'
                : 'var(--ar-fg-2)';

        if (p.isGridCell) {
          const tileSize = Math.max(22, Math.min(30, Math.floor(p.w - 6)));
          const tPadX = (p.w - tileSize) / 2;
          const tPadY = (p.h - tileSize) / 2;
          const imgSize = Math.max(18, tileSize - 4);
          const iPad = (tileSize - imgSize) / 2;
          nodesSvg += `<g class="${cls}" data-g-agent="${esc(ag.id)}" data-cx="${p.cx.toFixed(1)}" data-cy="${p.cy.toFixed(1)}" tabindex="0" role="button" aria-label="${esc(isNeedsUser ? `${ag.role}, needs your input` : ag.role)}">`;
          nodesSvg += `<title>${esc(ag.role)} · Click to inspect</title>`;
          nodesSvg += `<rect class="g-node-box" x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" width="${p.w.toFixed(1)}" height="${p.h.toFixed(1)}" rx="9.5"/>`;
          nodesSvg += `<rect x="${(p.x + tPadX).toFixed(1)}" y="${(p.y + tPadY).toFixed(1)}" width="${tileSize}" height="${tileSize}" rx="7" fill="${esc(m?.tile || 'var(--ar-fill)')}"/>`;
          nodesSvg += `<image href="${esc(m?.src || '')}" x="${(p.x + tPadX + iPad).toFixed(1)}" y="${(p.y + tPadY + iPad).toFixed(1)}" width="${imgSize}" height="${imgSize}"/>`;
          nodesSvg += `<circle cx="${(p.x + p.w - 3).toFixed(1)}" cy="${(p.y + 3).toFixed(1)}" r="3.0" fill="${dotColor}" stroke="var(--g-node-bg)" stroke-width="1.5"/>`;
          if (p.showGridLabel) {
            const rawLbl = compactNodeLabel(ag, shortName);
            const maxCh = Math.max(4, Math.floor((p.gridCellW - 4) / 6.4));
            const gridLbl = rawLbl.length > maxCh ? rawLbl.slice(0, maxCh - 1) + '…' : rawLbl;
            nodesSvg += `<text class="g-node-lbl" x="${p.cx.toFixed(1)}" y="${(p.y + p.h + 11.5).toFixed(1)}" text-anchor="middle">${esc(gridLbl)}</text>`;
          }
          nodesSvg += `</g>`;
          continue;
        }

        const tileSize = Math.min(30, Math.floor(p.w - 6));
        const tilePadX = lerp((p.w - tileSize) / 2, 6, sideK);
        const tilePadY = (p.h - tileSize) / 2;
        const imgPad = 2;
        const imgSize = Math.max(18, tileSize - imgPad * 2);
        const dotX = p.x + tilePadX + tileSize - 1;
        const dotY = p.y + tilePadY + 1;

        const compactLbl = compactNodeLabel(ag, shortName);
        const maxCh = Math.max(4, Math.floor(availTextW / 6.0));
        const clipped = lbl.length > maxCh ? lbl.slice(0, maxCh - 1) + '…' : lbl;
        const subText = isNeedsUser
          ? 'Needs you'
          : scoreMatch
            ? `${scoreMatch[1]}/100`
            : isRunning
              ? 'Active'
              : ag.status === 'error'
                ? 'Error'
                : isCancelledRun && (ag.status === 'paused' || ag.status === 'running')
                  ? 'Cancelled'
                  : sleeping
                    ? 'Idle'
                    : ag.duration_s
                      ? `${Math.round(ag.duration_s)}s`
                      : 'Done';

        nodesSvg += `<g class="${cls}" data-g-agent="${esc(ag.id)}" tabindex="0" role="button" aria-label="${esc(isNeedsUser ? `${ag.role}, needs your input` : ag.role)}">`;
        nodesSvg += `<title>${esc(ag.role)} · Click to inspect</title>`;
        nodesSvg += `<rect class="g-node-box" x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" width="${p.w.toFixed(1)}" height="${p.h.toFixed(1)}" rx="${rx}"/>`;
        nodesSvg += `<rect x="${(p.x + tilePadX).toFixed(1)}" y="${(p.y + tilePadY).toFixed(1)}" width="${tileSize}" height="${tileSize}" rx="7.5" fill="${esc(m?.tile || 'var(--ar-fill)')}"/>`;
        nodesSvg += `<image href="${esc(m?.src || '')}" x="${(p.x + tilePadX + imgPad).toFixed(1)}" y="${(p.y + tilePadY + imgPad).toFixed(1)}" width="${imgSize}" height="${imgSize}"/>`;
        nodesSvg += `<circle cx="${dotX.toFixed(1)}" cy="${dotY.toFixed(1)}" r="3.2" fill="${dotColor}" stroke="var(--g-node-bg)" stroke-width="1.5"/>`;

        if (bottomK > 0.05) {
          const maxBottomCh = p.laneW && p.laneW < 58 ? Math.max(5, Math.floor((p.laneW - 4) / 6.2)) : 99;
          const bottomLbl = compactLbl.length > maxBottomCh ? compactLbl.slice(0, maxBottomCh - 1) + '…' : compactLbl;
          const lxClamped = clamp(p.cx, 26, W - 26);
          nodesSvg += `<text class="g-node-lbl" x="${lxClamped.toFixed(1)}" y="${(p.y + p.h + 12).toFixed(1)}" text-anchor="middle" opacity="${bottomK.toFixed(2)}">${esc(bottomLbl)}</text>`;
        }
        if (sideK > 0.02) {
          nodesSvg += `<text class="g-node-lbl" x="${(p.x + 42).toFixed(1)}" y="${(p.y + 19).toFixed(1)}" opacity="${sideK.toFixed(2)}">${esc(clipped)}</text>`;
          nodesSvg += `<text class="g-node-sub" x="${(p.x + 42).toFixed(1)}" y="${(p.y + 33).toFixed(1)}" opacity="${sideK.toFixed(2)}">${esc(subText)}</text>`;
        }
        nodesSvg += `</g>`;
      }

      return {
        H,
        clusters,
        isStacked: anyLaneStacked,
        layoutSig: `steps:${trackLayout.mode}:${trackLayout.cols}:${colCount}:${anyLaneStacked ? 1 : 0}`,
        markup: `${buildCommonDefs()}${colsSvg}${edgesBaseSvg}${edgesHotSvg}${pulsesSvg}${nodesSvg}`,
      };
    }

    function renderNetworkSvg(drawnSteps, buckets, visibleIds, focusId, selectedClusterId, snap, W, reducedMotion, hideInactiveActive = false, scopeInfo = null) {
      const isCancelledRun = snap?.status === 'cancelled' || snap?.status === 'failed';
      const soloOnlyDrawn = drawnSteps.length === 1 && isSoloAgent(drawnSteps[0]);
      const suppressGhosts = Boolean(scopeInfo?.isSoloTurn || soloOnlyDrawn);
      const hub =
        drawnSteps.find((a) => a.id === 'live_lead' || a.raw_stage === 'coordinator') ||
        drawnSteps.find((a) => {
          const r = String(a.role || '').toLowerCase();
          return r.includes('chef d') || r.includes('orchestr') || r.includes('directeur') || r.includes('director') || r.includes('architect');
        }) ||
        drawnSteps.find((a) => laneOfAgent(a) === 'prep') ||
        drawnSteps[0];

      const rawSpokes = drawnSteps.filter((a) => a.id !== hub.id);
      const clusters = new Map();
      const ringLayout = computeNetworkRingLayout(rawSpokes, W);
      const useDualRing = ringLayout.mode === 'dual_ring';
      const useClusteredRing = ringLayout.mode === 'stacked';

      let spokes = rawSpokes;
      if (useClusteredRing) {
        const ringItems = [];
        const byLane = { prep: [], tracks: [], groups: [], champion: [], jury: [] };
        for (const ag of rawSpokes) byLane[laneOfAgent(ag)].push(ag);

        if (byLane.prep.length === 1) {
          ringItems.push(byLane.prep[0]);
        } else if (byLane.prep.length > 1) {
          const c = makeClusterNode('__net_cluster_prep', 'Prep', `Prep · ${byLane.prep.length} agents`, `Prep (${byLane.prep.length})`, 'prep', byLane.prep, isCancelledRun);
          clusters.set(c.id, c);
          ringItems.push(c);
        }

        if (byLane.tracks.length > 0) {
          const trackGroupCap = Math.max(10, Math.ceil(byLane.tracks.length / 6));
          const groups = partitionBalancedGroups(byLane.tracks, trackGroupCap);
          groups.forEach((grp, idx) => {
            const gNum = idx + 1;
            const cid = `__net_cluster_tracks_${gNum}`;
            const c = makeClusterNode(cid, `G${gNum}`, `Group ${gNum} · ${grp.length} tracks`, `G${gNum} (${grp.length})`, 'tracks', grp, isCancelledRun);
            clusters.set(cid, c);
            ringItems.push(c);
          });
        }

        if (byLane.groups.length === 1) {
          ringItems.push(byLane.groups[0]);
        } else if (byLane.groups.length > 1) {
          const c = makeClusterNode('__net_cluster_groups', 'Grp', `Groups · ${byLane.groups.length} synths`, `Groups (${byLane.groups.length})`, 'groups', byLane.groups, isCancelledRun);
          clusters.set(c.id, c);
          ringItems.push(c);
        }

        if (byLane.champion.length === 1) {
          ringItems.push(byLane.champion[0]);
        } else if (byLane.champion.length > 1) {
          const c = makeClusterNode('__net_cluster_champion', 'Champ', `Champion · ${byLane.champion.length} agents`, `Champ (${byLane.champion.length})`, 'champion', byLane.champion, isCancelledRun);
          clusters.set(c.id, c);
          ringItems.push(c);
        }

        if (byLane.jury.length === 1) {
          ringItems.push(byLane.jury[0]);
        } else if (byLane.jury.length > 1) {
          const c = makeClusterNode('__net_cluster_jury', 'Jury', `Jury · ${byLane.jury.length} judges`, `Jury (${byLane.jury.length})`, 'jury', byLane.jury, isCancelledRun);
          clusters.set(c.id, c);
          ringItems.push(c);
        }

        spokes = ringItems;
      }

      const rNode = W < 320 ? 18 : W < 460 ? 20 : 23;
      const boxS = rNode * 2;
      const tileS = Math.max(24, boxS - 8);
      const imgS = Math.max(20, tileS - 4);
      const compactNetStack = useClusteredRing && W < 380 && spokes.length >= 8;
      const clusterW = compactNetStack ? 56 : W < 440 ? 64 : 74;
      const clusterH = compactNetStack ? 40 : 44;
      const padEdge = useClusteredRing
        ? Math.max(compactNetStack ? 34 : 42, Math.ceil(clusterW / 2) + 6)
        : Math.max(30, rNode + 16);

      const placed = [];
      let hubNode = null;
      const spokeNodes = [];
      let orbitalSvg = '';
      let H = 0;
      let outerCountForSig = 0;
      let outerLabeled = true;

      if (useDualRing) {
        const dual = placeDualRingNodes(hub, rawSpokes, ringLayout, W, shortName);
        hubNode = dual.hubNode;
        spokeNodes.push(...dual.spokeNodes);
        placed.push(...dual.placed);
        H = dual.H;
        outerCountForSig = dual.outerNodes.length;
        outerLabeled = dual.showOuterLabels;
        if (dual.innerNodes.length > 0 && dual.rInnerX > 0 && dual.rInnerY > 0) {
          orbitalSvg += `<ellipse class="g-orbital-ring is-inner" cx="${hubNode.cx.toFixed(1)}" cy="${hubNode.cy.toFixed(1)}" rx="${dual.rInnerX.toFixed(1)}" ry="${dual.rInnerY.toFixed(1)}" fill="none"/>`;
        }
        if (dual.outerNodes.length > 0 && dual.rOuterX > 0 && dual.rOuterY > 0) {
          orbitalSvg += `<ellipse class="g-orbital-ring is-outer" cx="${hubNode.cx.toFixed(1)}" cy="${hubNode.cy.toFixed(1)}" rx="${dual.rOuterX.toFixed(1)}" ry="${dual.rOuterY.toFixed(1)}" fill="none"/>`;
        }
      } else if (spokes.length === 0) {
        hubNode = { ag: hub, cx: W / 2, cy: rNode + 12, isHub: true };
        placed.push(hubNode);
        if (!hideInactiveActive && !suppressGhosts && snap?.status !== 'done' && !isCancelledRun) {
          const span = Math.min(92, Math.max(58, (W - 76) / 2));
          spokeNodes.push(
            { ag: { id: '__net_ghost_0', is_ghost: true, role: 'Pending' }, cx: W / 2 - span, cy: hubNode.cy + 78 },
            { ag: { id: '__net_ghost_1', is_ghost: true, role: 'Pending' }, cx: W / 2 + span, cy: hubNode.cy + 78 }
          );
          placed.push(...spokeNodes);
        }
      } else if (spokes.length <= 4 && !useClusteredRing) {
        const hubX = W / 2;
        const hubY = rNode + 14;
        hubNode = { ag: hub, cx: hubX, cy: hubY, isHub: true };
        placed.push(hubNode);

        const rx = clamp(W / 2 - padEdge, 62, 196);
        const ry = clamp(Math.round(rx * 0.64), 72, 114);
        spokes.forEach((ag, i) => {
          const deg =
            spokes.length === 1
              ? 90
              : 24 + (i / (spokes.length - 1)) * (156 - 24);
          const rad = (deg * Math.PI) / 180;
          const sn = { ag, cx: hubX + rx * Math.cos(rad), cy: hubY + ry * Math.sin(rad), isHub: false };
          spokeNodes.push(sn);
          placed.push(sn);
        });
      } else {
        const cx = W / 2;
        const maxSafeRx = Math.max(64, Math.floor(W / 2 - padEdge));
        const rx = clamp(W / 2 - padEdge, Math.min(useClusteredRing ? 96 : 74, maxSafeRx), 224);
        let ry = useClusteredRing
          ? clamp(Math.max(118, Math.round(rx * 0.94)), 118, 210)
          : clamp(Math.max(82, Math.round((spokes.length * (boxS + 16)) / (2 * Math.PI))), 86, 156);

        const maxRy = useClusteredRing ? 380 : 186;
        const minGap = boxS + 12;
        const ringPhase =
          useClusteredRing && W < 390 && spokes.length >= 8 && spokes.length % 2 === 0
            ? Math.PI / spokes.length
            : 0;
        const hubProbe = { ag: hub, cx, cy: 0, isHub: true, halfW: rNode, halfH: rNode, showLabel: true };
        hubProbe.ext = computeNetNodeExtent(hubProbe, shortName);

        // Collision-free vertical expansion guard checking pairwise full node + label extents (zero per-iteration allocations)
        const spokeN = spokes.length;
        const pts = new Array(spokeN);
        const spokeSin = new Float64Array(spokeN);
        for (let i = 0; i < spokeN; i++) {
          const ag = spokes[i];
          const a = -Math.PI / 2 + ringPhase + (2 * Math.PI * i) / spokeN;
          const sa = Math.sin(a);
          spokeSin[i] = sa;
          const pt = { ag, cx: cx + rx * Math.cos(a), cy: ry * sa, halfW: ag.is_cluster ? clusterW / 2 : rNode, halfH: ag.is_cluster ? clusterH / 2 : rNode, showLabel: true };
          pt.ext = computeNetNodeExtent(pt, shortName);
          pts[i] = pt;
        }
        for (let iter = 0; iter < 20; iter++) {
          let tooClose = false;
          for (let i = 0; i < spokeN && !tooClose; i++) {
            const pA = pts[i];
            if (useClusteredRing) {
              if (netNodesOverlap(hubProbe, pA, 8)) {
                tooClose = true;
                break;
              }
              for (let j = i + 1; j < spokeN; j++) {
                if (netNodesOverlap(pA, pts[j], 6)) {
                  tooClose = true;
                  break;
                }
              }
            } else {
              const pNext = pts[(i + 1) % spokeN];
              if (Math.hypot(pA.cx - pNext.cx, pA.cy - pNext.cy) < minGap) {
                tooClose = true;
              }
            }
          }
          if (!tooClose || ry >= maxRy) break;
          ry += 16;
          for (let i = 0; i < spokeN; i++) pts[i].cy = ry * spokeSin[i];
        }

        const cy = ry + (useClusteredRing ? clusterH / 2 : rNode) + 18;
        hubNode = { ag: hub, cx, cy, isHub: true, r: rNode, halfW: rNode, halfH: rNode };
        placed.push(hubNode);
        spokes.forEach((ag, i) => {
          const a = -Math.PI / 2 + ringPhase + (2 * Math.PI * i) / spokes.length;
          const sn = { ag, cx: cx + rx * Math.cos(a), cy: cy + ry * Math.sin(a), isHub: false, r: rNode, halfW: ag.is_cluster ? clusterW / 2 : rNode, halfH: ag.is_cluster ? clusterH / 2 : rNode };
          spokeNodes.push(sn);
          placed.push(sn);
        });
      }

      if (!useDualRing) {
        // Tight vertical bounding box fit -> ZERO top/bottom empty whitespace
        const minTop = Math.min(...placed.map((n) => n.cy - (n.halfH || rNode)));
        const maxBot = Math.max(...placed.map((n) => n.cy + (n.halfH || rNode) + (n.ag?.is_cluster ? 18 : 16)));
        const shiftY = 10 - minTop;
        for (const n of placed) n.cy += shiftY;
        H = Math.ceil(maxBot + shiftY + 8);
      }

      const isNetVisible = (ag) =>
        ag?.is_cluster ? ag.members.some((m) => visibleIds.has(m.id)) : visibleIds.has(ag?.id);
      const isNetFocused = (ag) =>
        ag?.is_cluster
          ? selectedClusterId === ag.id || (!selectedClusterId && ag.members.some((m) => m.id === focusId))
          : !selectedClusterId && focusId === ag?.id;

      let edgesBaseSvg = '';
      let edgesHotSvg = '';
      let badgesSvg = '';
      let pulsesSvg = '';
      let outerPulseBudget = 4;
      const boxRayDist = (ux, uy, hw, hh, pad) =>
        Math.min(Math.abs(ux) > 1e-4 ? (hw + pad) / Math.abs(ux) : 1e6, Math.abs(uy) > 1e-4 ? (hh + pad) / Math.abs(uy) : 1e6);

      spokeNodes.forEach((sn, idx) => {
        const dx = sn.cx - hubNode.cx;
        const dy = sn.cy - hubNode.cy;
        const dist = Math.hypot(dx, dy) || 1;
        const ux = dx / dist;
        const uy = dy / dist;

        const hubOff = (hubNode.r || rNode) + 6;
        const spokeOff = sn.ag?.is_cluster ? boxRayDist(ux, uy, sn.halfW, sn.halfH, 5) : (sn.r || rNode) + 6;
        const p0x = hubNode.cx + ux * hubOff;
        const p0y = hubNode.cy + uy * hubOff;
        const p1x = sn.cx - ux * spokeOff;
        const p1y = sn.cy - uy * spokeOff;

        const px = -uy;
        const py = ux;
        const isOuterOrbital = useDualRing && sn.ring === 'outer';
        const bend = spokeNodes.length === 1 ? 18 : isOuterOrbital ? Math.min(10, dist * 0.06) : Math.min(13, dist * 0.11);
        const ctrlX = (p0x + p1x) / 2 + px * bend;
        const ctrlY = (p0y + p1y) / 2 + py * bend;

        const eid = `ar-net-edge-${idx}`;
        const d = `M ${p0x.toFixed(1)} ${p0y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${p1x.toFixed(1)} ${p1y.toFixed(1)}`;

        if (sn.ag.is_ghost) {
          edgesBaseSvg += `<path id="${eid}" class="g-edge is-ghost" d="${d}"/>`;
          return;
        }

        const crossRunOk = canConnectCrossRun(hubNode.ag, sn.ag, suppressGhosts);
        if ((isSoloAgent(hubNode.ag) || isSoloAgent(sn.ag)) && !crossRunOk) {
          return;
        }
        const lit = isNetVisible(hubNode.ag) && isNetVisible(sn.ag);
        const isCurrent =
          crossRunOk &&
          lit &&
          (isNetFocused(sn.ag) || (!isOuterOrbital && isNetFocused(hubNode.ag)) || (!isCancelledRun && sn.ag.status === 'running'));
        const edgeExtra = isOuterOrbital ? ' g-orbital-edge' : '';

        if (isCurrent) {
          edgesHotSvg += `<path id="${eid}" class="g-edge${edgeExtra} is-cur" d="${d}" marker-end="url(#ar-arrow-cur)"/>`;
          if (!reducedMotion && (!isOuterOrbital || outerPulseBudget-- > 0)) {
            pulsesSvg += `<circle r="2.4" fill="var(--g-edge-cur)"><animateMotion dur="1.8s" repeatCount="indefinite"><mpath href="#${eid}"/></animateMotion></circle>`;
          }
        } else {
          const arrowAttr = isOuterOrbital && outerCountForSig > 22 ? '' : ' marker-end="url(#ar-arrow-lit)"';
          edgesBaseSvg += `<path id="${eid}" class="g-edge${edgeExtra} ${lit ? 'is-lit' : 'is-dim'}" d="${d}"${arrowAttr}${isOuterOrbital && lit ? ' opacity="0.48"' : ''}/>`;
        }

        // Real exchange count pill placed cleanly on the Bezier curve midpoint (t = 0.54)
        if (isOuterOrbital && outerCountForSig > 14) return;
        const t = isOuterOrbital ? 0.72 : 0.54;
        const mt = 1 - t;
        const bx = mt * mt * p0x + 2 * mt * t * ctrlX + t * t * p1x;
        const by = mt * mt * p0y + 2 * mt * t * ctrlY + t * t * p1y;
        const exch = Math.max(1, Number(sn.ag.exchange_count || sn.ag.step_count || 1));
        const exchTxt = exch > 99 ? '99+' : String(exch);
        badgesSvg += `<g class="g-net-badge" data-g-exchange="${exch}">`;
        if (exchTxt.length >= 2) {
          const pillW = exchTxt.length >= 3 ? 25 : 21;
          badgesSvg += `<rect class="g-count-bg g-count-pill" x="${(bx - pillW / 2).toFixed(1)}" y="${(by - 8.5).toFixed(1)}" width="${pillW}" height="17" rx="8.5"/>`;
        } else {
          badgesSvg += `<circle class="g-count-bg" cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="8.5"/>`;
        }
        badgesSvg += `<text class="g-count-txt" x="${bx.toFixed(1)}" y="${(by + 3).toFixed(1)}" text-anchor="middle">${exchTxt}</text>`;
        badgesSvg += `</g>`;
      });

      // Subtle dashed amber revision loop between Jury and Champion when rounds >= 2 AND both nodes are reached
      const roundsCount = currentRunRoundsCount(snap);
      const lastJuryAgNet = buckets.jury.length > 0 ? buckets.jury[buckets.jury.length - 1] : null;
      const lastChampAgNet = buckets.champion.length > 0 ? buckets.champion[buckets.champion.length - 1] : null;
      const lastRevTargetNet = lastChampAgNet || (buckets.tracks.length > 0 ? buckets.tracks[buckets.tracks.length - 1] : null);
      const revLaneNet = lastChampAgNet ? 'champion' : 'tracks';
      if (
        roundsCount >= 2 &&
        lastJuryAgNet &&
        lastRevTargetNet &&
        visibleIds.has(lastJuryAgNet.id) &&
        visibleIds.has(lastRevTargetNet.id) &&
        canConnectCrossRun(lastJuryAgNet, lastRevTargetNet, suppressGhosts)
      ) {
        const jLastId = lastJuryAgNet.id;
        const cLastId = lastRevTargetNet.id;
        const jNode = spokeNodes.find((n) =>
          n.ag.is_cluster ? n.ag.lane === 'jury' : n.ag.id === jLastId
        );
        const cNode = spokeNodes.find((n) =>
          n.ag.is_cluster ? n.ag.lane === revLaneNet : n.ag.id === cLastId
        );
        if (jNode && cNode && jNode !== cNode) {
          const dx = cNode.cx - jNode.cx;
          const dy = cNode.cy - jNode.cy;
          const dist = Math.hypot(dx, dy) || 1;
          const ux = dx / dist;
          const uy = dy / dist;
          const jOff = jNode.ag.is_cluster ? boxRayDist(ux, uy, jNode.halfW, jNode.halfH, 5) : (jNode.r || rNode) + 5;
          const cOff = cNode.ag.is_cluster ? boxRayDist(ux, uy, cNode.halfW, cNode.halfH, 6) : (cNode.r || rNode) + 6;
          const sx = jNode.cx + ux * jOff;
          const sy = jNode.cy + uy * jOff;
          const ex = cNode.cx - ux * cOff;
          const ey = cNode.cy - uy * cOff;
          const ctrlX = (sx + ex) / 2 - uy * 24;
          const ctrlY = (sy + ey) / 2 + ux * 24;
          const dLoop = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
          edgesHotSvg += `<path id="ar-net-loop" class="g-edge is-loop" data-rounds="${roundsCount}" d="${dLoop}" marker-end="url(#ar-arrow-loop)"/>`;
          if (!reducedMotion) {
            pulsesSvg += `<circle r="2.4" fill="var(--g-loop)"><animateMotion dur="2.3s" repeatCount="indefinite"><mpath href="#ar-net-loop"/></animateMotion></circle>`;
          }
        }
      }

      let nodesSvg = '';
      for (const n of placed) {
        const ag = n.ag;
        const nr = n.r || rNode;
        const nBoxS = nr * 2;
        const nTileS = useDualRing ? Math.max(20, nBoxS - 6) : tileS;
        const nImgS = useDualRing ? Math.max(16, nTileS - 4) : imgS;
        const x = n.cx - nr;
        const y = n.cy - nr;
        const rx = n.isHub ? Math.round(nr * 0.62) : nr <= 15 ? 8 : 10;

        if (ag.is_ghost) {
          nodesSvg += `<g class="g-node is-dim">`;
          nodesSvg += `<rect class="g-ghost-box" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${nBoxS}" height="${nBoxS}" rx="${rx}"/>`;
          nodesSvg += `<circle cx="${n.cx.toFixed(1)}" cy="${n.cy.toFixed(1)}" r="2.6" fill="var(--ar-faint)"/>`;
          nodesSvg += `<text class="g-node-sub" x="${n.cx.toFixed(1)}" y="${(y + nBoxS + 12).toFixed(1)}" text-anchor="middle">Pending</text>`;
          nodesSvg += `</g>`;
          continue;
        }

        if (ag.is_cluster) {
          nodesSvg += renderMascotStackCardSvg({
            ag, x: n.cx - n.halfW, y: n.cy - n.halfH, w: n.halfW * 2, h: n.halfH * 2, rx: 11,
            shown: isNetVisible(ag), isFocus: isNetFocused(ag), isNet: true,
            dataAttrs: ` data-cx="${n.cx.toFixed(1)}" data-cy="${n.cy.toFixed(1)}" data-r="${Math.round(Math.max(n.halfW, n.halfH))}"`,
            bottomLabel: ag.shortLabel, bottomLabelX: clamp(n.cx, 34, W - 34), getMascot, isSleeping, snap,
          });
          continue;
        }

        const isNeedsUser = !isCancelledRun && Boolean(ag.needs_user);
        const isRunning = !isCancelledRun && ag.status === 'running';
        const sleeping = isCancelledRun || (typeof isSleeping === 'function' ? isSleeping(ag, snap) : !isRunning && !isNeedsUser);
        const m = getMascot(ag, sleeping);
        const shown = visibleIds.has(ag.id);
        const isFocus = !selectedClusterId && focusId === ag.id;
        const cls = [
          'g-node',
          'g-net-node',
          n.isHub ? 'is-hub' : '',
          n.ring === 'outer' ? 'is-outer' : n.ring === 'inner' ? 'is-inner' : '',
          shown ? '' : 'is-dim',
          isNeedsUser ? 'is-needs-you' : isRunning ? 'is-active' : '',
          isFocus ? 'is-focus' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const dotColor = isNeedsUser
          ? 'var(--warn)'
          : isRunning
            ? 'var(--ok)'
            : ag.status === 'error'
              ? 'var(--bad)'
              : sleeping
                ? 'var(--ar-faint)'
                : 'var(--ar-fg-2)';

        const padT = (nBoxS - nTileS) / 2;
        const padI = (nTileS - nImgS) / 2;
        const lbl = compactNodeLabel(ag, shortName);
        const lblX = clamp(n.cx, 28, W - 28);
        const lblY = y + nBoxS + 12;

        nodesSvg += `<g class="${cls}" data-g-agent="${esc(ag.id)}" data-cx="${n.cx.toFixed(1)}" data-cy="${n.cy.toFixed(1)}" data-r="${nr}" tabindex="0" role="button" aria-label="${esc(isNeedsUser ? `${ag.role}, needs your input` : ag.role)}">`;
        nodesSvg += `<title>${esc(ag.role)} · ${Number(ag.exchange_count || 1)} exchange(s) · Click to inspect</title>`;
        nodesSvg += `<rect class="g-node-box" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${nBoxS}" height="${nBoxS}" rx="${rx}"/>`;
        nodesSvg += `<rect x="${(x + padT).toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${nTileS}" height="${nTileS}" rx="${Math.max(5, rx - 3)}" fill="${esc(m?.tile || 'var(--ar-fill)')}"/>`;
        nodesSvg += `<image href="${esc(m?.src || '')}" x="${(x + padT + padI).toFixed(1)}" y="${(y + padT + padI).toFixed(1)}" width="${nImgS}" height="${nImgS}"/>`;
        nodesSvg += `<circle cx="${(x + nBoxS - 3).toFixed(1)}" cy="${(y + 3).toFixed(1)}" r="${nr <= 15 ? '2.8' : '3.2'}" fill="${dotColor}" stroke="var(--g-node-bg)" stroke-width="1.5"/>`;
        if (n.showLabel !== false) {
          nodesSvg += `<text class="g-node-lbl" x="${lblX.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle">${esc(lbl)}</text>`;
        }
        nodesSvg += `</g>`;
      }

      return {
        H,
        clusters,
        isStacked: useClusteredRing,
        layoutSig: `network:${ringLayout.mode}:${useDualRing ? (outerLabeled ? 'lbl' : 'compact') : 'base'}`,
        markup: `${buildCommonDefs()}${orbitalSvg}${edgesBaseSvg}${edgesHotSvg}${badgesSvg}${pulsesSvg}${nodesSvg}`,
      };
    }

    function render(force = false) {
      const svg = document.getElementById('arenaGraphSvg');
      if (!svg || !gState.snap) return;
      const graphPanel = document.getElementById('panel-graph');
      if (!force && graphPanel && !graphPanel.classList.contains('is-active')) {
        gState.lastKey = '';
        return;
      }
      bindControls();
      ensureResizeObserver(svg);

      const snap = gState.snap;
      let scopeInfo = scopeGraphAgents(snap, gState.scopeMode);
      if (!scopeInfo.hasMultipleRuns && gState.scopeMode === 'history') {
        gState.scopeMode = 'current';
        scopeInfo = scopeGraphAgents(snap, 'current');
      }
      syncScopeControl(scopeInfo.hasMultipleRuns, scopeInfo.scopeMode);
      const allSteps = scopeInfo.agents;
      // Progressive Swarm-style timeline: ONLY real reached (started/done) steps populate the scrubber
      // so Live is ALWAYS pinned at 100% right (e.g. 4 of 4 -> 9 of 9) with zero future scrubbing!
      const startedSteps = allSteps.filter((a) => a.status !== 'pending');
      const timelineSteps = startedSteps.length > 0 ? startedSteps : allSteps;
      const total = timelineSteps.length;
      if (total <= 1 && gState.replayIdx !== null) {
        stopPlay();
        gState.replayIdx = null;
      }
      const isLive = gState.replayIdx === null;
      const upto = isLive ? total : Math.min(Math.max(1, gState.replayIdx), Math.max(1, total));
      const applyHideInactive = Boolean(isLive && gState.hideInactive);
      const isCancelledRun = snap?.status === 'cancelled' || snap?.status === 'failed';
      const activeSteps = isCancelledRun ? [] : timelineSteps.filter((a) => a.status === 'running' || Boolean(a.needs_user));

      // Exact pixel inner width of .graph-stage (cached from ResizeObserver to avoid forced layout recalcs)
      const stage = svg.parentElement;
      let W = gState.cachedStageW;
      if (W <= 0) {
        if (stage && stage.clientWidth > 40) {
          const cs = getComputedStyle(stage);
          const padL = cs ? parseFloat(cs.paddingLeft) || 0 : 8;
          const padR = cs ? parseFloat(cs.paddingRight) || 0 : 8;
          W = Math.max(220, Math.floor(stage.clientWidth - padL - padR));
          gState.cachedStageW = W;
        } else {
          W = 680;
        }
      }

      const recoverySigCount = timelineSteps.filter(
        (a) => (a.recovered_from_stall && a.status === 'done') || (a.stalled && a.status === 'error')
      ).length;
      const needsUserSigCount = isCancelledRun ? 0 : timelineSteps.filter((a) => Boolean(a.needs_user)).length;
      const mascotSig = timelineSteps.map((a) => a.mascot_key || '').join(',');
      const sig = `${snap.run_id}|${snap.status || ''}|${snap.etag}|${currentRunRoundsCount(snap)}|${scopeInfo.scopeMode}|${scopeInfo.isSoloTurn ? 1 : 0}|${scopeInfo.hasMultipleRuns ? 1 : 0}|${upto}|${total}|${isLive}|${applyHideInactive}|${activeSteps.length}|${needsUserSigCount}|${recoverySigCount}|${mascotSig}|${gState.playing}|${gState.selectedId}|${gState.selectedClusterId}|${gState.hideInactive}|${gState.viewMode}|${W}`;
      if (!force && sig === gState.lastKey) return;
      gState.lastKey = sig;

      updateControls(timelineSteps, upto, applyHideInactive, activeSteps.length);

      const legendEl = document.getElementById('graphLegend');
      const emptyNote = document.getElementById('graphEmptyNote');
      const emptyMascot = document.getElementById('graphEmptyMascot');

      if (total === 0) {
        setGraphEmptyVisible(emptyNote, false);
        svg.classList.remove('hidden');
        if (legendEl) legendEl.classList.add('hidden');
        syncStackedLegendHint(legendEl, false);
        svg.setAttribute('viewBox', `0 0 ${W} 96`);
        svg.setAttribute('width', String(W));
        svg.setAttribute('height', '96');
        svg.style.width = `${W}px`;
        svg.style.height = '96px';
        gState.lastMarkup = '';
        gState.lastTopoSig = '';
        gState.lastClusters = null;
        svg.innerHTML = `<text x="${(W / 2).toFixed(1)}" y="52" text-anchor="middle" fill="var(--ar-muted)" font-size="13">No agents recorded.</text>`;
        renderMessageCard(null, 0, 0, { prep: [], tracks: [], groups: [], champion: [], jury: [] }, snap, scopeInfo);
        return;
      }

      if (applyHideInactive && activeSteps.length === 0) {
        svg.classList.add('hidden');
        gState.lastMarkup = '';
        gState.lastTopoSig = '';
        gState.lastClusters = null;
        svg.innerHTML = '';
        if (legendEl) legendEl.classList.add('hidden');
        syncStackedLegendHint(legendEl, false);
        if (emptyNote) {
          if (emptyMascot) {
            const sleepM =
              typeof getMascot === 'function'
                ? getMascot({ id: 'live_lead', raw_stage: 'coordinator', role: 'Orchestrator', mascot_key: 'directeur' }, true)
                : null;
            const src =
              sleepM?.src ||
              window.ARENA_MASCOTS?.directeur_sleep ||
              window.ARENA_MASCOTS?.directeur ||
              window.ARENA_MASCOTS?.repos ||
              '';
            if (src && emptyMascot.getAttribute('src') !== src) {
              emptyMascot.src = src;
            }
          }
          setGraphEmptyVisible(emptyNote, true);
        }
        renderMessageCard(null, 0, 0, { prep: [], tracks: [], groups: [], champion: [], jury: [] }, snap, scopeInfo);
        return;
      }

      const wasEmptyVisible = Boolean(emptyNote && !emptyNote.classList.contains('hidden'));
      setGraphEmptyVisible(emptyNote, false);
      const drawnSteps = applyHideInactive ? activeSteps : timelineSteps;
      const visibleIds = new Set(
        (applyHideInactive ? activeSteps : timelineSteps.slice(0, upto)).map((a) => a.id)
      );

      svg.classList.remove('hidden');
      if (wasEmptyVisible && !isReducedMotion()) {
        svg.classList.remove('is-swapping');
        void svg.offsetWidth;
        svg.classList.add('is-swapping');
      }
      if (legendEl) legendEl.classList.remove('hidden');

      let focusAg = gState.selectedId ? drawnSteps.find((a) => a.id === gState.selectedId) : null;
      if (!focusAg) {
        if (!isLive && upto > 0) {
          focusAg = timelineSteps[upto - 1] || drawnSteps[drawnSteps.length - 1];
        } else {
          const needs = isCancelledRun ? [] : drawnSteps.filter((a) => Boolean(a.needs_user));
          const running = isCancelledRun ? [] : drawnSteps.filter((a) => a.status === 'running');
          focusAg = needs.length
            ? needs[needs.length - 1]
            : running.length
              ? running[running.length - 1]
              : drawnSteps[drawnSteps.length - 1];
        }
      }
      const focusIdx = focusAg ? Math.max(1, timelineSteps.findIndex((a) => a.id === focusAg.id) + 1) : upto;
      const focusId = focusAg ? focusAg.id : null;

      const buckets = { prep: [], tracks: [], groups: [], champion: [], jury: [] };
      for (const ag of drawnSteps) buckets[laneOfAgent(ag)].push(ag);

      const reduced = isReducedMotion();
      const topoNodesSig = drawnSteps
        .map((a) => {
          const sc = String(a.detail_fr || a.summary_fr || '').match(/\b\d{2,3}\/100\b/)?.[0] || '';
          return `${a.id}:${a.role || ''}:${a.status || ''}:${a.mascot_key || ''}:${a.needs_user ? 1 : 0}:${a.exchange_count || a.step_count || 0}:${Math.round(Number(a.duration_s) || 0)}:${a.source_run_id || ''}:${a.is_historical ? 1 : 0}:${sc}`;
        })
        .join(';');
      const topoSig = `${snap.run_id}|${snap.status || ''}|${currentRunRoundsCount(snap)}|${scopeInfo.scopeMode}|${scopeInfo.isSoloTurn ? 1 : 0}|${gState.viewMode}|${applyHideInactive ? 1 : 0}|${upto}|${total}|${W}|${reduced ? 1 : 0}|${topoNodesSig}`;

      let activeClusters = gState.lastClusters;
      if (gState.lastTopoSig === topoSig && gState.lastMarkup && svg.childElementCount > 0) {
        const byId = new Map(drawnSteps.map((a) => [a.id, a]));
        const nodes = svg.querySelectorAll('.g-node');
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const aid = el.getAttribute('data-g-agent');
          if (aid) {
            const ag = byId.get(aid);
            const isFocus = !gState.selectedClusterId && focusId === aid;
            const isNeeds = !isCancelledRun && Boolean(ag?.needs_user);
            const isRunning = !isCancelledRun && ag?.status === 'running';
            el.classList.toggle('is-focus', isFocus);
            el.classList.toggle('is-active', Boolean(isRunning && !isNeeds));
            el.classList.toggle('is-needs-you', isNeeds);
            continue;
          }
          const cid = el.getAttribute('data-g-cluster');
          if (cid) {
            const cl = activeClusters?.get(cid);
            const isFocus =
              gState.selectedClusterId === cid ||
              (!gState.selectedClusterId && Boolean(cl?.members?.some((m) => m.id === focusId)));
            const hasNeeds = Number(cl?.needsUserCount || 0) > 0;
            const isRunning = Number(cl?.activeCount || 0) > 0;
            el.classList.toggle('is-focus', isFocus);
            el.classList.toggle('is-active', Boolean(isRunning && !hasNeeds));
            el.classList.toggle('is-needs-you', hasNeeds);
          }
        }
      } else {
        const result =
          gState.viewMode === 'network'
            ? renderNetworkSvg(drawnSteps, buckets, visibleIds, focusId, gState.selectedClusterId, snap, W, reduced, applyHideInactive, scopeInfo)
            : renderStepsSvg(drawnSteps, buckets, visibleIds, focusId, gState.selectedClusterId, snap, W, reduced, applyHideInactive, scopeInfo);

        activeClusters = result.clusters || null;
        gState.lastClusters = activeClusters;
        gState.lastTopoSig = topoSig;

        const nextVb = `0 0 ${W} ${result.H}`;
        if (gState.lastMarkup !== result.markup || svg.getAttribute('viewBox') !== nextVb) {
          gState.lastMarkup = result.markup;
          svg.setAttribute('viewBox', nextVb);
          svg.setAttribute('width', String(W));
          svg.setAttribute('height', String(result.H));
          svg.style.width = `${W}px`;
          svg.style.height = `${result.H}px`;
          svg.innerHTML = result.markup;
        }
        const stackedByScale = Boolean(W >= 1080 || scopeInfo?.scopeMode === 'history' || drawnSteps.length > 60);
        syncStackedLegendHint(legendEl, Boolean(result.isStacked), stackedByScale);

        const nextLayoutSig = result.layoutSig || '';
        const prevLayoutSig = gState.lastLayoutSig;
        gState.lastLayoutSig = nextLayoutSig;
        if (prevLayoutSig && nextLayoutSig && prevLayoutSig !== nextLayoutSig && prevLayoutSig.split(':')[0] === nextLayoutSig.split(':')[0] && !reduced) {
          svg.classList.remove('is-morphing');
          void svg.getBoundingClientRect();
          svg.classList.add('is-morphing');
          if (gState.morphTimer) clearTimeout(gState.morphTimer);
          gState.morphTimer = setTimeout(() => { gState.morphTimer = 0; svg.classList.remove('is-morphing'); }, 260);
        } else if (reduced) {
          svg.classList.remove('is-morphing');
        }
      }

      const selectedCluster = gState.selectedClusterId ? activeClusters?.get(gState.selectedClusterId) : null;
      if (selectedCluster) {
        renderClusterCard(selectedCluster, buckets, snap);
      } else {
        if (gState.selectedClusterId) gState.selectedClusterId = null;
        renderMessageCard(focusAg, focusIdx, total, buckets, snap, scopeInfo);
      }
    }

    return {
      update(snap) {
        const prevSnap = gState.snap;
        const runIdChanged = Boolean(prevSnap && prevSnap.run_id !== snap?.run_id);
        const newLaunchInChat = Boolean(
          prevSnap &&
            snap &&
            prevSnap.run_id === snap.run_id &&
            ((prevSnap.latest_run_id && snap.latest_run_id && prevSnap.latest_run_id !== snap.latest_run_id) ||
              (!prevSnap.jury_pending_new_run && Boolean(snap.jury_pending_new_run)) ||
              (prevSnap.current_run_jury_done !== false && snap.current_run_jury_done === false) ||
              (prevSnap.status === 'cancelled' && snap.status === 'running'))
        );
        if (runIdChanged || newLaunchInChat) {
          stopPlay();
          if (runIdChanged) gState.scopeMode = 'current';
          gState.replayIdx = null;
          gState.selectedId = null;
          gState.selectedClusterId = null;
          gState.lastKey = '';
          gState.lastLayoutSig = '';
          gState.lastMarkup = '';
          gState.lastTopoSig = '';
          gState.lastClusters = null;
          gState.lastMsgKey = '';
        }
        gState.snap = snap;
        render(false);
      },
      reset() {
        stopPlay();
        if (gState.morphTimer) { clearTimeout(gState.morphTimer); gState.morphTimer = 0; }
        if (gState.msgUpdateTimer) { clearTimeout(gState.msgUpdateTimer); gState.msgUpdateTimer = 0; }
        gState.snap = null;
        gState.scopeMode = 'current';
        gState.replayIdx = null;
        gState.selectedId = null;
        gState.selectedClusterId = null;
        gState.lastKey = '';
        gState.lastLayoutSig = '';
        gState.lastMarkup = '';
        gState.lastTopoSig = '';
        gState.lastClusters = null;
        gState.lastMsgKey = '';
        gState.msgCardMode = '';
        gState.msgCardTarget = '';
        syncScopeControl(false, 'current');
      },
      setScopeMode(val) {
        const next = val === 'history' ? 'history' : 'current';
        const changed = gState.scopeMode !== next;
        gState.scopeMode = next;
        if (changed) {
          stopPlay();
          gState.replayIdx = null;
          gState.selectedId = null;
          gState.selectedClusterId = null;
          gState.lastKey = '';
          gState.lastMsgKey = '';
        }
        const hasMulti = gState.snap ? scopeGraphAgents(gState.snap, next).hasMultipleRuns : false;
        syncScopeControl(hasMulti, hasMulti ? next : 'current');
        if (changed && gState.snap) render(true);
      },
      setHideInactive(val) {
        const next = Boolean(val);
        const changed = gState.hideInactive !== next;
        gState.hideInactive = next;
        syncHideInactiveButton();
        if (changed && gState.snap) {
          gState.selectedClusterId = null;
          render(true);
        }
      },
      setViewMode(val) {
        const next = val === 'network' ? 'network' : 'steps';
        if (gState.viewMode === next) return;
        gState.viewMode = next;
        const btnSteps = document.getElementById('gViewSteps');
        const btnNetwork = document.getElementById('gViewNetwork');
        if (btnSteps) btnSteps.setAttribute('aria-pressed', String(next === 'steps'));
        if (btnNetwork) btnNetwork.setAttribute('aria-pressed', String(next === 'network'));
        if (gState.snap) render(true);
      },
      sync() {
        if (gState.rafId) {
          cancelAnimationFrame(gState.rafId);
          gState.rafId = 0;
        }
        render(true);
      },
      resize() {
        gState.cachedStageW = 0;
        scheduleRender(true);
      },
      destroy() {
        stopPlay();
        if (gState.rafId) cancelAnimationFrame(gState.rafId);
        if (gState.morphTimer) { clearTimeout(gState.morphTimer); gState.morphTimer = 0; }
        if (gState.msgUpdateTimer) { clearTimeout(gState.msgUpdateTimer); gState.msgUpdateTimer = 0; }
        gState.lastMarkup = '';
        gState.lastTopoSig = '';
        gState.lastClusters = null;
        if (gState.ro) gState.ro.disconnect();
      },
    };
  }

  window.ArenaGraph = {
    create: createGraphController,
    laneOfAgent,
    computeStepsTrackLayout,
    computeNetworkRingLayout,
    partitionLaneForSteps,
    computePlayIntervalMs,
    canConnectCrossRun,
    scopeGraphAgents,
  };
})();
