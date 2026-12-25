/**
 * FoxSwarm - Shared Read-Only Data & Translation Engine.
 *
 * Powers BOTH:
 * - Native Antigravity Sidecar (`sidecars/foxswarm/main.mjs` -> Aux Pane + `sidecar://` pill)
 * - Native Antigravity MCP App (`mcp/foxswarm_app_server.mjs` -> Full-Screen Left Sidebar `global`)
 *
 * Reads strictly read-only from:
 * - ~/.gemini/foxswarm/runs (and legacy skills/foxswarm or max-quality-arena runs directories)
 * - ~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __coreDir = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__coreDir, '..');
const HOME_DIR = (() => {
  try {
    return homedir() || '';
  } catch {
    return '';
  }
})();
const FALLBACK_PREFS_FILE = join(tmpdir(), 'foxswarm', 'ui_prefs.json');
const EXPLICIT_PREFS_FILE = process.env.FOXSWARM_PREFS_FILE || process.env.ARENA_PREFS_FILE || '';
export const PREFS_FILE =
  EXPLICIT_PREFS_FILE ||
  (HOME_DIR ? join(HOME_DIR, '.gemini', 'foxswarm', 'ui_prefs.json') : FALLBACK_PREFS_FILE);
let _activePrefsFile = PREFS_FILE;

const VALID_GRAPH_VIEWS = new Set(['steps', 'network']);

const DEFAULT_UI_PREFS = Object.freeze({
  showSubagents: false,
  focusMode: false,
  hideInactive: false,
  graphView: 'steps',
  updatedAt: 0,
});

let _prefsCache = { k: '', val: { ...DEFAULT_UI_PREFS } };

export function getUiPrefs() {
  const targetFile = _activePrefsFile;
  const k = statKey(targetFile);
  if (!k) {
    _prefsCache = { k: '', val: { ...DEFAULT_UI_PREFS } };
    return { ...DEFAULT_UI_PREFS };
  }
  if (_prefsCache.k === k) {
    return { ..._prefsCache.val };
  }
  try {
    const raw = JSON.parse(readFileSync(targetFile, 'utf8'));
    const val = {
      showSubagents: Boolean(raw?.showSubagents),
      focusMode: Boolean(raw?.focusMode),
      hideInactive: Boolean(raw?.hideInactive),
      graphView: VALID_GRAPH_VIEWS.has(raw?.graphView) ? raw.graphView : 'steps',
      updatedAt: Number(raw?.updatedAt || 0) || Math.round(statSync(targetFile).mtimeMs),
    };
    _prefsCache = { k, val };
    return { ...val };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

function tryPersistUiPrefs(targetFile, payloadStr, next) {
  const targetDir = dirname(targetFile);
  try {
    mkdirSync(targetDir, { recursive: true });
    const tmp = `${targetFile}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, payloadStr, 'utf8');
    renameSync(tmp, targetFile);
    _activePrefsFile = targetFile;
    _prefsCache = { k: statKey(targetFile), val: next };
    return true;
  } catch {
    try {
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(targetFile, payloadStr, 'utf8');
      _activePrefsFile = targetFile;
      _prefsCache = { k: statKey(targetFile), val: next };
      return true;
    } catch {
      return false;
    }
  }
}

export function setUiPrefs(patch = {}) {
  const cur = getUiPrefs();
  const next = {
    showSubagents:
      patch.showSubagents !== undefined ? Boolean(patch.showSubagents) : cur.showSubagents,
    focusMode: patch.focusMode !== undefined ? Boolean(patch.focusMode) : cur.focusMode,
    hideInactive:
      patch.hideInactive !== undefined ? Boolean(patch.hideInactive) : cur.hideInactive,
    graphView: VALID_GRAPH_VIEWS.has(patch.graphView) ? patch.graphView : cur.graphView,
    updatedAt: Date.now(),
  };
  const payloadStr = JSON.stringify(next, null, 2);
  if (!tryPersistUiPrefs(_activePrefsFile, payloadStr, next)) {
    const canFallback = !EXPLICIT_PREFS_FILE && _activePrefsFile !== FALLBACK_PREFS_FILE;
    if (!canFallback || !tryPersistUiPrefs(FALLBACK_PREFS_FILE, payloadStr, next)) {
      _prefsCache = { k: `mem:${next.updatedAt}`, val: next };
    }
  }
  return { ...next };
}

export function resolveRunsDirs() {
  const envDir = process.env.FOXSWARM_RUNS_DIR || process.env.ARENA_RUNS_DIR;
  if (envDir) return [resolve(envDir)];
  const dirs = [join(PLUGIN_ROOT, 'skills', 'foxswarm', 'runs')];
  if (HOME_DIR) {
    dirs.unshift(join(HOME_DIR, '.gemini', 'foxswarm', 'runs'));
    dirs.push(
      join(HOME_DIR, '.gemini', 'config', 'skills', 'foxswarm', 'runs'),
      join(HOME_DIR, '.gemini', 'config', 'skills', 'max-quality-arena', 'runs')
    );
  }
  return dirs;
}

export const RUNS_DIRS = resolveRunsDirs();
export const RUNS_DIR = RUNS_DIRS.find((d) => existsSync(d)) || RUNS_DIRS[0];

export const BRAIN_DIR =
  process.env.FOXSWARM_BRAIN_DIR ||
  process.env.ARENA_BRAIN_DIR ||
  join(HOME_DIR, '.gemini', 'antigravity', 'brain');

function findRunDir(runId) {
  if (!isValidRunId(runId)) return null;
  for (const root of RUNS_DIRS) {
    const cand = join(root, runId);
    if (existsSync(cand)) return cand;
  }
  return null;
}

export const APP_DATA_DIR = resolve(BRAIN_DIR, '..');
export const ANNOTATIONS_DIR = join(APP_DATA_DIR, 'annotations');
export const SUMMARIES_DB_PATH = join(APP_DATA_DIR, 'conversation_summaries.db');

export class LruCache extends Map {
  constructor(maxEntries = 256) {
    super();
    this.maxEntries = Math.max(1, Number(maxEntries) || 256);
  }

  get(key) {
    if (!super.has(key)) return undefined;
    const val = super.get(key);
    super.delete(key);
    super.set(key, val);
    return val;
  }

  set(key, value) {
    if (super.has(key)) {
      super.delete(key);
    }
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldestKey = this.keys().next().value;
      super.delete(oldestKey);
    }
    return this;
  }
}

export const VALID_MASCOT_KEYS = Object.freeze(
  new Set([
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
  ])
);

export function sanitizeMascotKey(rawKey, fallback = 'directeur') {
  const safeFallback = VALID_MASCOT_KEYS.has(fallback) ? fallback : 'directeur';
  if (typeof rawKey !== 'string') return safeFallback;
  const trimmed = rawKey.trim();
  return VALID_MASCOT_KEYS.has(trimmed) ? trimmed : safeFallback;
}

const SQLITE_BUSY_TIMEOUT_MS = 2000;
const _convTitleCache = new LruCache(512);
const _recentChildrenDbCache = new LruCache(128);
const _convDbStatusCache = new LruCache(256);
let _sqliteModule = undefined;
let _summariesDb = null;
let _summariesDbIno = '';
let _dbStmts = new Map();

function dbFileIdentity(p) {
  try {
    const st = statSync(p);
    if (!st.isFile()) return '';
    return st.ino ? `${st.dev}:${st.ino}` : `${st.birthtimeMs}:${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function dbWalKey(p) {
  try {
    const st = statSync(p);
    if (!st.isFile()) return '';
    const mainK = `${st.mtimeMs}:${st.size}`;
    const walK = statKey(`${p}-wal`);
    const ino = st.ino ? `${st.dev}:${st.ino}` : '';
    return ino ? `${mainK}|${walK}|${ino}` : `${mainK}|${walK}`;
  } catch {
    return '';
  }
}

export function closeSummariesDb() {
  _dbStmts.clear();
  _summariesDbIno = '';
  _recentChildrenDbCache.clear();
  _convDbStatusCache.clear();
  _rootConvCache.clear();
  _convTitleCache.clear();
  if (!_summariesDb) return;
  const handle = _summariesDb;
  _summariesDb = null;
  try {
    handle.close();
  } catch {
    // ignore close error on broken handle
  }
}

function getSummariesDb() {
  if (!_sqliteModule?.DatabaseSync) return null;
  const curIdentity = dbFileIdentity(SUMMARIES_DB_PATH);
  if (!curIdentity) {
    if (_summariesDb) closeSummariesDb();
    return null;
  }
  if (_summariesDb) {
    if (_summariesDbIno === curIdentity) return _summariesDb;
    // Database file was replaced or rotated on disk: close stale handle and reopen cleanly
    closeSummariesDb();
  }
  let db = null;
  try {
    db = new _sqliteModule.DatabaseSync(SUMMARIES_DB_PATH, {
      readOnly: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    try {
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    } catch {
      // ignore if pragma is unavailable
    }
    _summariesDb = db;
    _summariesDbIno = curIdentity;
    _dbStmts.clear();
    return _summariesDb;
  } catch {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
    _summariesDb = null;
    _summariesDbIno = '';
    _dbStmts.clear();
    return null;
  }
}

function getPreparedStmt(key, sql) {
  const db = getSummariesDb();
  if (!db) return null;
  if (_dbStmts.has(key)) return _dbStmts.get(key);
  const stmt = db.prepare(sql);
  _dbStmts.set(key, stmt);
  return stmt;
}

process.once('exit', closeSummariesDb);

function decodePbtxtString(raw) {
  if (!raw) return '';
  try {
    // Decode octal UTF-8 byte escapes (\303\251 -> é) and standard escapes cleanly
    const bytes = [];
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\\' && i + 1 < raw.length) {
        const oct = raw.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(parseInt(oct, 8));
          i += 3;
          continue;
        }
        const nxt = raw[i + 1];
        if (nxt === 'n') bytes.push(10);
        else if (nxt === 'r') bytes.push(13);
        else if (nxt === 't') bytes.push(9);
        else if (nxt === '"' || nxt === '\\' || nxt === "'") bytes.push(nxt.charCodeAt(0));
        else bytes.push(nxt.charCodeAt(0));
        i += 1;
        continue;
      }
      const cp = raw.codePointAt(i);
      const ch = cp > 0xffff ? (i += 1, String.fromCodePoint(cp)) : raw[i];
      const buf = Buffer.from(ch, 'utf8');
      for (const b of buf) bytes.push(b);
    }
    return Buffer.from(bytes).toString('utf8').trim();
  } catch {
    return raw.trim();
  }
}

async function initSqliteLazy() {
  if (_sqliteModule !== undefined) return _sqliteModule;
  try {
    _sqliteModule = await import('node:sqlite');
  } catch {
    _sqliteModule = null;
  }
  return _sqliteModule;
}
export async function ensureSqliteReady() {
  return initSqliteLazy();
}
// Warm up node:sqlite asynchronously at startup so getConversationTitle stays synchronous & < 1 ms
initSqliteLazy();

/**
 * Reads the real user-visible Antigravity conversation title (`Nettoyage`, `ViralAppRadar`, etc.)
 * strictly read-only from:
 * 1. <appData>/annotations/<convId>.pbtxt (user-set title)
 * 2. <appData>/conversation_summaries.db (Antigravity auto-generated title)
 */
export function getConversationTitle(convId) {
  if (!convId || !isValidConvId(convId)) return '';

  // 1. Check user annotation .pbtxt first (instant & reflects live renames)
  const annPath = join(ANNOTATIONS_DIR, `${convId}.pbtxt`);
  const annKey = statKey(annPath);
  const dbKey = dbWalKey(SUMMARIES_DB_PATH);
  const ck = `${annKey}|${dbKey}`;
  const hit = _convTitleCache.get(convId);
  if (hit && hit.k === ck) return hit.title;

  let title = '';
  if (annKey) {
    try {
      const txt = readFileSync(annPath, 'utf8');
      const m = txt.match(/(?:^|\s)title\s*:\s*"((?:\\.|[^"\\])*)"/);
      if (m && m[1]) {
        title = stripLongDashes(decodePbtxtString(m[1]));
      }
    } catch {
      // ignore
    }
  }

  // 2. Fallback to Antigravity conversation_summaries.db (auto-generated sidebar titles)
  if (!title && dbKey) {
    try {
      const stmt = getPreparedStmt(
        'titleByConvId',
        'SELECT title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
      );
      if (stmt) {
        const row = stmt.get(convId);
        if (row && typeof row.title === 'string' && row.title.trim()) {
          title = stripLongDashes(row.title.trim());
        }
      }
    } catch {
      closeSummariesDb();
    }
  }

  _convTitleCache.set(convId, { k: ck, title });
  return title;
}

const RUN_ID_RE = /^[A-Za-z0-9_.-]{3,160}$/;
const CONV_ID_RE = /^[0-9a-f-]{8,64}$/i;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif']);
// Untrusted run artifacts strictly allow safe raster & video formats only (never active .svg)
export const SAFE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const SAFE_VIDEO_EXTS = new Set(['.mp4', '.webm']);
export const SAFE_ARTIFACT_EXTS = new Set([...SAFE_IMAGE_EXTS, ...SAFE_VIDEO_EXTS]);
const MAX_SAFE_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_SAFE_VIDEO_BYTES = 512 * 1024 * 1024;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export const MAX_JURY_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_JURY_ATTACHMENTS_PER_NOTE = 5;
export const MAX_JURY_NOTES_PER_RUN = 200;
export const MAX_JURY_ATTACHMENTS_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_CONCURRENT_JURY_UPLOADS = 2;
const MAX_JURY_NOTE_TEXT_LEN = 4000;
const MAX_JURY_NOTES_FILE_READ_BYTES = 8 * 1024 * 1024;
export const VALID_JURY_NOTE_STATUSES = Object.freeze(
  new Set(['queued', 'seen_by_jury', 'applying', 'resolved'])
);
// Safe extension allowlist for Jury attachments (images, pdf, text, audio, video; NEVER .svg/.html/.js/executables)
export const JURY_ATTACHMENT_EXT_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
});

const _liveEventsCache = new LruCache(64);
const _arenaStateCache = new LruCache(64);
const _resumeCheckpointCache = new LruCache(64);
const _juryNotesCache = new LruCache(64);
const _transcriptCache = new LruCache(512);
const _transcriptIncrementalCache = new LruCache(128); // filePath -> >256KB byte-offset cache
const _transcriptSmallCache = new LruCache(128); // filePath -> <=256KB parsed-step cache
const _transcriptStep0Cache = new LruCache(128); // filePath|headFp -> parsed step0 for truncated transcripts
const _transcriptFoldCache = new LruCache(256); // convId -> incremental fold cursor
const _snapshotCache = new LruCache(64);
const _liveChatCache = new LruCache(64);
const _continuousChatCache = new LruCache(32);
const _brainHeadCache = new LruCache(4096); // convId -> { k, meta }
const _parentRunsCache = new LruCache(256); // convId -> { k, launchTimes, launchTasks }
const _parentCancelCache = new LruCache(256); // key -> { k, result }
const _parentQueueCache = new LruCache(256); // key -> { k, queued }
const _foxswarmTriggerCache = new LruCache(512); // convId -> { k, hasTrigger }
const _latestUserTurnCache = new LruCache(256); // convId -> { k, val }
const _childInspectCache = new LruCache(512); // convId -> { tk, dbSig, expiresAt, val }
const _runMetaCache = new LruCache(512); // runDir -> { k, pCid, isPotentiallyRunning }
const _rootConvCache = new LruCache(512); // convId -> { dbKey, root }
const _isInsideDirCache = new LruCache(512); // verified isInsideDir pairs
let _brainRealpathCache = { k: '', real: '' };
const BRAIN_INDEX_RECENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
let _brainScanAt = 0;
let _brainDirKey = '';
let _brainArenaList = [];
const _brainPendingDirs = new Set();
let _runsListCache = { key: '', runs: [], runningExpiresAt: 0 };

function statKey(p) {
  try {
    const s = statSync(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

function statKeyMtime(k) {
  if (!k) return 0;
  const colon = k.indexOf(':');
  return Number(colon !== -1 ? k.slice(0, colon) : k) || 0;
}

function statKeySize(k) {
  if (!k) return 0;
  const colon = k.indexOf(':');
  return colon !== -1 ? Number(k.slice(colon + 1)) || 0 : 0;
}

function findLast(arr, pred) {
  if (!Array.isArray(arr)) return undefined;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i], i)) return arr[i];
  }
  return undefined;
}

function readHeadBytes(filePath, maxBytes = 10240) {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

function readTailBytes(filePath, maxBytes = 163840) {
  let fd = -1;
  try {
    const st = statSync(filePath);
    const size = st.size;
    const len = Math.min(size, maxBytes);
    const pos = Math.max(0, size - len);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, pos);
    const text = buf.subarray(0, n).toString('utf8');
    if (pos > 0) {
      const nl = text.indexOf('\n');
      return nl !== -1 ? text.slice(nl + 1) : '';
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Adaptive head parser for a single brain transcript.jsonl:
 * reads 10 KiB first and expands to 128 KiB only when the first JSONL newline is absent.
 */
function readBrainHeadMeta(convId, trPath, k) {
  const mtimeMs = statKeyMtime(k);
  const fileSize = statKeySize(k);
  let hit = _brainHeadCache.get(convId);
  if (
    hit &&
    hit.k !== k &&
    hit.headParsed &&
    fileSize > hit.size &&
    ((hit.meta && hit.size >= 512) || (hit.hasNewline && hit.size >= 10240) || hit.size >= 131072)
  ) {
    hit.k = k;
    hit.size = fileSize;
    if (hit.meta) hit.meta.mtimeMs = mtimeMs;
  } else if (!hit || hit.k !== k) {
    let head = readHeadBytes(trPath, 10240);
    let nlIdx = head.indexOf('\n');
    if (nlIdx === -1 && fileSize > 10240) {
      head = readHeadBytes(trPath, 131072);
      nlIdx = head.indexOf('\n');
    }
    const firstLineJson = (nlIdx !== -1 ? head.slice(0, nlIdx) : head).replace(/\r$/, '');
    const step0 = safeJsonParse(firstLineJson, null);
    const rawContent = String(step0?.content || '').replace(/^<USER_REQUEST>\s*/i, '').trim();
    const firstLine = (rawContent.split(/\r?\n/)[0] || '').trim();
    const tagMatch =
      rawContent.match(/\[ARENA_TAG\s+run=([^\s\]]+)\s+agent=([^\s\]]+)\]/i) ||
      head.match(/\[ARENA_TAG\s+run=([^\s\]]+)\s+agent=([^\s\]]+)\]/i);
    const headLowFull = head.slice(0, 10240).toLowerCase();
    const isArena =
      Boolean(tagMatch) ||
      headLowFull.includes('foxswarm') ||
      headLowFull.includes('max quality arena') ||
      headLowFull.includes('4-judge independent panel') ||
      headLowFull.includes('your assigned angle:') ||
      headLowFull.includes("you are 'juge") ||
      headLowFull.includes("you are 'judge") ||
      headLowFull.includes('lead synthesizer') ||
      headLowFull.includes('lead integrator') ||
      headLowFull.includes('grand finale synthesizer') ||
      headLowFull.includes('lead architect') ||
      headLowFull.includes('studio grounding') ||
      headLowFull.includes('# specialist:') ||
      headLowFull.includes('# parallel module builder:') ||
      headLowFull.includes('# surgical improver') ||
      headLowFull.includes('# creative & technical director') ||
      headLowFull.includes('# reference grounder:') ||
      headLowFull.includes('# engineering & proof judge') ||
      headLowFull.includes('# world benchmark judge') ||
      headLowFull.includes('# full jury judge') ||
      headLowFull.includes('role: specialist') ||
      headLowFull.includes('role: parallel module builder') ||
      headLowFull.includes('role: surgical improver') ||
      headLowFull.includes('role: creative & technical director') ||
      headLowFull.includes('role: reference grounder') ||
      headLowFull.includes('role: engineering & proof judge') ||
      headLowFull.includes('role: world benchmark judge') ||
      headLowFull.includes('role: full jury judge') ||
      headLowFull.includes('role: group synthesizer') ||
      headLowFull.includes('role: group integrator') ||
      headLowFull.includes('role: lead synthesizer') ||
      headLowFull.includes('role: lead integrator') ||
      headLowFull.includes('role: real-pixel visual a/b');

    const createdMs = step0?.created_at ? Date.parse(step0.created_at) : 0;
    const headLow = tagMatch ? headLowFull.slice(0, 2048) : headLowFull.slice(0, 6144);
    hit = {
      k,
      size: fileSize,
      hasNewline: nlIdx !== -1,
      headParsed: Boolean(step0) && (nlIdx !== -1 || fileSize > 0),
      meta: isArena
        ? {
            convId,
            tagRun: tagMatch ? tagMatch[1] : null,
            tagAgent: tagMatch ? tagMatch[2] : null,
            firstLine,
            firstLineLow: firstLine.toLowerCase(),
            headLow,
            createdMs: Number.isFinite(createdMs) ? createdMs : mtimeMs,
            mtimeMs,
          }
        : null,
    };
    _brainHeadCache.set(convId, hit);
  }
  return hit.meta || null;
}

/**
 * Lightweight RAM-cached indexer of real Arena sub-agent conversations in brain/.
 * Reads only the first 10 KiB of recent transcripts (expanding to 128 KiB only when line 0 lacks a newline).
 * Works with ZERO project file required, both live in-flight (via [ARENA_TAG]) and retroactively for v4 runs.
 */
function getArenaBrainIndex() {
  const now = Date.now();
  if (!existsSync(BRAIN_DIR)) return [];
  const brainDirKey = statKey(BRAIN_DIR);
  if (
    _brainScanAt > 0 &&
    brainDirKey &&
    brainDirKey === _brainDirKey &&
    now - _brainScanAt < 4000
  ) {
    let pendingAppeared = false;
    for (const pendingId of _brainPendingDirs) {
      const pTr = join(BRAIN_DIR, pendingId, '.system_generated', 'logs', 'transcript.jsonl');
      if (statKey(pTr)) {
        pendingAppeared = true;
        break;
      }
    }
    if (!pendingAppeared) return _brainArenaList;
  }
  const dirs = readdirSync(BRAIN_DIR, { withFileTypes: true });
  _brainScanAt = now;
  _brainDirKey = brainDirKey;
  _brainPendingDirs.clear();
  const recentCutoffMs = now - BRAIN_INDEX_RECENT_WINDOW_MS;
  const out = [];

  for (const d of dirs) {
    if (!d.isDirectory() || !isValidConvId(d.name)) continue;
    const trPath = join(BRAIN_DIR, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    const k = statKey(trPath);
    if (!k) {
      if (_brainPendingDirs.size < 32) _brainPendingDirs.add(d.name);
      continue;
    }

    const mtimeMs = statKeyMtime(k);
    if (mtimeMs > 0 && mtimeMs < recentCutoffMs) {
      const cached = _brainHeadCache.get(d.name);
      if (cached && cached.k === k && cached.meta) out.push(cached.meta);
      continue;
    }

    const meta = readBrainHeadMeta(d.name, trPath, k);
    if (meta) out.push(meta);
  }

  _brainArenaList = out;
  return out;
}

function parseRunStartMs(runId) {
  const m = String(runId || '').match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_/);
  if (!m) return 0;
  // Local timestamp in run_id
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return dt.getTime();
}

function extractTaskTokens(rawTask) {
  const stop = new Set([
    'refonte', 'complete', 'studio', 'mondial', 'qualite', 'maximale', 'video', 'avec',
    'pour', 'dans', 'sans', 'plus', 'tout', 'tous', 'cette', 'faire', 'creer', 'mode',
    'presentation', 'world', 'class', 'overhaul', 'arena', 'authoritative', 'architecture',
  ]);
  return String(rawTask || '')
    .toLowerCase()
    .replace(/[^a-z0-9à-ÿ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stop.has(w))
    .slice(0, 6);
}

function attachBrainConversationIds(runId, rawTask, agents, verdicts, runDir) {
  const agentList = Array.isArray(agents) ? agents : [];
  const mirrorVerdicts = () => {
    for (const v of verdicts || []) {
      const agMatch = findMatchingJudgeAgentForVerdict(v, agentList);
      if (agMatch) {
        if (!v.conversation_id && agMatch.conversation_id) v.conversation_id = agMatch.conversation_id;
        if (!v.ts && (agMatch.finished_at || agMatch.updated_at || agMatch.started_at)) {
          v.ts = agMatch.finished_at || agMatch.updated_at || agMatch.started_at;
        }
        if (!v.mascot_key) v.mascot_key = resolveAgentMascotKey(agMatch);
      } else if (!v.mascot_key) {
        v.mascot_key = resolveJudgeMascotKey(v, agentList);
      }
    }
  };

  // Fast path: skip brain directory scan completely when all agents already carry conversation_id
  if (agentList.length === 0 || agentList.every((ag) => Boolean(ag?.conversation_id))) {
    mirrorVerdicts();
    return;
  }

  const index = getArenaBrainIndex();
  if (!index.length) {
    mirrorVerdicts();
    return;
  }

  const byTag = new Map();
  const byConvId = new Map();
  for (const item of index) {
    byConvId.set(item.convId, item);
    if (item.tagRun === runId && item.tagAgent) {
      byTag.set(item.tagAgent, item.convId);
    }
  }

  const runStartMs = parseRunStartMs(runId);
  let runEndMs = Date.now();
  try {
    const st = statSync(join(runDir, 'arena_state.json'));
    runEndMs = st.mtimeMs + 3 * 60 * 1000;
  } catch {
    if (runStartMs) runEndMs = runStartMs + 6 * 3600 * 1000;
  }
  const taskTokens = extractTaskTokens(rawTask);

  const needsHeuristicMatch = agents.some((ag) => !ag.conversation_id && !byTag.has(ag.id));
  const inWindow = needsHeuristicMatch
    ? index.filter((item) => {
        if (item.tagRun) return item.tagRun === runId;
        if (runStartMs && (item.createdMs < runStartMs - 10 * 60 * 1000 || item.createdMs > runEndMs)) {
          return false;
        }
        if (taskTokens.length === 0) return true;
        const primary = taskTokens[0];
        if (primary && item.headLow.includes(primary)) return true;
        const hits = taskTokens.filter((tok) => item.headLow.includes(tok)).length;
        return hits >= Math.min(2, taskTokens.length);
      })
    : [];

  const used = new Set(agents.map((a) => a.conversation_id).filter(Boolean));

  const pickBest = (candidates, preferLatest = false) => {
    const avail = candidates.filter((c) => !used.has(c.convId));
    if (!avail.length) return null;
    avail.sort((a, b) => (preferLatest ? b.createdMs - a.createdMs : a.createdMs - b.createdMs));
    used.add(avail[0].convId);
    return avail[0].convId;
  };

  for (const ag of agents) {
    if (ag.conversation_id) continue;
    // 1. Exact v5.8 live tag match (100% deterministic, works even while in-flight!)
    if (byTag.has(ag.id)) {
      ag.conversation_id = byTag.get(ag.id);
      used.add(ag.conversation_id);
      continue;
    }
    if (!inWindow.length) continue;

    const r = String(ag.role || '').toLowerCase();
    let matched = null;

    if (
      r.includes('juge technique') ||
      ((r.includes('technical') || r.includes('engineering') || r.includes('proof')) && r.includes('judge'))
    ) {
      matched = pickBest(
        inWindow.filter(
          (c) =>
            c.firstLineLow.includes('juge technique') ||
            c.firstLineLow.includes('technical') ||
            c.firstLineLow.includes('engineering & proof')
        ),
        true
      );
    } else if (
      r.includes('juge qualite') ||
      r.includes('juge qualité') ||
      ((r.includes('juge') || r.includes('judge')) && (r.includes('design') || r.includes('skill')))
    ) {
      matched = pickBest(
        inWindow.filter((c) => c.firstLineLow.includes('juge qualite') || c.firstLineLow.includes('design')),
        true
      );
    } else if (r.includes('avocat du diable') || r.includes('devil') || r.includes('advocate')) {
      matched = pickBest(
        inWindow.filter((c) => c.firstLineLow.includes('avocat du diable') || c.firstLineLow.includes('devil')),
        true
      );
    } else if (r.includes('benchmark mondial') || r.includes('world benchmark') || r.includes('full jury')) {
      matched = pickBest(
        inWindow.filter(
          (c) =>
            c.firstLineLow.includes('benchmark mondial') ||
            c.firstLineLow.includes('world benchmark') ||
            c.firstLineLow.includes('full jury')
        ),
        true
      );
    } else if (r.includes('grande finale') || r.includes('fusionneur') || r.includes('synthesizer') || r.includes('champion')) {
      matched = pickBest(
        inWindow.filter((c) => c.firstLineLow.includes('grand finale') || c.firstLineLow.includes('lead synthesizer')),
        true
      );
    } else if (r.includes('architecte') || r.includes('architect') || r.includes('directeur') || r.includes('director')) {
      matched = pickBest(
        inWindow.filter((c) => c.firstLineLow.includes('lead architect') || c.firstLineLow.includes('creative & technical director')),
        false
      );
    } else if (r.includes('ancrage') || r.includes('grounding')) {
      matched = pickBest(
        inWindow.filter((c) => c.firstLineLow.includes('grounding') || c.headLow.includes('grounding specialist')),
        false
      );
    } else if (r.includes('demi-finaliste') || r.includes('semifinalist')) {
      const wm = r.match(/(\d+)/);
      const wTag = wm ? `wave ${wm[1]}` : '';
      matched = pickBest(
        inWindow.filter(
          (c) =>
            (c.firstLineLow.includes('semifinalist') || c.firstLineLow.includes('fuse the strongest')) &&
            (!wTag || c.firstLineLow.includes(wTag) || c.headLow.includes(wTag))
        ),
        false
      );
    } else if (ag.stage_id === 'v4_2_tournoi' || ag.stage_id === 's2_tournoi') {
      const cleanRole = r.replace(/^v\d+\s*·\s*/i, '').replace(/\(.*?\)/g, '').trim();
      const keyPiece = cleanRole.slice(0, 20);
      if (keyPiece.length >= 5) {
        matched = pickBest(
          inWindow.filter(
            (c) =>
              (c.firstLineLow.includes('competitor') ||
                c.firstLineLow.includes('specialist') ||
                c.firstLineLow.includes('parallel module builder')) &&
              c.firstLineLow.includes(keyPiece)
          ),
          false
        );
      }
    }

    if (matched) ag.conversation_id = matched;
  }

  // Enrich matched agents with real transcript start/finish timestamps when absent (e.g. legacy v4 runs)
  for (const ag of agents) {
    const item = ag.conversation_id ? byConvId.get(ag.conversation_id) : null;
    if (item) {
      if (!ag.started_at && item.createdMs) ag.started_at = new Date(item.createdMs).toISOString();
      if (!ag.finished_at && item.mtimeMs) ag.finished_at = new Date(item.mtimeMs).toISOString();
      if (!ag.updated_at && item.mtimeMs) ag.updated_at = new Date(item.mtimeMs).toISOString();
    }
  }

  // Mirror matched judge conversation_ids, timestamps, and canonical mascot_key onto verdicts
  mirrorVerdicts();
}

export function stripLongDashes(text) {
  if (text == null) return '';
  return String(text).replace(/\u2014/g, '-').replace(/\u2013/g, '-');
}

export function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function isValidRunId(id) {
  return typeof id === 'string' && RUN_ID_RE.test(id) && !id.includes('..');
}

export function isValidConvId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id) && !id.includes('..');
}

function isCaseInsensitivePlatform(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin';
}

function isWindowsUncPath(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return false;
  if (!p.startsWith('\\\\') && !p.startsWith('//')) return false;
  return !/^\\\\\?\\[A-Za-z]:[\\/]/.test(p);
}

function hasWindowsAdsColon(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return false;
  const afterDrive = p.replace(/^(?:\\\\\?\\)?[A-Za-z]:/, '');
  return afterDrive.includes(':');
}

function normalizePathForCompare(p, platform = process.platform) {
  if (!p || typeof p !== 'string') return '';
  const pathSep = platform === 'win32' ? '\\' : '/';
  const rootLen = parse(p).root.length;
  const cleaned =
    (p.endsWith(sep) || p.endsWith(pathSep)) && p.length > Math.max(1, rootLen)
      ? p.slice(0, -1)
      : p;
  return isCaseInsensitivePlatform(platform) ? cleaned.toLowerCase() : cleaned;
}

function sameRealPath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

function getCachedBrainRealpath(brainStatKey) {
  const k = brainStatKey ?? statKey(BRAIN_DIR);
  if (!k) {
    _brainRealpathCache = { k: '', real: '' };
    return '';
  }
  if (_brainRealpathCache.k === k && _brainRealpathCache.real) {
    return _brainRealpathCache.real;
  }
  try {
    const real = realpathSync(BRAIN_DIR);
    _brainRealpathCache = { k, real };
    return real;
  } catch {
    _brainRealpathCache = { k: '', real: '' };
    return '';
  }
}

export function isInsideDir(baseDir, candidatePath, platform = process.platform) {
  if (!baseDir || !candidatePath || typeof baseDir !== 'string' || typeof candidatePath !== 'string') {
    return false;
  }
  if (baseDir.includes('\0') || candidatePath.includes('\0')) return false;
  if (isWindowsUncPath(baseDir, platform) || isWindowsUncPath(candidatePath, platform)) return false;
  if (hasWindowsAdsColon(baseDir, platform) || hasWindowsAdsColon(candidatePath, platform)) return false;
  try {
    const isBrainBase = baseDir === BRAIN_DIR;
    const bs = statSync(baseDir);
    const brainKey = `${bs.mtimeMs}:${bs.size}`;
    const baseKey = bs.ino ? `${brainKey}:${bs.dev}:${bs.ino}` : brainKey;
    const ls = lstatSync(candidatePath);
    const isSymlink = ls.isSymbolicLink();
    const cacheKey = `${platform}|${baseDir}\0${candidatePath}`;
    const parentDir = dirname(candidatePath);
    const parentSameAsBase = parentDir === baseDir;
    let targetId = '';
    let parentKey = '';
    if (!isSymlink) {
      targetId = ls.ino ? `${ls.dev}:${ls.ino}` : `${ls.mtimeMs}:${ls.size}`;
      if (parentSameAsBase) {
        parentKey = baseKey;
      } else {
        const pls = lstatSync(parentDir);
        if (!pls.isSymbolicLink()) {
          parentKey = `${pls.mtimeMs}:${pls.size}:${pls.dev}:${pls.ino || 0}`;
        }
      }
      if (parentKey) {
        const hit = _isInsideDirCache.get(cacheKey);
        if (hit && hit.baseKey === baseKey && hit.parentKey === parentKey && hit.targetId === targetId) {
          return true;
        }
      }
    }
    const realBase = isBrainBase ? getCachedBrainRealpath(brainKey) : realpathSync(baseDir);
    if (!realBase) return false;
    const realTarget = realpathSync(candidatePath);
    const normBase = realBase.endsWith(sep) ? realBase : realBase + sep;
    const inside = isCaseInsensitivePlatform(platform)
      ? realTarget.toLowerCase().startsWith(normBase.toLowerCase())
      : realTarget.startsWith(normBase);
    if (inside && !isSymlink && targetId && parentKey) {
      _isInsideDirCache.set(cacheKey, { baseKey, parentKey, targetId });
    }
    return inside;
  } catch {
    return false;
  }
}

export function validateWorkspaceDir(candidateDir, platform = process.platform) {
  if (!candidateDir || typeof candidateDir !== 'string') return null;
  const trimmed = candidateDir.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    !isAbsolute(trimmed) ||
    isWindowsUncPath(trimmed, platform) ||
    hasWindowsAdsColon(trimmed, platform)
  ) {
    return null;
  }
  let real;
  try {
    real = realpathSync(trimmed);
    if (!statSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  if (sameRealPath(real, parse(real).root, platform)) return null;

  try {
    if (HOME_DIR) {
      const realHome = realpathSync(HOME_DIR);
      if (sameRealPath(real, realHome, platform) || isInsideDir(real, realHome, platform)) return null;
      for (const sensitive of ['.ssh', '.aws', '.gnupg', '.kube', '.docker']) {
        const sPath = join(realHome, sensitive);
        if (existsSync(sPath)) {
          const realSens = realpathSync(sPath);
          if (sameRealPath(real, realSens, platform) || isInsideDir(realSens, real, platform)) return null;
        }
      }
      const geminiDir = join(realHome, '.gemini');
      if (existsSync(geminiDir) && sameRealPath(real, realpathSync(geminiDir), platform)) return null;
    }
  } catch {
    // ignore
  }

  try {
    const realTmp = realpathSync(tmpdir());
    if (sameRealPath(real, realTmp, platform)) return null;
  } catch {
    // ignore
  }

  try {
    if (existsSync(APP_DATA_DIR) && sameRealPath(real, realpathSync(APP_DATA_DIR), platform)) return null;
  } catch {
    // ignore
  }
  try {
    if (existsSync(BRAIN_DIR)) {
      const realBrain = getCachedBrainRealpath() || realpathSync(BRAIN_DIR);
      if (sameRealPath(real, realBrain, platform) || isInsideDir(realBrain, real, platform)) return null;
    }
  } catch {
    // ignore
  }
  for (const rRoot of RUNS_DIRS) {
    try {
      if (existsSync(rRoot)) {
        const realRunsRoot = realpathSync(rRoot);
        if (sameRealPath(real, realRunsRoot, platform) || isInsideDir(realRunsRoot, real, platform)) return null;
      }
    } catch {
      // ignore
    }
  }

  const norm = normalizePathForCompare(real, platform);
  if (platform === 'win32') {
    const normWin = (v) => normalizePathForCompare(String(v || '').trim(), 'win32');
    const sysRoot = normWin(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows');
    const progFiles = normWin(process.env.ProgramFiles || 'C:\\Program Files');
    const progFilesX86 = normWin(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)');
    const progW6432 = normWin(process.env.ProgramW6432 || '');
    const progData = normWin(process.env.ProgramData || 'C:\\ProgramData');
    const winBlockedRoots = [
      sysRoot,
      'c:\\windows',
      progFiles,
      'c:\\program files',
      progFilesX86,
      'c:\\program files (x86)',
      progW6432,
      progData,
      'c:\\programdata',
    ].filter(Boolean);
    const isBlockedWinPath = (root) =>
      norm === root || norm.startsWith(`${root}\\`) || norm.startsWith(`${root}/`);
    if (winBlockedRoots.some(isBlockedWinPath)) {
      return null;
    }
  } else {
    const posixBlockedExact = new Set([
      '/etc',
      '/var',
      '/usr',
      '/bin',
      '/sbin',
      '/proc',
      '/sys',
      '/dev',
      '/opt',
      '/system',
      '/library',
      '/private',
      '/private/etc',
      '/private/var',
      '/private/tmp',
    ]);
    const posixBlockedPrefix = ['/etc/', '/proc/', '/sys/', '/dev/', '/system/', '/private/etc/'];
    if (posixBlockedExact.has(norm) || posixBlockedPrefix.some((pref) => norm.startsWith(pref))) {
      return null;
    }
  }

  return real;
}

function extractValidatedWorkspaceDir(state, events) {
  const startEv = Array.isArray(events) ? events.find((e) => e?.type === 'run_started')?.data : null;
  const rawCandidates = [
    startEv?.workspace_dir,
    state?.workspace_dir,
    state?.final_summary?.workspace_dir,
    state?.director_pack?.workspace_dir,
    startEv?.cwd,
    state?.cwd,
  ];
  for (const cand of rawCandidates) {
    const valid = validateWorkspaceDir(cand);
    if (valid) return valid;
  }
  return null;
}

function resolveRunArtifactAllowedDirs(runId, state = null, events = null, runDirOverride = null) {
  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d || typeof d !== 'string') return;
    try {
      const real = realpathSync(d);
      if (!statSync(real).isDirectory()) return;
      const key = normalizePathForCompare(real);
      if (seen.has(key)) return;
      seen.add(key);
      dirs.push(real);
    } catch {
      // ignore missing directory
    }
  };

  const resolvedRunDir = runDirOverride || (isValidRunId(runId) ? findRunDir(runId) : null);
  if (resolvedRunDir) {
    addDir(resolvedRunDir);
    const st = state ?? readArenaStateFile(resolvedRunDir) ?? {};
    const evs = events ?? readLiveEventsFile(resolvedRunDir) ?? [];
    const ws = extractValidatedWorkspaceDir(st, evs);
    if (ws) addDir(ws);
  }
  return dirs;
}

// ---------------------------------------------------------------------------
// CRISP ENGLISH REAL-TIME TOOL & ACTIVITY TRANSLATOR (ZERO EM-DASH)
// ---------------------------------------------------------------------------
const STUDIO_LABELS = {
  apps_web_ui: 'Apps & Web/Mobile UI',
  video_motion: 'Video & 60fps Motion',
  '3d_webgl': '3D, WebGL & Blender',
  games: 'Games (Godot / WebGL)',
  ai_visuals_brand: 'AI Visuals & Brand',
  code_strategy: 'Code, Security & Strategy',
  documents_research: 'Documents, Data & Research',
  general: 'General Studio',
};

const STUDIO_SHORT = {
  apps_web_ui: 'Apps & UI',
  video_motion: 'Video & Motion',
  '3d_webgl': '3D & WebGL',
  games: 'Games',
  ai_visuals_brand: 'AI Visuals',
  code_strategy: 'Code & Strategy',
  documents_research: 'Documents',
  general: 'Studio',
};

const DANGLING_WORDS = new Set([
  'de', 'du', 'des', 'd', 'le', 'la', 'les', 'l', 'un', 'une', 'et', 'ou',
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'and', 'or',
  'au', 'aux', 'en', 'dans', 'pour', 'avec', 'sur', 'par', 'vers',
  'sans', 'sous', 'chez', 'que', 'qui', 'ce', 'cet', 'cette', 'ces',
  'son', 'sa', 'ses', 'notre', 'votre', 'leur', 'leurs',
]);

export function studioLabel(sid) {
  return STUDIO_LABELS[sid] || sid || 'Studio';
}
export const studioLabelFr = studioLabel;

export function studioShortLabel(sid) {
  return STUDIO_SHORT[sid] || studioLabel(sid);
}
export const studioShortLabelFr = studioShortLabel;

export function isCancelStatus(val) {
  return /^cancell?ed$/i.test(String(val || '').trim());
}

export function isQuotaPausedStatus(val) {
  return String(val || '').trim().toLowerCase() === 'paused_quota';
}

function isTerminalFinishEvent(ev) {
  if (!ev || ev.type !== 'run_finished') return false;
  return !isQuotaPausedStatus(ev.data?.status);
}

function parseOptionalNonNegInt(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function parseValidIsoString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? trimmed : '';
}

function sanitizeQuotaReason(raw, fallback = 'Provider quota limit reached') {
  const firstLine =
    String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) || '';
  let s = stripLongDashes(firstLine)
    .replace(/\bBearer\s+[A-Za-z0-9._\-]{8,}\b/gi, 'Bearer [redacted]')
    .replace(/\bAIza[0-9A-Za-z_\-]{12,}\b/g, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}\b/g, '[redacted]');
  s = stripPathsFromSubtitle(s).replace(/\s+/g, ' ').trim();
  if (!s) s = stripLongDashes(String(fallback || 'Provider quota limit reached')).trim();
  if (s.length <= 180) return s;
  let cut = s.slice(0, 179);
  const sp = cut.lastIndexOf(' ');
  if (sp >= 96) cut = cut.slice(0, sp);
  cut = cut.replace(/[\s,;:\-(["']+$/, '').trim();
  return cut ? `${cut}…` : `${s.slice(0, 179).trim()}…`;
}

export function extractQuotaPauseInfo(state = null, events = [], runDir = '') {
  const st = state && typeof state === 'object' ? state : {};
  const evList = Array.isArray(events) ? events : [];
  const cp = runDir && typeof runDir === 'string' ? readResumeCheckpointFile(runDir) : null;

  let lastCancelIdx = -1;
  let lastQuotaPausedIdx = -1;
  let lastQuotaPausedEv = null;
  let lastQuotaPausedDetailIdx = -1;
  let lastQuotaPausedDetailEv = null;
  let lastQuotaResumedIdx = -1;
  let lastQuotaResumedEv = null;
  let lastTerminalFinishIdx = -1;

  for (let i = 0; i < evList.length; i++) {
    const ev = evList[i];
    if (!ev || typeof ev !== 'object') continue;
    const t = String(ev.type || '');
    if (/^run_cancell?ed$/i.test(t) || (t === 'run_finished' && isCancelStatus(ev.data?.status))) {
      lastCancelIdx = i;
    } else if (t === 'quota_paused') {
      lastQuotaPausedIdx = i;
      lastQuotaPausedEv = ev;
      lastQuotaPausedDetailIdx = i;
      lastQuotaPausedDetailEv = ev;
    } else if (t === 'run_finished' && isQuotaPausedStatus(ev.data?.status)) {
      lastQuotaPausedIdx = i;
      lastQuotaPausedEv = ev;
    } else if (t === 'quota_resumed') {
      lastQuotaResumedIdx = i;
      lastQuotaResumedEv = ev;
    } else if (isTerminalFinishEvent(ev)) {
      lastTerminalFinishIdx = i;
    }
  }

  if (lastCancelIdx >= 0 || isCancelStatus(st.status) || isCancelStatus(st.phase_completed)) {
    return null;
  }

  const stStatusLow = String(st.status || '').trim().toLowerCase();
  const stPhaseLow = String(st.phase_completed || '').trim().toLowerCase();
  if (
    stStatusLow === 'done' ||
    stStatusLow === 'completed' ||
    stStatusLow === 'failed' ||
    stStatusLow === 'error' ||
    stStatusLow === 'interrupted' ||
    stPhaseLow === 'done'
  ) {
    return null;
  }

  if (lastTerminalFinishIdx >= 0 && lastTerminalFinishIdx >= lastQuotaPausedIdx) {
    return null;
  }

  const resumedAfterPauseEv = lastQuotaResumedIdx >= 0 && lastQuotaResumedIdx >= lastQuotaPausedIdx;
  if (resumedAfterPauseEv) {
    const resumedMs = Date.parse(lastQuotaResumedEv?.ts || '');
    const statePausedIso =
      parseValidIsoString(st.quota_pause?.paused_at_iso) || parseValidIsoString(st.updated_at);
    const statePausedMs = statePausedIso ? Date.parse(statePausedIso) : NaN;
    const stateStrictlyNewer =
      isQuotaPausedStatus(st.status) &&
      Number.isFinite(resumedMs) &&
      Number.isFinite(statePausedMs) &&
      statePausedMs > resumedMs;
    if (!stateStrictlyNewer) {
      return null;
    }
  }

  const eventPaused =
    lastQuotaPausedIdx >= 0 &&
    lastQuotaPausedIdx > lastQuotaResumedIdx &&
    lastQuotaPausedIdx > lastTerminalFinishIdx;

  if (stStatusLow === 'running') {
    if (!eventPaused) return null;
    const evMs = Date.parse(lastQuotaPausedEv?.ts || '');
    const stMs = Date.parse(st.updated_at || '');
    if (Number.isFinite(evMs) && Number.isFinite(stMs) && stMs > evMs) {
      return null;
    }
  }

  const statePaused = isQuotaPausedStatus(st.status);
  const cpObj = cp && typeof cp === 'object' ? cp : null;
  const cpPaused = Boolean(cpObj && isQuotaPausedStatus(cpObj.status) && stStatusLow !== 'running');

  if (!statePaused && !eventPaused && !cpPaused) {
    return null;
  }

  const evData =
    eventPaused && lastQuotaPausedEv?.data && typeof lastQuotaPausedEv.data === 'object'
      ? lastQuotaPausedEv.data
      : {};
  const evQp = evData.quota_pause && typeof evData.quota_pause === 'object' ? evData.quota_pause : {};
  const hasDetailEv =
    eventPaused &&
    lastQuotaPausedDetailEv &&
    lastQuotaPausedDetailEv !== lastQuotaPausedEv &&
    lastQuotaPausedDetailIdx > lastQuotaResumedIdx &&
    lastQuotaPausedDetailIdx > lastTerminalFinishIdx;
  const detailData =
    hasDetailEv && lastQuotaPausedDetailEv.data && typeof lastQuotaPausedDetailEv.data === 'object'
      ? lastQuotaPausedDetailEv.data
      : {};
  const detailQp =
    detailData.quota_pause && typeof detailData.quota_pause === 'object' ? detailData.quota_pause : {};
  const stQp = st.quota_pause && typeof st.quota_pause === 'object' ? st.quota_pause : {};
  const cpQp = cpObj?.quota_pause && typeof cpObj.quota_pause === 'object' ? cpObj.quota_pause : {};

  const sources = eventPaused
    ? hasDetailEv
      ? [evQp, evData, detailQp, detailData, stQp, st, cpQp, cpObj || {}]
      : [evQp, evData, stQp, st, cpQp, cpObj || {}]
    : [stQp, st, cpQp, cpObj || {}];

  const pickStr = (...keys) => {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const k of keys) {
        if (typeof src[k] === 'string' && src[k].trim()) return src[k].trim();
      }
    }
    return '';
  };

  const pickInt = (...keys) => {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const k of keys) {
        const parsed = parseOptionalNonNegInt(src[k]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  };

  const pickIso = (...keys) => {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const k of keys) {
        const parsed = parseValidIsoString(src[k]);
        if (parsed) return parsed;
      }
    }
    return '';
  };

  const pickArrayLen = (key) => {
    for (const src of sources) {
      if (src && Array.isArray(src[key])) return src[key].length;
    }
    return null;
  };

  const pickBool = (key) => {
    for (const src of sources) {
      if (src && typeof src[key] === 'boolean') return src[key];
    }
    return null;
  };

  const pausedStage = stripLongDashes(pickStr('paused_stage', 'stage_id', 'stage')).slice(0, 64);
  const quotaReason = sanitizeQuotaReason(
    pickStr('quota_reason', 'reason'),
    'Provider quota limit reached'
  );
  const pausedAtIso =
    pickIso('paused_at_iso') ||
    (eventPaused ? parseValidIsoString(lastQuotaPausedEv?.ts) : '') ||
    parseValidIsoString(st.updated_at) ||
    parseValidIsoString(cpObj?.updated_at) ||
    '';
  let resumeAfterS = pickInt('resume_after_s');
  let resumeAtIso = pickIso('resume_at_iso');
  if (!resumeAtIso && pausedAtIso && resumeAfterS !== null) {
    const baseMs = Date.parse(pausedAtIso);
    if (Number.isFinite(baseMs)) {
      resumeAtIso = new Date(baseMs + resumeAfterS * 1000).toISOString();
    }
  }
  if (resumeAfterS === null && resumeAtIso && pausedAtIso) {
    const deltaMs = Date.parse(resumeAtIso) - Date.parse(pausedAtIso);
    if (Number.isFinite(deltaMs)) {
      resumeAfterS = Math.max(0, Math.round(deltaMs / 1000));
    }
  }
  const quotaWaitAttempts = pickInt('quota_wait_attempts') ?? 0;
  const completedTracksCount =
    pickInt('completed_tracks_count') ?? pickArrayLen('completed_tracks') ?? 0;
  const pendingTracksCount =
    pickInt('pending_tracks_count') ?? pickArrayLen('pending_tracks') ?? 0;
  const explicitAutoResume = pickBool('auto_resume_enabled');
  const autoResumeEnabled =
    explicitAutoResume !== null
      ? explicitAutoResume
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

function isRoundJudgedEvent(ev) {
  return Boolean(ev && (ev.type === 'round_judged' || ev.type === 'round_completed'));
}

function buildJuryState({
  currentRunReady = false,
  completedRounds = 0,
  latestRoundScore = null,
  judgesTotal = 0,
  judgesDone = 0,
} = {}) {
  const scoreNum =
    latestRoundScore !== null &&
    latestRoundScore !== undefined &&
    latestRoundScore !== '' &&
    Number.isFinite(Number(latestRoundScore))
      ? Math.round(Number(latestRoundScore))
      : null;
  const ready = Boolean(currentRunReady && scoreNum != null);
  return {
    current_run_ready: ready,
    completed_rounds: Math.max(0, Math.floor(Number(completedRounds) || 0)),
    latest_round_score: ready ? scoreNum : null,
    judges_total: Math.max(0, Math.floor(Number(judgesTotal) || 0)),
    judges_done: Math.max(0, Math.floor(Number(judgesDone) || 0)),
  };
}

/**
 * Computes the 3 Jury Option A pillar scores (Engineering, Design, Polish).
 * Independently averages real multi-judge `score_engineering`, `score_design`, and `score_polish`
 * fields whenever present, falling back per missing pillar to deterministic legacy heuristics.
 */
export function computeJuryPillars(verdicts, preflight, fallbackScore) {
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

  const scoredList = rawList.filter((v) => v.score != null && Number.isFinite(Number(v.score)));
  if (scoredList.length === 0 && fallbackScore == null && realEng == null && realDes == null && realPol == null) {
    return [
      { key: 'engineering', label: 'Engineering', score: null },
      { key: 'design', label: 'Design', score: null },
      { key: 'polish', label: 'Polish', score: null },
    ];
  }

  const avgScore = (arr, fb) =>
    arr.length > 0 ? arr.reduce((sum, v) => sum + Number(v.score || 0), 0) / arr.length : fb;
  const allAvg = avgScore(scoredList, Number(fallbackScore ?? realEng ?? realDes ?? realPol ?? 0));

  const techJudges = scoredList.filter((v) => /tech|proof|preuve|code|secur|s[eé]cur|test|complet|engineer/i.test(String(v.judge || '')));
  const designJudges = scoredList.filter((v) => /design|qualit|benchmark|world|mondial|visual|visuel|ui|skill/i.test(String(v.judge || '')));
  const finishJudges = scoredList.filter((v) => /advocate|devil|avocat|diable|audit|polish|finition/i.test(String(v.judge || '')));

  const sc = preflight?.static_checks || {};
  const staticErrs = ['json_errors', 'py_syntax_errors', 'ruff_issues', 'secret_hits'].reduce(
    (sum, k) => sum + (Array.isArray(sc[k]) ? sc[k].length : 0),
    0
  );
  const missingVis = Array.isArray(preflight?.visual_artifacts?.missing)
    ? preflight.visual_artifacts.missing.length
    : 0;
  const longDashes = Number(preflight?.disk_long_dashes?.total_count || 0);

  const blockers = scoredList.reduce((sum, v) => sum + (Array.isArray(v.blocking_issues) ? v.blocking_issues.length : 0), 0);
  const minors = scoredList.reduce((sum, v) => sum + (Array.isArray(v.minor_polish_issues) ? v.minor_polish_issues.length : 0), 0);
  const anti = scoredList.reduce((sum, v) => sum + (Array.isArray(v.anti_patterns_triggered) ? v.anti_patterns_triggered.length : 0), 0);
  const caps = scoredList.reduce((sum, v) => sum + (Array.isArray(v.caps_applied) ? v.caps_applied.length : 0), 0);

  const engScore = realEng ?? clamp(avgScore(techJudges, allAvg) - Math.min(15, staticErrs * 5));
  const desScore = realDes ?? clamp(avgScore(designJudges, allAvg) - Math.min(12, missingVis * 6));
  const distinctFinish = finishJudges.filter((v) => !designJudges.includes(v));
  const finishBase = distinctFinish.length > 0 ? avgScore(distinctFinish, allAvg) : allAvg;
  const finishPenalty = Math.min(20, blockers * 4 + Math.min(3, minors) + anti * 3 + caps * 3 + Math.min(10, longDashes * 5));
  const polScore = realPol ?? clamp(finishBase - finishPenalty);

  return [
    { key: 'engineering', label: 'Engineering', score: engScore },
    { key: 'design', label: 'Design', score: desScore },
    { key: 'polish', label: 'Polish', score: polScore },
  ];
}

function cloneSanitizedVerdict(v) {
  if (!v || typeof v !== 'object') return null;
  const judgeName = stripLongDashes(String(v.judge || 'Judge').trim() || 'Judge');
  const out = {
    ...v,
    judge: judgeName,
    mascot_key: resolveJudgeMascotKey({ ...v, judge: judgeName }),
  };
  if (typeof v.verdict === 'string') out.verdict = stripLongDashes(v.verdict);
  if (typeof v.verdict_summary === 'string') out.verdict_summary = stripLongDashes(v.verdict_summary);
  if (typeof v.verdict_fr === 'string') out.verdict_fr = stripLongDashes(v.verdict_fr);
  if (Array.isArray(v.strengths)) out.strengths = v.strengths.map((x) => stripLongDashes(String(x || '')));
  if (Array.isArray(v.points_forts_fr)) out.points_forts_fr = v.points_forts_fr.map((x) => stripLongDashes(String(x || '')));
  if (Array.isArray(v.blocking_issues)) out.blocking_issues = v.blocking_issues.map((x) => stripLongDashes(String(x || '')));
  if (Array.isArray(v.minor_polish_issues)) out.minor_polish_issues = v.minor_polish_issues.map((x) => stripLongDashes(String(x || '')));
  if (Array.isArray(v.caps_applied)) out.caps_applied = [...v.caps_applied];
  if (Array.isArray(v.anti_patterns_triggered)) {
    out.anti_patterns_triggered = v.anti_patterns_triggered.map((x) => stripLongDashes(String(x || '')));
  }
  return out;
}

function buildPreviousJuryRunEntry(snap, fallbackRunNumber = 1) {
  if (!snap || typeof snap !== 'object') return null;
  const runId = String(snap.latest_run_id || snap.run_id || '').trim();
  if (!runId) return null;

  const rawLog = Array.isArray(snap.experiment_log)
    ? snap.experiment_log.filter((r) => r && typeof r === 'object')
    : [];
  const hasSourceIds = rawLog.some((r) => Boolean(r.source_run_id));
  const scopedRounds = hasSourceIds ? rawLog.filter((r) => r.source_run_id === runId) : rawLog;

  const lastRoundWithVerdicts = [...scopedRounds]
    .reverse()
    .find((r) => Array.isArray(r?.verdicts) && r.verdicts.length > 0);
  const rawVerdicts =
    Array.isArray(snap.verdicts) && snap.verdicts.length > 0
      ? snap.verdicts
      : lastRoundWithVerdicts
        ? lastRoundWithVerdicts.verdicts
        : [];
  const verdicts = rawVerdicts.map(cloneSanitizedVerdict).filter(Boolean);

  const verdictScores = verdicts
    .map((v) => v.score)
    .filter((x) => x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x)))
    .map((x) => Number(x));
  const lastRound = scopedRounds.length > 0 ? scopedRounds[scopedRounds.length - 1] : null;

  const rawMin =
    snap.best_min_score ??
    lastRound?.min_score ??
    (verdictScores.length > 0 ? Math.min(...verdictScores) : null);
  const minScore =
    rawMin !== null && rawMin !== undefined && rawMin !== '' && Number.isFinite(Number(rawMin))
      ? Math.round(Number(rawMin))
      : null;

  const rawAvg =
    snap.best_avg_score ??
    lastRound?.avg_score ??
    (verdictScores.length > 0
      ? Math.round((verdictScores.reduce((sum, n) => sum + n, 0) / verdictScores.length) * 10) / 10
      : minScore);
  const avgScore =
    rawAvg !== null && rawAvg !== undefined && rawAvg !== '' && Number.isFinite(Number(rawAvg))
      ? Math.round(Number(rawAvg) * 10) / 10
      : null;

  if (minScore == null && verdicts.length === 0) return null;

  const targetScore =
    snap.target_score != null && Number.isFinite(Number(snap.target_score)) && Number(snap.target_score) > 0
      ? Math.round(Number(snap.target_score))
      : 93;

  const roundsCount =
    scopedRounds.length > 0
      ? scopedRounds.length
      : typeof snap.current_run_rounds === 'number' && Number.isFinite(snap.current_run_rounds) && snap.current_run_rounds > 0
        ? Math.floor(snap.current_run_rounds)
        : 1;

  const hasBlocking = verdicts.some((v) => Array.isArray(v.blocking_issues) && v.blocking_issues.length > 0);
  const approved = minScore != null && minScore >= targetScore && !hasBlocking;

  const pillarList = computeJuryPillars(verdicts, snap.preflight || null, minScore);
  const pillars = {
    engineering: pillarList.find((p) => p.key === 'engineering')?.score ?? null,
    design: pillarList.find((p) => p.key === 'design')?.score ?? null,
    polish: pillarList.find((p) => p.key === 'polish')?.score ?? null,
  };

  const goalTitle =
    snap.goal_card && !snap.goal_card.is_pending && typeof snap.goal_card.title === 'string'
      ? stripLongDashes(snap.goal_card.title).trim()
      : '';
  const title =
    (goalTitle && goalTitle !== LIVE_GOAL_THINKING_TITLE ? goalTitle : '') ||
    simplifyGoalTitle(snap.raw_task || runId, 64);

  const lastVerdictTs = [...verdicts].reverse().find((v) => v.ts)?.ts || '';
  const finishedAt =
    String(
      snap.live_bar?.updated_at ||
        lastRound?.ts ||
        lastVerdictTs ||
        snap.updated_at ||
        snap.live_bar?.started_at ||
        ''
    ).trim();

  const runNumber =
    Number.isFinite(Number(snap.run_number)) && Number(snap.run_number) > 0
      ? Math.floor(Number(snap.run_number))
      : Number.isFinite(Number(snap.run_order_map?.[runId])) && Number(snap.run_order_map[runId]) > 0
        ? Math.floor(Number(snap.run_order_map[runId]))
        : Math.max(1, Math.floor(Number(fallbackRunNumber) || 1));

  return {
    run_id: runId,
    run_number: runNumber,
    title,
    finished_at: finishedAt,
    min_score: minScore,
    avg_score: avgScore,
    target_score: targetScore,
    rounds_count: roundsCount,
    approved,
    pillars,
    verdicts,
  };
}

/**
 * Pure helper building newest-first `previous_jury_runs` entries for every run snapshot
 * with real Jury results, excluding `excludeRunId` and deduplicating by `run_id`.
 */
export function extractPreviousJuryRuns(snaps, excludeRunId = '') {
  const list = Array.isArray(snaps) ? snaps : [];
  if (list.length === 0) return [];
  const exclude = String(excludeRunId || '').trim();
  const seen = new Set();
  const out = [];

  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    if (!s || typeof s !== 'object') continue;
    const rid = String(s.latest_run_id || s.run_id || '').trim();
    if (!rid) continue;
    if (exclude && (rid === exclude || String(s.run_id || '').trim() === exclude)) continue;
    if (seen.has(rid)) continue;
    const entry = buildPreviousJuryRunEntry(s, i + 1);
    if (!entry) continue;
    seen.add(rid);
    out.push(entry);
  }
  return out;
}

function prependPreviousJuryRun(existingRuns, entry) {
  const base = Array.isArray(existingRuns)
    ? existingRuns.filter((r) => r && typeof r === 'object' && r.run_id)
    : [];
  if (!entry || !entry.run_id) return base;
  return [entry, ...base.filter((r) => r.run_id !== entry.run_id)];
}

function previousJuryRunsFingerprint(runs) {
  const arr = Array.isArray(runs) ? runs : [];
  return `${arr.length}:${arr
    .map((r) => `${r.run_id}|${r.min_score ?? ''}|${r.rounds_count || 0}|${(r.verdicts || []).length}`)
    .join(',')}`;
}

/**
 * Cleans and shortens a raw prompt/task into a crisp 1-to-2 line goal title (~64 chars max):
 * strips Windows/Unix file paths, heavy prefixes, trailing colons, and long dashes, then cuts
 * cleanly on a word boundary without leaving a dangling function word before the ellipsis.
 */
export function simplifyGoalTitle(raw, maxLen = 64) {
  let s = stripLongDashes(String(raw || ''))
    .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/\s*(?:---\s*)?\[ARENA_TAG[^\]]*\]\s*/gi, '');

  s =
    s
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) || '';

  s = s
    .replace(/^\[(?:D[ÉE]MO(?:\s+EN\s+DIRECT)?|LIVE\s+DEMO)\]\s*/i, '')
    .replace(/^AUTHORITATIVE\s+ARCHITECTURE[^:]*:\s*/i, '')
    .replace(/\/(foxswarm|max-quality-arena|goal|swarm|grill-me|plan|boost)\b\s*/gi, '')
    .replace(/\s*\((?:MAX QUALITY ARENA|FOXSWARM)[^)]*\)/gi, '')
    .replace(
      /\s*\([^()]*?(?:[A-Za-z]:\\|\\\\|file:\/\/|\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes|usr|app|src|workspace)\/)[^()]*\)/gi,
      ''
    )
    .replace(
      /(?:(?:dans\s+(?:le\s+)?|du\s+|sur\s+(?:le\s+)?|depuis\s+(?:le\s+)?|in\s+(?:the\s+)?|from\s+(?:the\s+)?)?(?:dossier|fichier|chemin|folder|directory|file|path)\s+)?[`"']?[A-Za-z]:\\[^\s`"')\]>,;]+[`"']?/gi,
      ' '
    )
    .replace(
      /(?:(?:dans\s+(?:le\s+)?|du\s+|sur\s+(?:le\s+)?|depuis\s+(?:le\s+)?|in\s+(?:the\s+)?|from\s+(?:the\s+)?)?(?:dossier|fichier|chemin|folder|directory|file|path)\s+)?(?:^|(?<=[\s(`"']))\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes|usr|app|src|workspace)\/[^\s`"')\]>,;]+[`"']?/gi,
      ' '
    )
    .replace(/\(\s*(?:dossier|fichier|chemin|folder|directory|file|path)?\s*[:,-]?\s*\)/gi, ' ')
    .replace(/\[\s*\]/g, ' ')
    .replace(/\b(?:dans\s+le\s+dossier|du\s+dossier|dossier|in\s+folder|folder)\s*(?=[,.;:)]|$)/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:;,\-|·]+|[\s:;,\-|·]+$/g, '')
    .trim();

  if (!s) return 'FoxSwarm Session';

  const letters = s.replace(/[^A-Za-zÀ-ÿ]/g, '');
  const uppers = letters.replace(/[^A-ZÀ-Þ]/g, '').length;
  if (letters.length > 10 && uppers / letters.length > 0.72) {
    s = s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  }

  const limit = Math.max(16, Number(maxLen) || 64);
  if (s.length <= limit) return s;

  let cut = s.slice(0, limit - 1);
  const sp = cut.lastIndexOf(' ');
  if (sp >= Math.floor(limit * 0.45)) cut = cut.slice(0, sp);
  cut = cut.replace(/[\s,;:\-(["']+$/, '').replace(/\s+(?:[dlmnst]|qu)['’]$/i, '');

  const words = cut.split(/\s+/).filter(Boolean);
  while (words.length > 2) {
    const tailNorm = words[words.length - 1]
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/['’]$/, '');
    if (!DANGLING_WORDS.has(tailNorm)) break;
    words.pop();
  }

  const cleaned = words.join(' ').replace(/[\s,;:\-(["'’]+$/, '');
  return cleaned ? `${cleaned}…` : `${s.slice(0, limit - 1).trim()}…`;
}

function stripPathsFromSubtitle(raw) {
  return stripLongDashes(String(raw || ''))
    .replace(/\s*\([^()]*?(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/)[^()]*\)/gi, '')
    .replace(/[`"']?[A-Za-z]:\\[^\s`"')\]>,;]+[`"']?/g, '')
    .replace(/(?:^|(?<=[\s(`"']))\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/[^\s`"')\]>,;]+[`"']?/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:;,\-|·]+|[\s:;,\-|·]+$/g, '')
    .trim();
}

const CONVERSATIONAL_OPENER_RE =
  /^(?:il\s+(?:y(?:\s+|')a\b|n'|(?:faut|faudrait|ne|me|te|se|est)\b)|y'?a\b|je\s+(?:n'|t'|(?:veux|voudrais|pense|crois|trouve|ne|suis|dois|viens|me|te|sais|vois|remarque|constate|peux|pourrais|prefere|demande)\b)|j(?:'|\s+)(?:ai|aimerais|arrive|essaie|essaye|espere|etais|avais)\b|c(?:'|\s+)est\b|ce\s+(?:n'est|serait)\b|ca\s+(?:n'|(?:ne|fait|marche|met|affiche|prend|fonctionne|donne|reste|devrait|semble|serait|veut|va)\b)|cela\s+(?:n'|(?:ne|fait|marche|met|affiche|prend|fonctionne|semble|serait)\b)|pour\s+(?:l'|d'|(?:le|la|les|ce|cette|ces|moi|nous|que|quoi)\b)|est[- ]ce\s+(?:que\b|qu')|peux[- ]tu\b|pourrais[- ]tu\b|pouvez[- ]vous\b|pouvons[- ]nous\b|tu\s+(?:peux|peut|pourrais|sais|vois|as|veux|dois)\b|t'as\b|et\s+(?:pour|aussi|si|puis|le|la|les|en|je|tu|on|ca|il)\b|en\s+fait\b|du\s+coup\b|par\s+contre\b|au\s+fait\b|dis[- ]moi\b|on\s+(?:n'|(?:peut|pourrait|dirait|a|va|doit|veut|ne)\b)|(?:un|le|ce)\s+(?:probleme|souci|bug|truc)\b|comment\s+(?:faire|ca|on|tu|je|puis|est|marche|fonctionne|corriger|avoir|savoir|verifier|se|le|la|les)\b|(?:ok|okay|d'accord|oui|non|bon|bah|ben|euh|alors|sinon|bref|voila|regarde|attends|salut|bonjour|bonsoir|coucou|merci|pourquoi|explique|mais)(?:\s|[,!?.:]|$)|i(?:'(?:ve|m|d|ll)\b|\s+(?:have|want|need|think|noticed|see|am|would|can't|cannot|don't|do\s+not|just|also|still|keep|tried|wish|wonder)\b)|there(?:'s\b|\s+(?:is|are|was|were)\b)|(?:can|could|would|will|do|did|are|should)\s+(?:you|we)\b|(?:please|pls|plz)\b|for\s+(?:the|this|that|our|my)\b|(?:why|how|what|where|when|which|who)(?:\s|'s\b|[,!?.]|$)|(?:is|are|does|do|did)\s+(?:it|this|that|there|the)\b|(?:it(?:'s\b|\s+(?:is|does|doesn't|isn't|won't|was|looks|seems|keeps)\b)|this\s+is\b|that(?:'s\b|\s+is\b))|(?:we\s+(?:have|need|should|want|can|could)\b|we'(?:re|ve)\b)|(?:a|an|the|this)\s+(?:problem|issue|bug)\b|(?:hello|hey|hi|thanks|thank\s+you|well|actually|so|also|and|but|wait|hmm|uh|let's|lets)(?:\s|[,!?.:]|$))/i;

const CONVERSATIONAL_MID_RE =
  /\b(?:il\s+y(?:\s+|')a\b|c'est\s+que\b|je\s+(?:n'|(?:ne|sais\s+pas|veux|pense|crois|trouve|vois)\b)|j'ai\s+(?:un|une|le|la|des|pas)\b|ca\s+(?:ne\b|n')|est[- ]ce\s+(?:que\b|qu')|peux[- ]tu\b|tu\s+peux\b|pourrais[- ]tu\b|there(?:'s\b|\s+(?:is|are)\s+(?:a|an|some|no)\b)|(?:can|could|would)\s+you\b|please\b|i\s+(?:don't|can't|cannot|think|noticed|have\s+an?)\b)/i;

const CONVERSATIONAL_DEICTIC_RE =
  /^(?:(?:mets?|mettre|fais|faire|applique[rz]?|active[rz]?|lance[rz]?|garde[rz]?|prends?|choisis?|implemente[rz]?|corrige[rz]?|regle[rz]?|do|apply|implement|build|ship|run|pick|choose|use|enable|fix|go\s+with)\s+(?:en\s+place\s+)?(?:(?:le|la|les|l'|ce|cet|cette|ces|the|this|that|these|those|options?|choix|lots?|points?|numeros?|num|#)\s*)*(?:(?:\d+|[a-e])(?:\s*(?:,|et|and|&|\/|\+)\s*(?:(?:le|la|les|options?|#)\s*)*(?:\d+|[a-e]))*|ca|cela|le|la|les|tout|tous|toutes|it|this|that|all|both|them|(?:probleme|souci|bug|issue|problem))(?:\s+(?:en\s+place|s'?il\s+te\s+plait|stp|svp|please|now|pls))?|(?:(?:options?|choix|lots?|points?|numeros?|num)\s+)?(?:#?\d+|[a-e])(?:\s*(?:,|et|and|&|\/|\+)\s*(?:(?:le|la|les|options?|#)\s*)*(?:#?\d+|[a-e]))*|(?:continue[rz]?|vas?[- ]y|go(?:\s+ahead)?|lance[rz]?(?:[- ]le|[- ]la|[- ]tout)?|pareil|idem|tout|les\s+deux|all(?:\s+of\s+them)?|both|proceed|keep\s+going|same|fais[- ](?:le|la|les|ca|tout)|mets?[- ](?:le|la|les|ca|tout)(?:\s+en\s+place)?))[\s.!,]*$/i;

const LIVE_GOAL_THINKING_TITLE = 'Defining goal for your request';
const LIVE_GOAL_THINKING_SUBTITLE = 'Analyzing instructions and scoping next steps...';

/** Pure deterministic detector for raw conversational chat prose (FR/EN) vs crisp goal titles. */
export function isConversationalPrompt(text) {
  if (typeof text !== 'string') return false;
  const normalized = stripLongDashes(text)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/\s*(?:---\s*)?\[ARENA_TAG[^\]]*\]\s*/gi, ' ')
    .replace(/(?:^|\s)\/(?:foxswarm|max-quality-arena|goal|swarm|grill-me|plan|boost)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  if (normalized.length > 56) return true;
  if (normalized.includes('?')) return true;
  if (/[.!]\s+[A-Za-zÀ-ÿ]{2,}/.test(normalized)) return true;

  const fold = normalized
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  return CONVERSATIONAL_OPENER_RE.test(fold) || CONVERSATIONAL_MID_RE.test(fold) || CONVERSATIONAL_DEICTIC_RE.test(fold);
}

function cleanLiveGoalCandidate(raw, maxLen = 64) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const simplified = simplifyGoalTitle(raw, maxLen);
  return simplified && simplified !== 'FoxSwarm Session' ? simplified : '';
}

function sameGoalCopy(a, b) {
  const na = stripPathsFromSubtitle(a).toLowerCase().replace(/…$/, '').trim();
  const nb = stripPathsFromSubtitle(b).toLowerCase().replace(/…$/, '').trim();
  return Boolean(na && nb && na === nb);
}

function pickDistinctSubtitle(titleText, candidates, fallback) {
  for (const cand of candidates) {
    const cleaned = stripPathsFromSubtitle(cand);
    if (cleaned && !sameGoalCopy(cleaned, titleText)) return cleaned;
  }
  return sameGoalCopy(fallback, titleText) ? 'Orchestrator active' : fallback;
}

function extractStepGoalContext(steps) {
  const norm = (Array.isArray(steps) ? steps : [])
    .map((s) => ({
      title: stripLongDashes(String(s?.title || s?.name || s?.step || '').trim()),
      status: normalizeTaskStatus(s?.status),
    }))
    .filter((s) => s.title.length > 0);
  const active =
    norm.find((s) => s.status === 'in_progress') ||
    norm.find((s) => s.status === 'pending') ||
    norm[0] ||
    null;
  const activeTitle = active ? cleanLiveGoalCandidate(active.title, 64) : '';
  const next = norm.find((s) => s !== active && (s.status === 'in_progress' || s.status === 'pending'));
  const nextClean = next ? cleanLiveGoalCandidate(next.title, 64) : '';
  return { activeTitle, nextLabel: nextClean ? `Next: ${nextClean}` : '' };
}

/** Resolves live GOAL card with 4-tier precedence: workflowGoalTitle -> focus/steps (if conversational) -> thinking/idle -> simplifyGoalTitle. */
export function resolveLiveGoalCard({
  rawTask = '',
  chatTitle = '',
  workflowGoalTitle = '',
  workflowGoalSubtitle = '',
  latestFocusFr = '',
  latestActivityFr = '',
  steps = null,
  activeSubagent = null,
  inactiveSubsCount = 0,
  effectiveRunning = false,
  isCancelled = false,
  queuedRequests = [],
} = {}) {
  const wfTitle = sanitizeGoalOverride(workflowGoalTitle, 96);
  const wfSub = sanitizeGoalOverride(workflowGoalSubtitle, 88);
  const focusClean = cleanLiveGoalCandidate(latestFocusFr, 64);
  const { activeTitle: activeStepTitle, nextLabel: nextStepLabel } = extractStepGoalContext(steps);
  const activeSubText = activeSubagent
    ? stripLongDashes(
        `${activeSubagent.role || 'Sub-agent'}: ${activeSubagent.live_action_fr || activeSubagent.detail_fr || ''}`
      ).replace(/:\s*$/, '')
    : '';
  const idleSub = stripLongDashes(
    latestActivityFr
      ? `Last action: ${latestActivityFr}`
      : inactiveSubsCount > 0
        ? `${inactiveSubsCount} inactive sub-agent${inactiveSubsCount > 1 ? 's' : ''}`
        : 'Waiting for your next request'
  );
  const resolveSub = (titleText, runCandidates, idleFallback = idleSub) => {
    if (isCancelled) return 'Cancelled by user';
    if (wfSub && !sameGoalCopy(wfSub, titleText)) return wfSub;
    if (effectiveRunning) return pickDistinctSubtitle(titleText, runCandidates, 'Live coordination');
    return pickDistinctSubtitle(titleText, [idleFallback], 'Waiting for your next request');
  };

  const conversational = isConversationalPrompt(rawTask);
  let title = '';
  let rawSub = '';
  let isPending = false;

  if (wfTitle) {
    title = wfTitle;
    rawSub = resolveSub(title, [latestFocusFr, activeSubText, latestActivityFr]);
  } else if (conversational && (focusClean || activeStepTitle)) {
    title = focusClean || activeStepTitle;
    const stepSub =
      focusClean && activeStepTitle && !sameGoalCopy(activeStepTitle, title) ? activeStepTitle : nextStepLabel;
    rawSub = resolveSub(title, [activeSubText, stepSub, latestActivityFr]);
  } else if (conversational) {
    if (effectiveRunning && !isCancelled) {
      title = LIVE_GOAL_THINKING_TITLE;
      rawSub = wfSub || LIVE_GOAL_THINKING_SUBTITLE;
      isPending = true;
    } else {
      const cleanChat =
        chatTitle && !isConversationalPrompt(chatTitle) ? cleanLiveGoalCandidate(chatTitle, 64) : '';
      title = cleanChat || 'FoxSwarm Session';
      rawSub = isCancelled ? 'Cancelled by user' : wfSub || idleSub;
    }
  } else {
    title = simplifyGoalTitle(rawTask);
    rawSub = resolveSub(title, [latestFocusFr, activeSubText, latestActivityFr]);
  }

  return {
    title,
    subtitle: stripPathsFromSubtitle(rawSub).slice(0, 88),
    queued_requests: Array.isArray(queuedRequests) ? queuedRequests : [],
    is_pending: isPending,
  };
}

export function toMentionHandle(roleOrId, stageId = '') {
  const raw = String(roleOrId || '').trim();
  const low = raw.toLowerCase();
  const st = String(stageId || '').toLowerCase();

  if (low === 'tous' || low === '@tous' || low === 'all' || low === '@all') return '@all';
  if (low === 'pistes' || low === '@pistes' || low === 'tracks' || low === '@tracks') return '@tracks';
  if (
    low === 'live_lead' ||
    low === '@chef' ||
    low === '@orchestrator' ||
    low.includes('chef d') ||
    low.includes('orchestr') ||
    low.includes('directeur') ||
    low.includes('director') ||
    low.includes('affûteur') ||
    low.includes('affuteur') ||
    low.includes('sharpen') ||
    low.includes('coordinat')
  ) {
    return '@orchestrator';
  }
  if (
    low.includes('détecteur') ||
    low.includes('detecteur') ||
    low.includes('routeur') ||
    low.includes('router') ||
    low.includes('studios') ||
    st === 's0_init' ||
    st === 'v4_0_studios'
  ) {
    return '@studios';
  }
  if (
    low.includes('ancrage') ||
    low.includes('mobbin') ||
    low.includes('référence') ||
    low.includes('reference') ||
    low.includes('ground') ||
    st === 'v4_05_refs'
  ) {
    return '@grounding';
  }
  if (
    low.includes('sélecteur') ||
    low.includes('selecteur') ||
    low.includes('selector') ||
    low.includes('visuel') ||
    low.includes('visual') ||
    low.includes('a/b')
  ) {
    return '@visual';
  }
  if (
    low.includes('fusion') ||
    low.includes('finale') ||
    low.includes('champion') ||
    low.includes('synth') ||
    st === 's3_fusion_ab' ||
    st === 'v4_3_finale'
  ) {
    return '@champion';
  }
  if (low.includes('avocat') || low.includes('diable') || low.includes('devil') || low.includes('advocate')) {
    return '@advocate';
  }
  if (low.includes('juge') || low.includes('judge') || low.includes('jury') || low.includes('benchmark') || st.includes('jury') || st === 'v4_5_audit') {
    return '@jury';
  }

  const clean = raw
    .replace(/^@+/, '')
    .replace(/^R\d+\s*·\s*/i, '')
    .replace(/^V\d+\s*·\s*/i, '')
    .replace(/\(.*?\)/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '@agent';
  const two = tokens.slice(0, 2).join('-');
  const slug = two.length <= 20 ? two : tokens[0].slice(0, 16);
  return `@${slug || 'agent'}`;
}

function sanitizeBoardBodyFr(raw, fallback = '') {
  let s = stripLongDashes(String(raw || ''))
    .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/\s*(?:---\s*)?\[ARENA_TAG[^\]]*\]\s*/gi, '')
    .replace(/^\[(?:D[ÉE]MO(?:\s+EN\s+DIRECT)?|LIVE\s+DEMO)\]\s*/i, '')
    .trim();

  if (!s || /^[\[{][\s\S]*[\]}]$/.test(s) || /^\s*\{\s*"[^"]+"\s*:/.test(s)) {
    s = stripLongDashes(String(fallback || '')).trim();
  }

  s = s
    .replace(/\{[^{}]{24,}\}/g, ' ')
    .replace(/\s*\([^()]*?(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/)[^()]*\)/gi, '')
    .replace(/[`"']?[A-Za-z]:\\[^\s`"')\]>,;]+[`"']?/g, '')
    .replace(/(?:^|(?<=[\s(`"']))\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/[^\s`"')\]>,;]+[`"']?/g, '')
    .replace(/\b(?:sous\s+le\s+)?seuil\s+\d{2,3}(?:\/100)?\s*[·:,-]?\s*/gi, '')
    .replace(/^(APPROVE|REVISE|REJECT)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/^[\s:;,\-|·]+|[\s:;,|·]+$/g, '')
    .trim();

  if (!s) s = stripLongDashes(String(fallback || 'Update shared with the squad.')).trim();
  if (s.length <= 210) return s;
  let cut = s.slice(0, 209);
  const sp = cut.lastIndexOf(' ');
  if (sp >= 120) cut = cut.slice(0, sp);
  return `${cut.replace(/[\s,;:\-]+$/, '')}…`;
}

function normalizeBoardMentions(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const t = String(raw || '').trim();
    if (!t) continue;
    const h = t.startsWith('@')
      ? `@${t
          .slice(1)
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '')
          .slice(0, 20)}`
      : toMentionHandle(t);
    if (h.length > 1 && !out.includes(h)) out.push(h);
  }
  return out;
}

function finalizeBoardPosts(rawPosts) {
  const validKinds = new Set(['brief', 'handoff', 'verdict', 'update', 'steering']);
  const indexed = [];
  for (let i = 0; i < (rawPosts || []).length; i++) {
    const p = rawPosts[i];
    if (!p || typeof p !== 'object') continue;
    const body = sanitizeBoardBodyFr(p.body_fr, '');
    if (!body) continue;
    const tsRaw = String(p.ts || '').trim();
    const tsMs = tsRaw ? Date.parse(tsRaw) : NaN;
    const authorId = String(p.author_id || 'agent').trim() || 'agent';
    const authorRole = stripLongDashes(String(p.author_role || 'Agent').trim()) || 'Agent';
    const kind = validKinds.has(p.kind) ? p.kind : 'update';
    const fallbackMascot = inferMascotKey(
      authorRole,
      p.author_stage_id || (kind === 'verdict' ? 's4_jury_vision' : ''),
      p.author_raw_stage || (kind === 'verdict' ? 'stage_3_judge' : ''),
      authorId
    );
    const mascotKey = sanitizeMascotKey(p.mascot_key, fallbackMascot);
    indexed.push({
      _idx: i,
      _tsMs: Number.isFinite(tsMs) ? tsMs : null,
      _runScope: String(p._runScope || ''),
      author_id: authorId,
      author_role: authorRole,
      author_conversation_id: p.author_conversation_id || null,
      author_status: String(p.author_status || 'done'),
      mascot_key: mascotKey,
      kind,
      mentions: normalizeBoardMentions(p.mentions),
      ts: tsRaw,
      body_fr: body,
    });
  }

  indexed.sort((a, b) => {
    if (a._tsMs != null && b._tsMs != null && a._tsMs !== b._tsMs) return a._tsMs - b._tsMs;
    return a._idx - b._idx;
  });

  const seen = new Set();
  const result = [];
  for (const item of indexed) {
    const dedupKey = `${item._runScope}|${item.author_id}|${item.kind}|${item.body_fr.slice(0, 64).toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const seq = result.length + 1;
    const idSlug = item.author_id.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 24) || 'ag';
    result.push({
      id: `bp_${seq}_${idSlug}`,
      seq,
      ts: item.ts,
      author_id: item.author_id,
      author_role: item.author_role,
      author_conversation_id: item.author_conversation_id,
      author_status: item.author_status,
      mascot_key: item.mascot_key,
      kind: item.kind,
      mentions: item.mentions,
      body_fr: item.body_fr,
    });
  }
  if (result.length > 500) {
    const trimmed = [result[0], ...result.slice(-499)];
    return trimmed.map((p, idx) => ({ ...p, seq: idx + 1 }));
  }
  return result;
}

function boardPostsFingerprint(posts) {
  const arr = Array.isArray(posts) ? posts : [];
  const last = arr[arr.length - 1];
  return `${arr.length}:${last ? `${last.id}|${last.author_status}|${last.body_fr.slice(0, 48)}` : ''}`;
}

export function translateToolCall(toolName, rawArgs = {}) {
  let args = rawArgs;
  if (typeof args === 'string') args = safeJsonParse(args, {}) || {};
  let effectiveName = String(toolName || '').trim();

  if (effectiveName === 'call_mcp_tool' && args && args.ToolName) {
    effectiveName = String(args.ToolName).replace(/^"+|"+$/g, '').trim();
    if (typeof args.Arguments === 'string') {
      const inner = safeJsonParse(args.Arguments, null);
      if (inner && typeof inner === 'object') args = { ...args, ...inner };
    } else if (args.Arguments && typeof args.Arguments === 'object') {
      args = { ...args, ...args.Arguments };
    }
  }

  const low = effectiveName.replace(/^"+|"+$/g, '').trim().toLowerCase();

  if (low === 'send_message' || low === 'post_message') {
    return { category: 'done', icon: 'check-circle', text: 'Handing off results to Orchestrator' };
  }
  if (low === 'generate_image') {
    return { category: 'visual', icon: 'image', text: 'Generating visual mockup' };
  }

  if (low.includes('search_screens') || low.includes('search_flows') || low.includes('search_sections')) {
    return { category: 'design', icon: 'layout', text: 'Searching real UI references on Mobbin' };
  }
  if (low.includes('get_design_code') || low.includes('audit_my_ui') || low.includes('compare_designs')) {
    return { category: 'design', icon: 'sparkles', text: 'Auditing layout and tokens on Mobbin' };
  }
  if (low.startsWith('60fps_')) {
    return { category: 'motion', icon: 'activity', text: 'Fetching measured 60fps spring curves' };
  }
  if (low.includes('screenshot') || low.includes('take_snapshot') || low.includes('browser_snapshot')) {
    return { category: 'visual', icon: 'camera', text: 'Capturing silent screenshot for visual QA' };
  }
  if (low.includes('lighthouse')) {
    return { category: 'audit', icon: 'gauge', text: 'Running Lighthouse performance and a11y audit' };
  }
  if (low === 'browser_close') {
    return { category: 'visual', icon: 'check', text: 'Finishing headless visual verification' };
  }
  if (low.includes('browser_navigate') || low.includes('navigate_page') || low.includes('new_page')) {
    return { category: 'visual', icon: 'globe', text: 'Opening page in headless browser' };
  }
  if (low.includes('console_messages') || low.includes('network_request')) {
    return { category: 'audit', icon: 'shield', text: 'Checking console and network logs for errors' };
  }
  if (low.includes('resolve-library-id') || low.includes('query-docs')) {
    const lib = args.libraryName || args.libraryId || '';
    return {
      category: 'docs',
      icon: 'book',
      text: lib
        ? `Checking official docs (${String(lib).slice(0, 32)})`
        : 'Checking up-to-date official docs (Context7)',
    };
  }
  if (low.includes('codegraph')) {
    return { category: 'code', icon: 'git-branch', text: 'Exploring codebase graph and dependencies' };
  }
  if (low.includes('gflow_') || low.includes('pomelli_')) {
    return { category: 'visual', icon: 'image', text: 'Generating or inspecting studio visuals' };
  }
  if (low.includes('blender') || low.includes('gemcad') || low.includes('orcaslicer') || low.includes('openscad')) {
    return { category: '3d', icon: 'box', text: 'Building or inspecting 3D model headlessly' };
  }
  if (low.includes('ffmpeg') || low === 'probe' || low === 'loudness') {
    return { category: 'video', icon: 'film', text: 'Checking video frames and loudness (-14 LUFS)' };
  }
  const cleanPathArg = (v) => String(v || '').replace(/^["'\s]+|["'\s]+$/g, '');
  if (low === 'read_file' || low === 'view_file') {
    const p = cleanPathArg(args.Path || args.path);
    const ext = extname(p).toLowerCase();
    const base = basename(p);
    if (IMAGE_EXTS.has(ext)) {
      return { category: 'visual', icon: 'eye', text: `Inspecting screenshot (${base})` };
    }
    if (base.toLowerCase() === 'skill.md') {
      const parent = basename(resolve(p, '..'));
      return { category: 'skill', icon: 'book', text: `Reading ${parent} skill playbook` };
    }
    return { category: 'code', icon: 'file', text: base ? `Reading ${base}` : 'Reading project file' };
  }
  if (low === 'edit_file' || low === 'write_file') {
    const p = cleanPathArg(args.Path || args.path);
    const base = basename(p);
    return {
      category: 'code',
      icon: 'edit',
      text: base ? `Updating ${base}` : 'Updating project files',
    };
  }
  if (low === 'run_command') {
    const cmd = String(args.CommandLine || args.command || '');
    const summary = stripLongDashes(cleanPathArg(args.toolSummary));
    const cmdLow = cmd.toLowerCase();
    if (/pytest|unittest|npm test|vitest|jest|node --test/.test(cmdLow)) {
      return { category: 'test', icon: 'check', text: 'Running automated test suite' };
    }
    if (/tsc\b|ruff\b|eslint|pyright|typecheck/.test(cmdLow)) {
      return { category: 'test', icon: 'check', text: 'Checking types and lint rules' };
    }
    if (/gitleaks/.test(cmdLow)) {
      return { category: 'audit', icon: 'shield', text: 'Scanning repository for exposed secrets' };
    }
    if (/npm run build|vite build|package:win/.test(cmdLow)) {
      return { category: 'build', icon: 'cpu', text: 'Building production bundle' };
    }
    if (/git\s/.test(cmdLow)) {
      return {
        category: 'git',
        icon: 'git-branch',
        text: summary ? summary.slice(0, 78) : 'Checking Git status and checkpoint',
      };
    }
    return {
      category: 'cmd',
      icon: 'terminal',
      text: summary ? summary.slice(0, 78) : 'Running silent local verification',
    };
  }
  if (low === 'search_web') {
    return { category: 'docs', icon: 'globe', text: 'Searching live references on the web' };
  }
  if (low === 'finish') {
    return { category: 'done', icon: 'check-circle', text: 'Submitting final structured deliverable' };
  }
  if (low === 'manage_task') {
    return { category: 'meta', icon: 'activity', text: 'Checking background workflow status' };
  }
  if (low === 'update_focus' || low === 'update_steps') {
    return { category: 'meta', icon: 'activity', text: 'Updating live task progress' };
  }
  if (low === 'ask_question' || low === 'ask_user' || low === 'ask_user_question' || low === 'request_user_input') {
    return { category: 'prompt', icon: 'help-circle', text: 'Waiting for your answer' };
  }
  if (low === 'request_approval' || low === 'request_permission' || low === 'confirm_action' || low === 'user_approval') {
    return { category: 'prompt', icon: 'shield', text: 'Awaiting your approval' };
  }

  return {
    category: 'tool',
    icon: 'wrench',
    text: `Using ${effectiveName || 'internal tool'}`,
  };
}
export const translateToolCallFr = translateToolCall;

// ---------------------------------------------------------------------------
// LOSSLESS INCREMENTAL TRANSCRIPT JSONL READER (> 256 KB BYTE-OFFSET CACHE)
// ---------------------------------------------------------------------------
export const TRANSCRIPT_INCREMENTAL_THRESHOLD_BYTES = 262144; // 256 KB
const TRANSCRIPT_HEAD_FP_BYTES = 1024;
const TRANSCRIPT_FULL_CAP_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_MAX_CACHED_STEPS = 50000;
let _transcriptEpochSeq = 0;

function readExactFd(fd, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function parseJsonlBuffer(buf, dropLeadingPartial = false) {
  let start = 0;
  if (dropLeadingPartial) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1 || firstNl + 1 >= buf.length) {
      return { steps: [], lineCount: 0, partialBytes: Buffer.alloc(0), partialLine: '', trailingLineCount: 0, trailingStep: null };
    }
    start = firstNl + 1;
  }
  const lastNl = buf.lastIndexOf(0x0a);
  const committedText = lastNl >= start ? buf.subarray(start, lastNl + 1).toString('utf8') : '';
  const tailStart = lastNl >= start ? lastNl + 1 : start;
  const partialBytes = tailStart < buf.length ? Buffer.from(buf.subarray(tailStart)) : Buffer.alloc(0);

  const steps = [];
  let lineCount = 0;
  if (committedText) {
    for (const ln of committedText.split(/\r?\n/)) {
      if (!ln) continue;
      lineCount += 1;
      const obj = safeJsonParse(ln, null);
      if (obj && typeof obj === 'object') steps.push(obj);
    }
  }
  const partialLine = partialBytes.length > 0 ? partialBytes.toString('utf8') : '';
  const trimmedTail = partialLine.replace(/\r$/, '');
  const trailingLineCount = trimmedTail.length > 0 ? 1 : 0;
  const rawTrail = trimmedTail.trim() ? safeJsonParse(trimmedTail, null) : null;
  const trailingStep = rawTrail && typeof rawTrail === 'object' ? rawTrail : null;
  return { steps, lineCount, partialBytes, partialLine, trailingLineCount, trailingStep };
}

function formatIncResult(e, mode, bytesRead, copySteps) {
  const parsedSteps = copySteps
    ? e.trailingStep ? [...e.committedSteps, e.trailingStep] : e.committedSteps.slice()
    : e.parsedSteps;
  return {
    exists: true, size: e.size, mtimeMs: e.mtimeMs, ino: e.ino, headFingerprint: e.headFingerprint,
    parsedSteps, committedSteps: e.committedSteps, trailingStep: e.trailingStep, partialLine: e.partialLine,
    lineCount: e.committedLineCount + e.trailingLineCount, truncated: e.truncated, mode, bytesRead, revision: e.revision, epochId: e.epochId || 0,
  };
}

export function getTranscriptIncrementalCacheEntry(filePath) {
  const h = _transcriptIncrementalCache.get(filePath);
  return h ? {
    size: h.size, mtimeMs: h.mtimeMs, ino: h.ino, headFingerprint: h.headFingerprint,
    parsedStepsCount: h.parsedSteps.length, partialLine: h.partialLine, truncated: h.truncated, revision: h.revision,
  } : null;
}

export function readTranscriptStepsIncremental(filePath, opts = {}) {
  const threshold = Number.isFinite(Number(opts.thresholdBytes)) && Number(opts.thresholdBytes) >= 0
    ? Math.floor(Number(opts.thresholdBytes)) : TRANSCRIPT_INCREMENTAL_THRESHOLD_BYTES;
  const fullCap = Number(opts.maxFullReadBytes) > 0 ? Math.floor(Number(opts.maxFullReadBytes)) : TRANSCRIPT_FULL_CAP_BYTES;
  const tailCap = Number(opts.tailReadBytes) > 0 ? Math.floor(Number(opts.tailReadBytes)) : TRANSCRIPT_TAIL_BYTES;
  const copySteps = opts.copySteps !== false;
  const missing = {
    exists: false, size: 0, mtimeMs: 0, ino: 0, headFingerprint: '', parsedSteps: [], committedSteps: [],
    trailingStep: null, partialLine: '', lineCount: 0, truncated: false, mode: 'missing', bytesRead: 0, revision: 0, epochId: 0,
  };
  if (!filePath || typeof filePath !== 'string') return missing;

  let st;
  try { st = statSync(filePath); } catch { _transcriptIncrementalCache.delete(filePath); _transcriptSmallCache.delete(filePath); return missing; }
  const prev = _transcriptIncrementalCache.get(filePath);
  const sameStat = Boolean(prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.ino === st.ino);
  if (sameStat && Math.abs(Date.now() - st.mtimeMs) >= 2000) return formatIncResult(prev, 'hit', 0, copySteps);
  const prevSmall = st.size <= threshold ? _transcriptSmallCache.get(filePath) : null;
  const sameSmallStat = Boolean(prevSmall && prevSmall.size === st.size && prevSmall.mtimeMs === st.mtimeMs && prevSmall.ino === st.ino);
  if (sameSmallStat && Math.abs(Date.now() - st.mtimeMs) >= 2000) return formatIncResult(prevSmall.entry, 'hit', 0, copySteps);

  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const fst = fstatSync(fd);
    const size = fst.size;
    const isLarge = size > threshold;
    const headLen = isLarge ? Math.min(size, TRANSCRIPT_HEAD_FP_BYTES) : 0;
    const headFingerprint = headLen > 0 ? createHash('sha256').update(readExactFd(fd, 0, headLen)).digest('hex').slice(0, 16) : '';
    if (sameStat && isLarge && size === prev.size && fst.mtimeMs === prev.mtimeMs && fst.ino === prev.ino && headFingerprint === prev.headFingerprint) {
      return formatIncResult(prev, 'hit', 0, copySteps);
    }

    const delta = prev ? size - prev.size : -1;
    const sameIno = !prev || prev.ino === 0 || fst.ino === 0 || fst.ino === prev.ino;
    let isInc = Boolean(isLarge && prev && sameIno && delta > 0 && delta <= fullCap && prev.headFingerprint && prev.headFingerprint === headFingerprint);
    let deltaBuf = null;
    if (isInc) {
      deltaBuf = readExactFd(fd, prev.size, delta);
      if (deltaBuf.length !== delta) isInc = false;
    }
    let committedSteps, committedLineCount, parsed, truncated, revision, epochId, bytesRead;
    let smallContentHash = '';
    if (isInc) {
      const combined = prev.partialBytes.length > 0 ? Buffer.concat([prev.partialBytes, deltaBuf]) : deltaBuf;
      parsed = parseJsonlBuffer(combined, false);
      committedSteps = prev.committedSteps;
      for (let i = 0; i < parsed.steps.length; i++) committedSteps.push(parsed.steps[i]);
      committedLineCount = prev.committedLineCount + parsed.lineCount;
      truncated = prev.truncated;
      revision = prev.revision;
      epochId = prev.epochId || ++_transcriptEpochSeq;
      bytesRead = headLen + deltaBuf.length;
    } else {
      truncated = size > fullCap;
      const readLen = truncated ? Math.min(size, tailCap) : size;
      const readPos = truncated ? Math.max(0, size - readLen) : 0;
      const buf = readExactFd(fd, readPos, readLen);
      if (!isLarge) {
        smallContentHash = createHash('sha1').update(buf).digest('hex');
        if (prevSmall && prevSmall.contentHash === smallContentHash && prevSmall.size === size && prevSmall.ino === fst.ino) {
          prevSmall.mtimeMs = fst.mtimeMs;
          prevSmall.entry.mtimeMs = fst.mtimeMs;
          return formatIncResult(prevSmall.entry, 'hit', 0, copySteps);
        }
      }
      parsed = parseJsonlBuffer(buf, readPos > 0);
      committedSteps = parsed.steps;
      committedLineCount = parsed.lineCount;
      revision = isLarge ? (prev ? prev.revision : 0) + 1 : 0;
      epochId = isLarge ? ++_transcriptEpochSeq : 0;
      bytesRead = buf.length;
    }
    if (committedSteps.length > TRANSCRIPT_MAX_CACHED_STEPS) {
      committedSteps.splice(0, committedSteps.length - TRANSCRIPT_MAX_CACHED_STEPS);
      truncated = true;
      if (isInc) { revision += 1; epochId = ++_transcriptEpochSeq; }
    }
    const entry = {
      size, mtimeMs: fst.mtimeMs, ino: fst.ino, headFingerprint, committedSteps, committedLineCount,
      partialBytes: parsed.partialBytes, partialLine: parsed.partialLine, trailingStep: parsed.trailingStep,
      trailingLineCount: parsed.trailingLineCount,
      parsedSteps: parsed.trailingStep ? [...committedSteps, parsed.trailingStep] : committedSteps,
      truncated, revision, epochId,
    };
    if (isLarge) {
      _transcriptIncrementalCache.set(filePath, entry);
      _transcriptSmallCache.delete(filePath);
    } else {
      _transcriptIncrementalCache.delete(filePath);
      _transcriptSmallCache.set(filePath, { size, mtimeMs: fst.mtimeMs, ino: fst.ino, contentHash: smallContentHash, entry });
    }
    return formatIncResult(entry, isInc ? 'incremental' : 'full', bytesRead, copySteps);
  } catch {
    _transcriptIncrementalCache.delete(filePath);
    _transcriptSmallCache.delete(filePath);
    return missing;
  } finally {
    if (fd !== -1) { try { closeSync(fd); } catch {} }
  }
}

// ---------------------------------------------------------------------------
// REAL AGENT TRANSCRIPT PARSER (brain/<convId>/.system_generated/logs/transcript.jsonl)
// ---------------------------------------------------------------------------
export function readAgentTranscript(convId, maxEvents = 80) {
  const rawLimit = Number(maxEvents);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.min(120, Math.floor(rawLimit))) : 80;
  const sliceEvents = (arr) => (limit === 0 ? [] : arr.slice(-limit));

  if (!isValidConvId(convId)) {
    return {
      exists: false,
      convId,
      events: [],
      currentActivity: null,
      stepCount: 0,
      needs_user: false,
      needs_user_reason: '',
      turnEnded: true,
    };
  }
  const transcriptPath = join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const tk = statKey(transcriptPath);
  if (!tk || !isInsideDir(BRAIN_DIR, transcriptPath)) {
    return {
      exists: false,
      convId,
      events: [],
      currentActivity: null,
      stepCount: 0,
      needs_user: false,
      needs_user_reason: '',
      turnEnded: true,
    };
  }
  const fileSize = statKeySize(tk);
  const fileMtime = statKeyMtime(tk);
  const tHit = _transcriptCache.get(convId);
  const recentLarge = fileSize > TRANSCRIPT_INCREMENTAL_THRESHOLD_BYTES && Math.abs(Date.now() - fileMtime) < 2000;
  if (tHit && tHit.k === tk && !recentLarge) {
    return { ...tHit.val, events: sliceEvents(tHit.val.events) };
  }

  const inc = readTranscriptStepsIncremental(transcriptPath, { copySteps: false });
  if (!inc.exists) {
    _transcriptCache.delete(convId);
    _transcriptFoldCache.delete(convId);
    return { exists: false, convId, events: [], currentActivity: null, stepCount: 0, needs_user: false, needs_user_reason: '', turnEnded: true };
  }
  if (tHit && inc.mode === 'hit' && tHit.k === `${inc.mtimeMs}:${inc.size}` && tHit.ino === inc.ino) {
    return { ...tHit.val, events: sliceEvents(tHit.val.events) };
  }

  const prevFold = _transcriptFoldCache.get(convId);
  const resumeFold = Boolean(inc.revision > 0 && inc.epochId > 0 && prevFold && prevFold.filePath === transcriptPath && prevFold.revision === inc.revision && prevFold.epochId === inc.epochId && prevFold.foldedCount <= inc.committedSteps.length);
  let events = resumeFold ? prevFold.events : [];
  let rawStepsTail = resumeFold ? prevFold.rawStepsTail : [];
  let latestActivity = resumeFold ? prevFold.latestActivity : null;
  let lastModel = resumeFold ? prevFold.lastModel : '';
  let lastStatus = resumeFold ? prevFold.lastStatus : 'DONE';
  let finalAnswer = resumeFold ? prevFold.finalAnswer : '';
  const pendingCommitted = resumeFold && prevFold.foldedCount > 0 ? inc.committedSteps.slice(prevFold.foldedCount) : inc.committedSteps;
  const stepQueue = inc.trailingStep ? [...pendingCommitted, null, inc.trailingStep] : pendingCommitted;
  const saveFold = () => {
    if (inc.revision > 0) {
      _transcriptFoldCache.set(convId, { filePath: transcriptPath, revision: inc.revision, epochId: inc.epochId, foldedCount: inc.committedSteps.length, events, rawStepsTail, latestActivity, lastModel, lastStatus, finalAnswer });
    } else {
      _transcriptFoldCache.delete(convId);
    }
  };

  for (const step of stepQueue) {
    if (step === null) { saveFold(); events = events.slice(); rawStepsTail = rawStepsTail.slice(); continue; }
    if (!step || typeof step !== 'object') continue;
    rawStepsTail.push(step);
    if (rawStepsTail.length > 160) rawStepsTail.splice(0, rawStepsTail.length - 80);
    if (step.model) lastModel = step.model;
    if (step.status) lastStatus = step.status;
    const ts = step.created_at || '';

    if (step.type === 'USER_INPUT' && step.content) {
      const cleaned = stripLongDashes(String(step.content).replace(/<\/?USER_REQUEST>/g, '').trim());
      events.push({
        kind: 'brief',
        ts,
        title: 'Brief received by agent',
        text: cleaned.slice(0, 650),
        fullText: cleaned.slice(0, 3500),
      });
      if (events.length > 240) events.splice(0, events.length - 120);
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (step.thinking && typeof step.thinking === 'string') {
        const firstLine = stripLongDashes(step.thinking.trim().split(/\r?\n/)[0] || '').slice(0, 220);
        if (firstLine) {
          latestActivity = {
            category: 'thinking',
            icon: 'brain',
            text: `Thinking: ${firstLine.slice(0, 110)}`,
            ts,
          };
          events.push({
            kind: 'thinking',
            ts,
            title: 'Internal reasoning',
            text: stripLongDashes(step.thinking.trim()).slice(0, 420),
          });
        }
      }

      if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
        for (const tc of step.tool_calls) {
          const translated = translateToolCall(tc.name, tc.args);
          latestActivity = { ...translated, ts, rawTool: tc.name };
          const argPreview = tc.args ? stripLongDashes(JSON.stringify(tc.args)).slice(0, 260) : '';
          events.push({
            kind: 'tool',
            ts,
            category: translated.category,
            icon: translated.icon,
            title: translated.text,
            rawTool: tc.name,
            detail: argPreview,
          });
          if (tc.name === 'finish' && tc.args) {
            finalAnswer = stripLongDashes(
              typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args, null, 2)
            ).slice(0, 4000);
          }
        }
      }

      if (step.content && typeof step.content === 'string' && step.content.trim()) {
        const txt = stripLongDashes(step.content.trim());
        finalAnswer = txt.slice(0, 4000);
        events.push({
          kind: 'message',
          ts,
          title: 'Agent response',
          text: txt.slice(0, 900),
          fullText: txt.slice(0, 4000),
        });
      }
      if (events.length > 240) events.splice(0, events.length - 120);
      continue;
    }

    if (step.type === 'GENERIC' && step.content) {
      const snippet = stripLongDashes(String(step.content).trim());
      const isErr = step.status === 'ERROR' || /error|traceback|failed|exception/i.test(snippet.slice(0, 220));
      events.push({
        kind: isErr ? 'tool_error' : 'tool_result',
        ts,
        title: isErr ? 'Tool error returned' : 'Tool result received',
        text: snippet.slice(0, 320),
        status: step.status || 'DONE',
      });
      if (events.length > 240) events.splice(0, events.length - 120);
    }
  }

  const tailSteps = rawStepsTail.length > 80 ? rawStepsTail.slice(-80) : rawStepsTail;
  const turnEnded = transcriptTurnEnded(tailSteps);
  const transcriptStatusForNeeds = classifyNeedsUserStatus(lastStatus)
    ? lastStatus
    : isCancelStatus(lastStatus)
      ? 'cancelled'
      : turnEnded
        ? 'done'
        : 'running';
  const trNeeds = detectAgentNeedsUser(tailSteps, transcriptStatusForNeeds, latestActivity?.text || '');
  const lastStepIndex = Number(tailSteps[tailSteps.length - 1]?.step_index || 0);

  const fullParsed = {
    exists: true,
    source: 'transcript_jsonl',
    convId,
    model: lastModel,
    lastStatus,
    turnEnded,
    needs_user: trNeeds.needs_user,
    needs_user_reason: trNeeds.needs_user_reason,
    stepCount: inc.truncated && lastStepIndex > inc.lineCount ? lastStepIndex : inc.lineCount,
    currentActivity: latestActivity,
    finalAnswer,
    events: events.slice(-120),
  };
  if (!inc.trailingStep) saveFold();
  _transcriptCache.set(convId, { k: `${inc.mtimeMs}:${inc.size}`, ino: inc.ino, val: fullParsed });
  return { ...fullParsed, events: sliceEvents(fullParsed.events) };
}

// ---------------------------------------------------------------------------
// FAST MTIME+SIZE IN-MEMORY CACHES (ZERO REDUNDANT DISK PARSING -> < 1 MS)
// ---------------------------------------------------------------------------
const MAX_LIVE_EVENTS_READ_BYTES = 16 * 1024 * 1024;
const MAX_ARENA_STATE_READ_BYTES = 32 * 1024 * 1024;

function readLiveEventsFile(runDir) {
  const p = join(runDir, 'live_events.jsonl');
  const k = statKey(p);
  if (!k) {
    _liveEventsCache.delete(p);
    return [];
  }
  const hit = _liveEventsCache.get(p);
  if (hit && hit.k === k) return hit.val;
  try {
    const size = statKeySize(k);
    const raw =
      size > MAX_LIVE_EVENTS_READ_BYTES
        ? `${readHeadBytes(p, 65536)}\n${readTailBytes(p, 8 * 1024 * 1024)}`
        : readFileSync(p, 'utf8');
    const out = [];
    for (const ln of raw.split(/\r?\n/)) {
      if (!ln.trim()) continue;
      const obj = safeJsonParse(ln);
      if (obj) out.push(obj);
    }
    _liveEventsCache.set(p, { k, val: out });
    return out;
  } catch {
    return [];
  }
}

function readArenaStateFile(runDir) {
  const p = join(runDir, 'arena_state.json');
  const k = statKey(p);
  if (!k) {
    _arenaStateCache.delete(p);
    return null;
  }
  const hit = _arenaStateCache.get(p);
  if (hit && hit.k === k) return hit.val;
  try {
    if (statKeySize(k) > MAX_ARENA_STATE_READ_BYTES) return null;
    const val = safeJsonParse(readFileSync(p, 'utf8'), null);
    _arenaStateCache.set(p, { k, val });
    return val;
  } catch {
    return null;
  }
}

function readResumeCheckpointFile(runDir) {
  if (!runDir || typeof runDir !== 'string') return null;
  const p = join(runDir, 'resume_checkpoint.json');
  const k = statKey(p);
  if (!k) {
    _resumeCheckpointCache.delete(p);
    return null;
  }
  const hit = _resumeCheckpointCache.get(p);
  if (hit && hit.k === k) return hit.val;
  try {
    if (statKeySize(k) > MAX_ARENA_STATE_READ_BYTES) return null;
    const val = safeJsonParse(readFileSync(p, 'utf8'), null);
    _resumeCheckpointCache.set(p, { k, val });
    return val;
  } catch {
    return null;
  }
}

function extractReadableTask(runId, startEv, state, latestPtr) {
  const firstLine = (s) =>
    stripLongDashes(String(s || ''))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 8) || '';

  const candidates = [
    startEv?.raw_task,
    state?.sharpened_pack?.sharpened_task,
    state?.director_pack?.sharpened_task,
    state?.prompt_pack?.raw_task,
    state?.prompt_pack?.sharpened_task,
    state?.architect_plan?.refined_brief,
    latestPtr?.run_id === runId ? latestPtr.raw_task : '',
  ];
  for (const c of candidates) {
    const clean = firstLine(c);
    if (clean) return clean.slice(0, 180);
  }
  return runId.replace(/^\d{8}_\d{6}_/, '').replace(/_/g, ' ');
}

function translatePhaseCodeFr(phaseCode) {
  const map = {
    phase_0: 'Initialization complete',
    phase_0_5: 'References ready',
    phase_1: 'Plan ready',
    phase_2: 'Tracks completed',
    phase_3: 'Champion assembled',
    phase_4_round_1: 'Jury · Round 1 complete',
    phase_4_round_2: 'Jury · Round 2 complete',
    phase_4_round_3: 'Jury · Round 3 complete',
    stage_1: 'Plan and references ready',
    stage_2: 'Champion assembled',
    stage_3_round_1: 'Jury · Round 1 complete',
    stage_3_round_2: 'Jury · Round 2 complete',
    stage_3_round_3: 'Jury · Round 3 complete',
    done: 'Run completed',
    paused_quota: 'Paused for quota reset',
    cancelled: 'Run cancelled',
    canceled: 'Run cancelled',
  };
  return map[phaseCode] || 'Session paused';
}

function cleanUserPromptTitle(raw) {
  const cleaned = stripLongDashes(String(raw || ''))
    .replace(/<USER_REQUEST>/gi, '')
    .replace(/<\/USER_REQUEST>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
    .replace(/\s*(?:---\s*)?\[ARENA_TAG[^\]]*\]\s*/gi, '')
    .replace(/\/(foxswarm|max-quality-arena|goal|swarm|grill-me|plan|boost)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 72 ? cleaned.slice(0, 71) + '…' : cleaned;
}

function cleanQueuedPrompt(raw) {
  const txt = stripPathsFromSubtitle(
    stripLongDashes(String(raw || ''))
      .replace(/<USER_REQUEST>/gi, '')
      .replace(/<\/USER_REQUEST>/gi, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
      .replace(/\s*(?:---\s*)?\[ARENA_TAG[^\]]*\]\s*/gi, '')
      .replace(/\/(foxswarm|max-quality-arena|goal|swarm|grill-me|plan|boost)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
  if (!txt || /^(?:The following is|\[SYSTEM\b)/i.test(txt)) return '';
  return txt.length > 220 ? txt.slice(0, 219) + '…' : txt;
}

/**
 * Walks up Antigravity's local parent conversation links (`conversation_summaries.parent_conversation_id`
 * and `conversation_parents.parent_id`) so opening ANY sub-agent child chat keeps FoxSwarm
 * stably anchored to its parent conversation (`Nettoyage`, `ViralAppRadar`, etc.)!
 */
export function resolveRootConversationId(convId) {
  if (!convId || !isValidConvId(convId)) return convId || '';
  const dbKey = dbWalKey(SUMMARIES_DB_PATH);
  if (!dbKey) return convId;
  const cached = _rootConvCache.get(convId);
  if (cached && cached.dbKey === dbKey) return cached.root;
  if (!getSummariesDb()) return convId;
  let cur = convId;
  const seen = new Set([cur]);
  try {
    const stmtSum = getPreparedStmt(
      'parentFromSummary',
      'SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
    );
    let stmtPar = null;
    let parTableChecked = false;
    for (let hop = 0; hop < 6; hop++) {
      const r1 = stmtSum ? stmtSum.get(cur) : null;
      let parent = r1 && typeof r1.parent_conversation_id === 'string' ? r1.parent_conversation_id.trim() : '';
      if (!parent) {
        if (!parTableChecked) {
          parTableChecked = true;
          try {
            stmtPar = getPreparedStmt(
              'parentFromParents',
              'SELECT parent_id FROM conversation_parents WHERE conversation_id = ? LIMIT 1'
            );
          } catch {
            stmtPar = null;
          }
        }
        if (stmtPar) {
          const r2 = stmtPar.get(cur);
          parent = r2 && typeof r2.parent_id === 'string' ? r2.parent_id.trim() : '';
        }
      }
      if (!parent || !isValidConvId(parent) || seen.has(parent)) break;
      seen.add(parent);
      cur = parent;
    }
  } catch {
    closeSummariesDb();
    return cur;
  }
  _rootConvCache.set(convId, { dbKey, root: cur });
  return cur;
}

function extractSubagentRoleFromRawSummary(rawBuf, agentName) {
  if (!rawBuf || !rawBuf.length) return '';
  try {
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
    const marker = Buffer.from(String(agentName || ''), 'utf8');
    // In Antigravity's protobuf SubagentSpec submessage: field 1 = agent_name (0x0a len str), field 2 = role (0x12 len str)
    if (marker.length > 0) {
      let idx = buf.lastIndexOf(marker);
      while (idx !== -1) {
        const after = idx + marker.length;
        if (after + 2 < buf.length && buf[after] === 0x12) {
          const rLen = buf[after + 1];
          if (rLen >= 2 && rLen <= 80 && after + 2 + rLen <= buf.length) {
            const candidate = buf.subarray(after + 2, after + 2 + rLen).toString('utf8').trim();
            if (candidate && /^[\x20-\x7E\u00C0-\u024F]+$/.test(candidate)) {
              return stripLongDashes(candidate);
            }
          }
        }
        idx = idx > 0 ? buf.lastIndexOf(marker, idx - 1) : -1;
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function getRecentChildSubagentsFromDb(parentConvId, limit = 6) {
  if (!parentConvId || !isValidConvId(parentConvId)) return [];
  const dbKey = dbWalKey(SUMMARIES_DB_PATH);
  if (!dbKey) return [];
  const cacheKey = `${parentConvId}:${limit}`;
  const hit = _recentChildrenDbCache.get(cacheKey);
  if (hit && hit.dbKey === dbKey) {
    return hit.rows.slice();
  }
  try {
    const stmt = getPreparedStmt(
      'childrenByParent',
      'SELECT conversation_id, title, step_count, last_modified_time, status, agent_name, not_fully_idle, raw_summary FROM conversation_summaries WHERE parent_conversation_id = ? AND killed = 0 ORDER BY last_modified_time DESC LIMIT ?'
    );
    if (!stmt) return [];
    const rows = stmt.all(parentConvId, limit);
    const out = Array.isArray(rows) ? rows : [];
    _recentChildrenDbCache.set(cacheKey, { dbKey, rows: out });
    return out.slice();
  } catch {
    closeSummariesDb();
    return [];
  }
}

/**
 * Reads live conversation metadata (`title`, `status`, `not_fully_idle`) directly from
 * Antigravity's local read-only SQLite summary DB (same truth as the Antigravity UI!).
 */
function getConversationDbStatus(convId) {
  if (!convId || !isValidConvId(convId)) return null;
  const dbKey = dbWalKey(SUMMARIES_DB_PATH);
  if (!dbKey) return null;
  const hit = _convDbStatusCache.get(convId);
  if (hit && hit.dbKey === dbKey) {
    return hit.row ? { ...hit.row } : null;
  }
  try {
    const stmt = getPreparedStmt(
      'statusByConvId',
      'SELECT title, status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
    );
    if (!stmt) return null;
    const row = stmt.get(convId) || null;
    _convDbStatusCache.set(convId, { dbKey, row });
    return row ? { ...row } : null;
  } catch {
    closeSummariesDb();
    return null;
  }
}

function summarizeSubagentMissionFr(role, rawPrompt) {
  const r = String(role || '').toLowerCase();
  const p = String(rawPrompt || '').toLowerCase();
  if (r.includes('sprite') || r.includes('mascot') || p.includes('sprite sheet') || p.includes('mascot')) {
    return 'Creating and refining pixel-art mascot sprite sheets.';
  }
  if (r.includes('logo') || p.includes('logo')) {
    return 'Designing theme-matched logo concepts.';
  }
  if (r.includes('focus') || r.includes('island') || p.includes('dynamic island')) {
    return 'Designing visual concepts for the live Dynamic Island.';
  }
  if (r.includes('backup') || r.includes('timeline') || p.includes('sauvegarde') || p.includes('checkpoint')) {
    return 'Designing the automatic backup timeline view.';
  }
  if (r.includes('designer') || r.includes('ui') || r.includes('card') || r.includes('graph') || p.includes('mockup') || p.includes('comparison board')) {
    return 'Designing comparative UI mockups to validate layout and polish.';
  }
  if (r.includes('research') || r.includes('audit') || p.includes('audit') || p.includes('research')) {
    return 'Inspecting project files and gathering key findings.';
  }
  if (r.includes('browser') || p.includes('navigate')) {
    return 'Inspecting and verifying a live web page headlessly.';
  }
  const clean = stripLongDashes(String(rawPrompt || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return 'Executing a specialized task for the Orchestrator.';
  return clean.length > 130 ? clean.slice(0, 129) + '…' : clean;
}

/**
 * Safely parses tool arguments that Antigravity may serialize as JSON strings inside transcript.jsonl.
 */
export function parseToolArg(val, fallback = null) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed.replace(/^"+|"+$/g, '');
  }
}

function hashRoleStr(s) {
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
    rawSt.includes('semi') ||
    rawSt.includes('synth') ||
    rawSt.includes('improve') ||
    rawSt.includes('director') ||
    rawSt.includes('grounding') ||
    rawSt.includes('visual_ab') ||
    rawSt === 'stage_0' ||
    st === 's0_init' ||
    st === 's1_director' ||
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

function extractJudgeFamilyCore(label) {
  const s = String(label || '').toLowerCase();
  if (s.includes('benchmark') && /diable|avocat|devil|advocate/.test(s)) return 'world_advocate';
  if (/diable|avocat|devil|advocate/.test(s)) return 'advocate';
  if (/mondial|world|benchmark/.test(s)) return 'world';
  if (/design|qualit|skill/.test(s)) return 'design';
  if (/engineer|tech|preuve|proof/.test(s)) return 'tech';
  if (/full\s+jury|comprehensive/.test(s)) return 'full';
  return '';
}

function isJudgeAgentRecordCore(ag) {
  if (!ag || typeof ag !== 'object') return false;
  return isJudgeMascotContext(
    String(ag.role || ag.judge || '').toLowerCase().trim(),
    String(ag.stage_id || '').toLowerCase().trim(),
    String(ag.raw_stage || '').toLowerCase().trim()
  );
}

function findMatchingJudgeAgentForVerdict(v, agents) {
  if (!v || typeof v !== 'object' || !Array.isArray(agents) || agents.length === 0) return null;
  const judgeAgents = agents.filter((a) => a && !a.is_planned && isJudgeAgentRecordCore(a));
  if (judgeAgents.length === 0) return null;
  if (v.conversation_id) {
    const byCid = judgeAgents.find((a) => a.conversation_id && a.conversation_id === v.conversation_id);
    if (byCid) return byCid;
  }
  const jLow = String(v.judge || '').toLowerCase().trim();
  if (!jLow) return null;
  const byExact = judgeAgents.find((a) => String(a.role || '').toLowerCase().trim() === jLow);
  if (byExact) return byExact;
  const jNorm = normalizeRoleForMascotHash(v.judge);
  if (jNorm) {
    const byNorm = judgeAgents.find((a) => normalizeRoleForMascotHash(a.role) === jNorm);
    if (byNorm) return byNorm;
  }
  const fam = extractJudgeFamilyCore(jLow);
  if (fam) {
    const byExactFam = judgeAgents.find((a) => extractJudgeFamilyCore(a.role) === fam);
    if (byExactFam) return byExactFam;
    if (fam === 'world' || fam === 'world_advocate') {
      const byCompat = judgeAgents.find((a) => {
        const af = extractJudgeFamilyCore(a.role);
        return af === 'world' || af === 'world_advocate';
      });
      if (byCompat) return byCompat;
    }
  }
  return null;
}

export function inferMascotKey(role, stageId = '', rawStage = '', agentId = '') {
  const extra = rawStage && typeof rawStage === 'object' ? rawStage : null;
  const r = String(role || '').toLowerCase().trim();
  const st = String(stageId || '').toLowerCase().trim();
  const rawSt = String(extra ? extra.rawStage || extra.raw_stage || '' : rawStage || '').toLowerCase().trim();
  const aid = String(extra ? extra.agentId || extra.id || '' : agentId || '').toLowerCase().trim();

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
  return pool[hashRoleStr(normalizeRoleForMascotHash(role, stageId)) % pool.length];
}

export function resolveAgentMascotKey(ag) {
  if (!ag || typeof ag !== 'object') return 'directeur';
  const explicit = typeof ag.mascot_key === 'string' ? ag.mascot_key.trim() : '';
  if (explicit && VALID_MASCOT_KEYS.has(explicit)) return explicit;
  return inferMascotKey(
    ag.role || ag.judge || ag.name || '',
    ag.stage_id || '',
    ag.raw_stage || '',
    ag.id || ''
  );
}

export function resolveJudgeMascotKey(judgeOrVerdict, agents = []) {
  if (judgeOrVerdict && typeof judgeOrVerdict === 'object') {
    const matched = findMatchingJudgeAgentForVerdict(judgeOrVerdict, agents);
    if (matched) return resolveAgentMascotKey(matched);
    const explicit = typeof judgeOrVerdict.mascot_key === 'string' ? judgeOrVerdict.mascot_key.trim() : '';
    if (explicit && VALID_MASCOT_KEYS.has(explicit)) return explicit;
    return resolveJudgeKeyFromRole(String(judgeOrVerdict.judge || judgeOrVerdict.role || judgeOrVerdict.name || '').toLowerCase().trim());
  }
  const probe = { judge: String(judgeOrVerdict || '') };
  const matched = findMatchingJudgeAgentForVerdict(probe, agents);
  if (matched) return resolveAgentMascotKey(matched);
  return resolveJudgeKeyFromRole(String(judgeOrVerdict || '').toLowerCase().trim());
}

function normalizeTaskStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done';
  if (s === 'in_progress' || s === 'running' || s === 'active') return 'in_progress';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'skipped') return 'skipped';
  return 'pending';
}

function inspectChildSubagent(childCid, dbRow = null) {
  const row = dbRow || getConversationDbStatus(childCid);
  const dbStatusRaw = String(row?.status || '');
  const dbWaitingUser = Boolean(classifyNeedsUserStatus(dbStatusRaw));
  const dbRunning = Boolean(
    row && (dbStatusRaw.includes('RUNNING') || Number(row.not_fully_idle || 0) === 1)
  );
  const dbSig = row ? `${dbStatusRaw}|${row.not_fully_idle || 0}|${row.step_count || 0}` : '';
  const childTr = join(BRAIN_DIR, childCid, '.system_generated', 'logs', 'transcript.jsonl');
  const tk = isInsideDir(BRAIN_DIR, childTr) ? statKey(childTr) : '';
  const now = Date.now();

  const cached = _childInspectCache.get(childCid);
  if (
    cached &&
    cached.tk === tk &&
    cached.dbSig === dbSig &&
    (cached.expiresAt === 0 || now < cached.expiresAt)
  ) {
    return { ...cached.val };
  }

  if (!tk) {
    const nu = detectAgentNeedsUser([], dbWaitingUser ? dbStatusRaw : (dbRunning ? 'running' : 'done'), '');
    const res = {
      running: dbRunning || nu.needs_user,
      cancelled: false,
      mtimeMs: 0,
      tk: '',
      stepCount: Number(row?.step_count || 1),
      latestActivityFr: '',
      finalSnippetFr: '',
      startedIso: '',
      lastStepIso: '',
      firstPrompt: '',
      needsUser: nu.needs_user,
      needsUserReason: nu.needs_user_reason,
      expiresAt: 0,
    };
    _childInspectCache.set(childCid, { tk, dbSig, expiresAt: 0, val: res });
    return { ...res };
  }
  const mtimeMs = statKeyMtime(tk);
  let startedIso = '';
  let firstPrompt = '';
  const head = readHeadBytes(childTr, 3072);
  const headNl = head.indexOf('\n');
  const firstLine = (headNl !== -1 ? head.slice(0, headNl) : head).replace(/\r$/, '');
  const st0 = safeJsonParse(firstLine, null);
  if (st0?.created_at) startedIso = st0.created_at;
  if (st0?.content) firstPrompt = String(st0.content).slice(0, 180);

  const tailTxt = readTailBytes(childTr, 32768);
  const tailParsed = [];
  for (const l of tailTxt.split(/\r?\n/)) {
    if (!l.trim()) continue;
    const obj = safeJsonParse(l, null);
    if (obj) tailParsed.push(obj);
  }

  const lastStep = tailParsed[tailParsed.length - 1];
  const childCancelled = Boolean(
    lastStep &&
      (lastStep.type === 'GOAL_CANCELLED' ||
        isCancelStatus(lastStep.status) ||
        ((lastStep.type === 'GENERIC' || lastStep.type === 'SYSTEM_MESSAGE' || lastStep.type === 'ERROR') &&
          /Tool execution was cancel(?:l)?ed|\bGOAL_CANCELLED\b/i.test(String(lastStep.content || ''))))
  );
  const ended = childCancelled || (tailParsed.length ? transcriptTurnEnded(tailParsed) : true);
  const rawRunning = !childCancelled && (dbRunning || (!ended && now - mtimeMs < 10 * 60 * 1000));
  let latestActivityFr = '';
  let finalSnippetFr = '';
  for (let i = tailParsed.length - 1; i >= 0; i--) {
    const o = tailParsed[i];
    if (!finalSnippetFr && o.type === 'PLANNER_RESPONSE' && typeof o.content === 'string' && o.content.trim()) {
      finalSnippetFr = stripLongDashes(o.content.trim()).replace(/\s+/g, ' ').slice(0, 220);
    }
    if (!latestActivityFr && o.type === 'PLANNER_RESPONSE' && Array.isArray(o.tool_calls) && o.tool_calls.length > 0) {
      const tc = o.tool_calls[o.tool_calls.length - 1];
      if (tc?.name) {
        const tr = translateToolCallFr(tc.name, tc.args || {});
        if (tr?.text) {
          latestActivityFr = tr.text;
        }
      }
    }
    if (latestActivityFr && (rawRunning || finalSnippetFr)) break;
  }
  const childNeeds = childCancelled
    ? { needs_user: false, needs_user_reason: '' }
    : detectAgentNeedsUser(
        tailParsed,
        dbWaitingUser ? dbStatusRaw : (rawRunning ? 'running' : (ended ? 'done' : 'paused')),
        latestActivityFr
      );
  const running = !childCancelled && (rawRunning || childNeeds.needs_user);
  const stepCount = Number(lastStep?.step_index || tailParsed.length || row?.step_count || 1);
  const lastStepIso = typeof lastStep?.created_at === 'string' ? lastStep.created_at : '';
  const expiresAt = !childCancelled && !dbRunning && !ended && rawRunning ? mtimeMs + 10 * 60 * 1000 : 0;
  const res = {
    running,
    cancelled: childCancelled,
    mtimeMs,
    tk,
    stepCount,
    latestActivityFr,
    finalSnippetFr,
    startedIso,
    lastStepIso,
    firstPrompt,
    needsUser: childNeeds.needs_user,
    needsUserReason: childNeeds.needs_user_reason,
    expiresAt,
  };
  _childInspectCache.set(childCid, { tk, dbSig, expiresAt, val: res });
  return { ...res };
}

function sanitizeGoalOverride(raw, maxLen = 96) {
  if (typeof raw !== 'string') return '';
  const cleaned = stripPathsFromSubtitle(raw);
  return cleaned ? (cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned) : '';
}

function extractWorkflowGoalFromCall(tcArgs) {
  const callObj = parseToolArg(tcArgs, null);
  if (!callObj || typeof callObj !== 'object') return { title: '', subtitle: '' };
  let wfArgs = parseToolArg(callObj.Args ?? callObj.args, null);
  if (typeof wfArgs === 'string') wfArgs = safeJsonParse(wfArgs, null);
  const argsObj = wfArgs && typeof wfArgs === 'object' ? wfArgs : {};
  const unwrap = (v) => {
    if (typeof v !== 'string') return '';
    const t = v.trim();
    if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
      const inner = safeJsonParse(t, null);
      if (typeof inner === 'string') return inner;
    }
    return t;
  };
  const title = sanitizeGoalOverride(unwrap(argsObj.goal_title ?? argsObj.goalTitle), 96);
  const subtitle = sanitizeGoalOverride(unwrap(argsObj.goal_subtitle ?? argsObj.goalSubtitle), 88);
  if (title) return { title, subtitle };
  const rawDesc = parseToolArg(callObj.Description ?? callObj.description, '');
  if (typeof rawDesc === 'string') {
    const stripped = rawDesc.replace(/^FoxSwarm:\s*/i, '').trim();
    if (stripped && !/^foxswarm$/i.test(stripped)) {
      const descTitle = simplifyGoalTitle(stripped, 72);
      if (descTitle && descTitle !== 'FoxSwarm Session') return { title: descTitle, subtitle };
    }
  }
  return { title: '', subtitle };
}

const RECOVERED_BY_INTEGRATOR_DETAIL = 'Recovered by Integrator';

function isLeadIntegratorAgent(ag) {
  if (!ag || typeof ag !== 'object') return false;
  const id = String(ag.id || '').toLowerCase();
  const raw = String(ag.raw_stage || '').toLowerCase();
  const st = String(ag.stage_id || '').toLowerCase();
  const role = String(ag.role || '').toLowerCase();
  if (raw.includes('stage_2_semi') || st.includes('stage_2_semi') || id.startsWith('v4_semi_') || raw.includes('visual_ab') || st.includes('visual_ab') || role.includes('visual a/b') || /group synth|group integrator|semifinal|demi-finaliste|wave synth/.test(role)) return false;
  return id === 'stage_2_synth' || id.startsWith('stage_2_synth_') || id === 'v4_finale' || id === 'demo_synth' || raw.includes('stage_2_synth') || st.includes('stage_2_synth') || st === 's3_fusion_ab' || st === 'v4_3_finale' || /lead integrator|lead synthesizer|grand finale|champion/.test(role);
}

function isWaveWorkerAgent(ag) {
  if (!ag || typeof ag !== 'object' || isLeadIntegratorAgent(ag)) return false;
  const id = String(ag.id || '').toLowerCase();
  const raw = String(ag.raw_stage || '').toLowerCase();
  const st = String(ag.stage_id || '').toLowerCase();
  if (id === 'stage_0_core' || id === 'live_lead' || raw === 'stage_0' || raw === 'coordinator' || raw === 'historical_coordinator') return false;
  if (id.startsWith('stage_2_compete') || id.startsWith('stage_2_semi') || id.startsWith('v4_comp_') || id.startsWith('v4_semi_') || raw.includes('stage_2_compete') || raw.includes('stage_2_semi') || st.includes('stage_2_compete') || st.includes('stage_2_semi') || st === 's2_tournoi' || st === 'v4_2_tournoi') return true;
  const b = phaseBucketOfAgent(ag);
  return b === 'builders' || b === 'groups';
}

function isStalledOrErroredWorker(ag) {
  if (!ag || typeof ag !== 'object') return false;
  if (ag.status === 'error' || ag.status === 'failed') return true;
  if (ag.status === 'done') return false;
  return Boolean(ag.stalled) || (Number(ag.stalled_count || 0) > 0 && !ag.recovered_from_stall);
}

function canRecoverWaveWorkers(agents, opts = {}) {
  const s = String(opts.status || '').toLowerCase();
  if (opts.isCancelled || opts.isFailed || opts.isPausedQuota || isCancelStatus(s) || s === 'paused_quota' || s === 'failed' || s === 'error' || s === 'interrupted') return false;
  const ints = (Array.isArray(agents) ? agents : []).filter(isLeadIntegratorAgent);
  if (ints.length === 0) return false;
  if (ints.some((a) => a.status === 'error' || a.status === 'failed' || (Boolean(a.stalled) && a.status !== 'done'))) return false;
  return ints.some((a) => a.status === 'done') || Boolean(opts.isDone || s === 'done');
}

export function applyIntegratorRecovery(agents, opts = {}) {
  const ok = canRecoverWaveWorkers(agents, opts);
  for (const ag of Array.isArray(agents) ? agents : []) {
    if (!ag || typeof ag !== 'object') continue;
    if (ok && isWaveWorkerAgent(ag) && isStalledOrErroredWorker(ag)) {
      ag.status = 'done';
      ag.recovered_by_integrator = true;
      ag.detail_fr = RECOVERED_BY_INTEGRATOR_DETAIL;
      ag.detail = RECOVERED_BY_INTEGRATOR_DETAIL;
      ag.live_action_fr = '';
      ag.stalled = false;
      ag.needs_user = false;
      ag.needs_user_reason = '';
    } else if (ag.recovered_by_integrator !== true) {
      ag.recovered_by_integrator = false;
    }
  }
  return ok;
}

function buildTournamentGoalAndTasks(rawTask, agents, activeStudios, targetScore, experimentLog, status = '', goalOverrides = null, isFailed = false) {
  const shortStudios = (activeStudios || []).map(studioShortLabel).filter(Boolean);
  const hasRunning = (agents || []).some((a) => a.status === 'running');
  const roundPart =
    status === 'cancelled'
      ? 'Cancelled'
      : status === 'paused_quota'
        ? 'Quota paused'
        : experimentLog && experimentLog.length > 0
          ? `${experimentLog.length} round${experimentLog.length > 1 ? 's' : ''}`
          : hasRunning
            ? 'In progress'
            : '';
  const subParts = [shortStudios.slice(0, 2).join(' · '), roundPart].filter(Boolean);
  const overrideTitle = sanitizeGoalOverride(goalOverrides?.goal_title ?? goalOverrides?.title, 96);
  const overrideSubtitle = sanitizeGoalOverride(goalOverrides?.goal_subtitle ?? goalOverrides?.subtitle, 88);
  const isPending = Boolean(status === 'running' && !overrideTitle && isConversationalPrompt(rawTask));
  const goal_card = {
    title: overrideTitle || simplifyGoalTitle(rawTask),
    subtitle: overrideSubtitle || stripPathsFromSubtitle(subParts.join(' · ') || 'FoxSwarm coordination').slice(0, 88),
    queued_requests: [],
    is_pending: isPending,
  };
  const runRecovered = canRecoverWaveWorkers(agents, { status, isFailed });
  const tasks = (agents || []).map((ag) => {
    const rec = Boolean(ag.recovered_by_integrator || (runRecovered && isWaveWorkerAgent(ag) && isStalledOrErroredWorker(ag)));
    const detail = rec ? RECOVERED_BY_INTEGRATOR_DETAIL : stripLongDashes(ag.live_action_fr || ag.detail || ag.detail_fr || ag.summary_fr || '').slice(0, 140);
    const taskStatus = rec ? 'done' : ag.status === 'running' ? 'in_progress' : ag.status === 'done' ? 'done' : ag.status === 'error' || ag.status === 'failed' ? 'error' : 'pending';
    return {
      id: ag.id, title: stripLongDashes(ag.role || ag.id), summary: detail, detail,
      status: taskStatus, recovered_by_integrator: rec,
      agent_role: stripLongDashes(ag.role || 'Agent'), mascot_key: resolveAgentMascotKey(ag),
    };
  });
  return { goal_card, tasks };
}

function hasIncompleteSteps(steps) {
  return (
    Array.isArray(steps) &&
    steps.some((s) => {
      const st = normalizeTaskStatus(s?.status);
      return st === 'in_progress' || st === 'pending';
    })
  );
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textContainsExactTaskId(txt, tid) {
  if (!txt || !tid) return false;
  const leadGuard = tid.includes('/') ? '(?<![A-Za-z0-9_/-])' : '(?<![A-Za-z0-9_-])';
  return new RegExp(`${leadGuard}${escapeRegExp(tid)}(?![A-Za-z0-9_/-])`).test(txt);
}

function matchAllGlobal(text, re) {
  if (!text || !re) return [];
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return [...text.matchAll(new RegExp(re.source, flags))];
}

/**
 * Inspects a parent conversation's transcript.jsonl tail for real cancellation signals
 * (`GOAL_CANCELLED` or `Tool execution was canceled` on the matching `run_workflow` call).
 * Strictly ignores `USER_INPUT` and `PLANNER_RESPONSE.thinking`/`.content` prose to prevent false positives.
 */
export function detectParentTranscriptCancellation(parentConvId, runId = '', runStartMs = 0) {
  if (!parentConvId || !isValidConvId(parentConvId)) return { cancelled: false, ts: '' };
  const trPath = join(BRAIN_DIR, parentConvId, '.system_generated', 'logs', 'transcript.jsonl');
  const tk = isInsideDir(BRAIN_DIR, trPath) ? statKey(trPath) : '';
  if (!tk) return { cancelled: false, ts: '' };

  const cKey = `${parentConvId}|${runId || ''}|${Math.floor((Number(runStartMs) || 0) / 1000)}`;
  const hit = _parentCancelCache.get(cKey);
  if (hit && hit.k === tk) return hit.result;

  const parsed = readTranscriptStepsIncremental(trPath, { copySteps: false }).parsedSteps;

  let matchedWorkflowCall = false;
  let lastWorkflowWasRecent = false;
  const trackedTaskIds = new Set();
  let cancelled = false;
  let cancelTs = '';
  let cancelMs = 0;
  const canClearPriorCancel = () => !runStartMs || (cancelMs > 0 && cancelMs < runStartMs);

  for (const step of parsed) {
    if (!step || typeof step !== 'object') continue;
    const stepMs = step.created_at ? Date.parse(step.created_at) : 0;
    const afterRunStart = !runStartMs || !stepMs || stepMs >= runStartMs - 15000;

    if (step.type === 'USER_INPUT') {
      if (cancelled && canClearPriorCancel() && (!stepMs || !cancelMs || stepMs >= cancelMs)) {
        cancelled = false;
        cancelTs = '';
        cancelMs = 0;
        lastWorkflowWasRecent = false;
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      lastWorkflowWasRecent = false;
      if (cancelled && !canClearPriorCancel()) continue;
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc?.name !== 'run_workflow') continue;
          const tcArgs = parseToolArg(tc.args, {}) || {};
          const sp = String(tcArgs.ScriptPath || '');
          const desc = String(tcArgs.Description || '');
          const rawArgsTxt = `${sp} ${desc} ${JSON.stringify(tcArgs)}`.toLowerCase();
          const isMatch =
            rawArgsTxt.includes('max_quality_arena') ||
            rawArgsTxt.includes('foxswarm') ||
            (runId && rawArgsTxt.includes(String(runId).toLowerCase()));
          if (isMatch && (!runStartMs || !stepMs || stepMs >= runStartMs - 120000)) {
            matchedWorkflowCall = true;
            lastWorkflowWasRecent = true;
            if (cancelled && canClearPriorCancel() && (!stepMs || !cancelMs || stepMs >= cancelMs)) {
              cancelled = false;
              cancelTs = '';
              cancelMs = 0;
            }
          }
        }
      }
      continue;
    }

    const stepTxt = typeof step.content === 'string' ? step.content : '';
    const singleTaskRe =
      step.type === 'SYSTEM_MESSAGE'
        ? SINGLE_TASK_CANCEL_SYS_RE
        : step.type === 'GENERIC'
          ? SINGLE_TASK_CANCEL_GEN_RE
          : null;
    const singleTaskMatches = singleTaskRe ? matchAllGlobal(stepTxt, singleTaskRe) : [];
    if (
      singleTaskMatches.length > 0 &&
      (step.type === 'SYSTEM_MESSAGE' || isCancelStatus(step.status) || /cancel(?:l)?ed|terminated|killed|stopped/i.test(stepTxt))
    ) {
      const canceledTids = singleTaskMatches.map((m) => String(m[1] || '').trim()).filter(Boolean);
      let matchesTask = false;
      for (const canceledTid of canceledTids) {
        for (const tid of [...trackedTaskIds]) {
          if (canceledTid === tid || textContainsExactTaskId(canceledTid, tid)) {
            matchesTask = true;
            trackedTaskIds.delete(tid);
          }
        }
      }
      if (!afterRunStart) {
        if (step.type === 'GENERIC') lastWorkflowWasRecent = false;
        continue;
      }
      const explicitGoalCancel = /\bGOAL_CANCELLED\b/.test(stepTxt);
      const matchesRun = Boolean(runId && stepTxt.includes(runId));
      if (explicitGoalCancel || matchesRun || matchesTask) {
        cancelled = true;
        cancelTs = step.created_at || '';
        cancelMs = stepMs || Date.now();
      }
      if (step.type === 'GENERIC') lastWorkflowWasRecent = false;
      continue;
    }

    if (step.type === 'GOAL_CANCELLED' || isCancelStatus(step.status)) {
      if (afterRunStart) {
        cancelled = true;
        cancelTs = step.created_at || '';
        cancelMs = stepMs || Date.now();
      }
      continue;
    }

    if (step.type === 'GENERIC' || step.type === 'SYSTEM_MESSAGE' || step.type === 'ERROR') {
      const txt = String(step.content || '');
      if (lastWorkflowWasRecent && step.type === 'GENERIC') {
        const mTask = txt.match(/([0-9a-f-]{8,64}\/task-\d+|\btask-\d+\b)/i);
        if (mTask) trackedTaskIds.add(mTask[1]);
      }
      if (!afterRunStart) continue;
      const isGenericEcho = step.type === 'GENERIC' && step.status === 'DONE' && GENERIC_TOOL_ECHO_RE.test(txt);
      if (isGenericEcho) {
        lastWorkflowWasRecent = false;
        continue;
      }
      const hasCancelText = /Tool execution was cancel(?:l)?ed|\bGOAL_CANCELLED\b/i.test(txt);
      if (hasCancelText) {
        const explicitGoalCancel = /\bGOAL_CANCELLED\b/.test(txt);
        const matchesRun = Boolean(runId && txt.includes(runId));
        const matchesTask = [...trackedTaskIds].some((tid) => textContainsExactTaskId(txt, tid));
        if (explicitGoalCancel || matchesRun || matchesTask || matchedWorkflowCall || lastWorkflowWasRecent) {
          cancelled = true;
          cancelTs = step.created_at || '';
          cancelMs = stepMs || Date.now();
        }
      }
      if (step.type === 'GENERIC') lastWorkflowWasRecent = false;
    }
  }

  const result = { cancelled, ts: cancelTs };
  _parentCancelCache.set(cKey, { k: tk, result });
  return result;
}

/**
 * Extracts overlaid/queued USER_INPUT follow-up prompts written to the parent transcript
 * while a tournament run is actively running.
 */
function extractParentQueuedFollowUps(parentConvId, runStartMs = 0, primaryTaskRaw = '') {
  if (!parentConvId || !isValidConvId(parentConvId)) return [];
  const trPath = join(BRAIN_DIR, parentConvId, '.system_generated', 'logs', 'transcript.jsonl');
  const tk = isInsideDir(BRAIN_DIR, trPath) ? statKey(trPath) : '';
  if (!tk) return [];

  const qKey = `${parentConvId}|${Math.floor((Number(runStartMs) || 0) / 1000)}`;
  const hit = _parentQueueCache.get(qKey);
  if (hit && hit.k === tk) return hit.queued;

  const parsed = readTranscriptStepsIncremental(trPath, { copySteps: false }).parsedSteps;
  const primaryClean = cleanQueuedPrompt(primaryTaskRaw).toLowerCase();
  const primaryShort = simplifyGoalTitle(primaryTaskRaw).toLowerCase();
  const queued = [];

  for (const step of parsed) {
    if (!step || step.type !== 'USER_INPUT' || !step.content) continue;
    const stepMs = step.created_at ? Date.parse(step.created_at) : 0;
    if (runStartMs > 0 && (!stepMs || stepMs <= runStartMs + 1000)) continue;
    const cleaned = cleanQueuedPrompt(step.content);
    if (!cleaned || cleaned.length < 2) continue;
    const low = cleaned.toLowerCase();
    if (low === primaryClean || low === primaryShort) continue;
    if (queued.some((q) => q.toLowerCase() === low)) continue;
    queued.push(cleaned);
  }

  const out = queued.slice(-5);
  _parentQueueCache.set(qKey, { k: tk, queued: out });
  return out;
}

const BG_TASK_START_RE =
  /(?:^|\r?\n)Tool is running as a background task with task id:\s*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)/;
const BG_TASK_DESC_TIMER_RE = /^Task Description:\s*Timer:/im;
const BG_TASK_END_SYS_RE =
  /Task id "([^"]+)"\s+(?:finished|was\s+cancel(?:l)?ed|cancel(?:l)?ed|failed|was\s+terminated|terminated)\b/gi;
const BG_TASK_END_GEN_RE =
  /(?:^|\r?\n)Task "([^"]+)"\s+(?:cancel(?:l)?ed\.|is not running\b)/gi;
const BG_TASK_SENDER_RE =
  /\[Message\][^\r\n]*?\bsender=([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)\b[^\r\n]*?\bcontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/gi;
const SINGLE_TASK_CANCEL_SYS_RE =
  /Task id "([^"]+)"\s+(?:was\s+)?cancel(?:l)?ed(?:\s+with\s+result:|\b)/i;
const SINGLE_TASK_CANCEL_GEN_RE =
  /(?:^|\r?\n)Task "([^"]+)"\s+(?:cancel(?:l)?ed\.|is not running\b)/i;
const GENERIC_TOOL_ECHO_RE = /\bCommand exited with code\b|\bShowing lines \d+/i;

/**
 * Pure monotonic single-pass reducer over parsed transcript.jsonl steps.
 * Preserves active incomplete `update_steps` tasks when a mid-turn USER_INPUT follow-up arrives
 * while the prior turn has not ended or a background task is still running,
 * stacking overlaid follow-ups into `queuedRequests` instead of wiping the checklist.
 * Clears stale steps and workflow goal overrides when the prior turn ended cleanly
 * with zero active background tasks (or after cancellation) and a new turn begins.
 */
export function extractLiveTranscriptTelemetry(parsed, opts = {}) {
  const convId = opts.convId || '';
  const isRunning = Boolean(opts.isRunning);
  const dbChildMap = opts.dbChildMap instanceof Map ? opts.dbChildMap : new Map();

  let modelName = opts.initialModel || 'Gemini 4';
  let primaryUserTitle = '';
  let latestUserTitle = '';
  let lastArenaTitle = '';
  let workflowGoalTitle = '';
  let workflowGoalSubtitle = '';
  let latestActivityFr = '';
  let latestFocusFr = '';
  let turnStartedAtIso = '';
  let rawUpdateSteps = null;
  let isCancelled = false;
  let cancelTs = '';
  const queuedRequests = [];
  const pendingSubRoles = [];
  const activeBackgroundTasks = new Set();
  const timerBackgroundTasks = new Set();
  const sendMsgCounts = new Map();
  const sendMsgLastTs = new Map();
  const subagents = [];
  const liveBoardRaw = [];
  const subRoleByCid = new Map();
  const briefedCids = new Set();

  const stepsArr = Array.isArray(parsed) ? parsed : [];
  for (let i = 0; i < stepsArr.length; i++) {
    const o = stepsArr[i];
    if (!o || typeof o !== 'object') continue;
    if (o.model) modelName = String(o.model);

    if (o.type === 'USER_INPUT') {
      const c = String(o.content || '');
      const cleanedPrompt = cleanUserPromptTitle(c);
      const cleanedQueued = cleanQueuedPrompt(c);
      const hasSteps = Array.isArray(rawUpdateSteps) && rawUpdateSteps.length > 0;
      const prevEnded = i === 0 ? true : transcriptTurnEnded(stepsArr, i);
      const hasActiveBackground = activeBackgroundTasks.size > 0;
      const keepActiveTurn =
        !isCancelled &&
        (!prevEnded || hasActiveBackground) &&
        (hasSteps ? hasIncompleteSteps(rawUpdateSteps) : Boolean(primaryUserTitle));

      isCancelled = false;
      cancelTs = '';

      if (keepActiveTurn) {
        // Overlaid / queued follow-up mid-turn: NEVER wipe active incomplete update_steps!
        if (
          cleanedQueued &&
          cleanedQueued.length >= 2 &&
          cleanedQueued.toLowerCase() !== primaryUserTitle.toLowerCase() &&
          cleanedQueued.toLowerCase() !== simplifyGoalTitle(primaryUserTitle).toLowerCase() &&
          !queuedRequests.some((q) => q.toLowerCase() === cleanedQueued.toLowerCase())
        ) {
          queuedRequests.push(cleanedQueued);
          if (queuedRequests.length > 5) queuedRequests.shift();
        }
      } else {
        // Prior turn ended cleanly with zero active background tasks (or cancelled): start fresh cleanly
        pendingSubRoles.length = 0;
        activeBackgroundTasks.clear();
        timerBackgroundTasks.clear();
        rawUpdateSteps = null;
        queuedRequests.length = 0;
        workflowGoalTitle = '';
        workflowGoalSubtitle = '';
        latestFocusFr = '';
        latestActivityFr = '';
        if (o.created_at) turnStartedAtIso = o.created_at;
        if (cleanedPrompt && cleanedPrompt.length >= 4) {
          primaryUserTitle = cleanedPrompt;
          latestUserTitle = cleanedPrompt;
        }
        const cLow = c.toLowerCase();
        if ((cLow.includes('/foxswarm') || cLow.includes('/max-quality-arena')) && cleanedPrompt) {
          lastArenaTitle = cleanedPrompt;
        }
      }
      continue;
    }

    if (o.type === 'SYSTEM_MESSAGE' && typeof o.content === 'string') {
      for (const m of o.content.matchAll(BG_TASK_END_SYS_RE)) {
        activeBackgroundTasks.delete(m[1]);
        timerBackgroundTasks.delete(m[1]);
      }
      for (const m of o.content.matchAll(BG_TASK_SENDER_RE)) {
        const sender = m[1];
        const body = m[2] || '';
        if (timerBackgroundTasks.has(sender) && !/is still running after/i.test(body)) {
          activeBackgroundTasks.delete(sender);
          timerBackgroundTasks.delete(sender);
        }
      }
      const singleTaskCancelMatches = matchAllGlobal(o.content, SINGLE_TASK_CANCEL_SYS_RE);
      if (singleTaskCancelMatches.length > 0) {
        for (const m of singleTaskCancelMatches) {
          const canceledTid = String(m[1] || '').trim();
          if (canceledTid) {
            activeBackgroundTasks.delete(canceledTid);
            timerBackgroundTasks.delete(canceledTid);
          }
        }
        // Single or batched manage_task kill notifications must NOT cancel the entire conversation even with status=CANCELLED
        if (!/\bGOAL_CANCELLED\b/.test(o.content)) {
          continue;
        }
      }
    }

    if (o.type === 'GENERIC' && typeof o.content === 'string') {
      const isEcho = o.status === 'DONE' && GENERIC_TOOL_ECHO_RE.test(o.content);
      let hadSingleTaskEnd = false;
      if (!isEcho) {
        if (o.status !== 'ERROR') {
          const mStart = o.content.match(BG_TASK_START_RE);
          if (mStart) {
            activeBackgroundTasks.add(mStart[1]);
            if (BG_TASK_DESC_TIMER_RE.test(o.content)) timerBackgroundTasks.add(mStart[1]);
          }
        }
        for (const m of o.content.matchAll(BG_TASK_END_GEN_RE)) {
          activeBackgroundTasks.delete(m[1]);
          timerBackgroundTasks.delete(m[1]);
          hadSingleTaskEnd = true;
        }
      }
      if (hadSingleTaskEnd && isCancelStatus(o.status) && !/\bGOAL_CANCELLED\b/.test(o.content)) {
        continue;
      }
    }

    if (o.type === 'GOAL_CANCELLED' || (o.type !== 'PLANNER_RESPONSE' && isCancelStatus(o.status))) {
      isCancelled = true;
      cancelTs = o.created_at || '';
      pendingSubRoles.length = 0;
      activeBackgroundTasks.clear();
      timerBackgroundTasks.clear();
      continue;
    }

    if (
      pendingSubRoles.length > 0 &&
      (o.is_error === true ||
        o.status === 'error' ||
        (o.type === 'GENERIC' && typeof o.content === 'string' && /failed to create subagent|error invoking subagent/i.test(o.content)))
    ) {
      pendingSubRoles.shift();
    }

    if (
      (o.type === 'GENERIC' || o.type === 'SYSTEM_MESSAGE' || o.type === 'ERROR') &&
      typeof o.content === 'string' &&
      !(o.type === 'GENERIC' && o.status === 'DONE' && GENERIC_TOOL_ECHO_RE.test(o.content)) &&
      /Tool execution was cancel(?:l)?ed|\bGOAL_CANCELLED\b/i.test(o.content)
    ) {
      isCancelled = true;
      cancelTs = o.created_at || '';
      pendingSubRoles.length = 0;
      activeBackgroundTasks.clear();
      timerBackgroundTasks.clear();
      continue;
    }

    if (o.type === 'PLANNER_RESPONSE' && Array.isArray(o.tool_calls)) {
      if (o.tool_calls.length > 0) {
        isCancelled = false;
        cancelTs = '';
      }
      for (const tc of o.tool_calls) {
        if (!tc?.name) continue;
        const tr = translateToolCall(tc.name, tc.args || {});
        if (tr?.text) latestActivityFr = tr.text;

        if (tc.name === 'update_focus') {
          const fVal = parseToolArg(tc.args?.focus, '');
          if (typeof fVal === 'string' && fVal.trim()) {
            latestFocusFr = stripLongDashes(fVal.trim());
          }
        } else if (tc.name === 'update_steps') {
          const stepsVal = parseToolArg(tc.args?.steps, null);
          if (Array.isArray(stepsVal) && stepsVal.length > 0) {
            rawUpdateSteps = stepsVal;
          }
        } else if (tc.name === 'run_workflow') {
          const wfGoal = extractWorkflowGoalFromCall(tc.args);
          if (wfGoal.title) {
            workflowGoalTitle = wfGoal.title;
            workflowGoalSubtitle = wfGoal.subtitle;
          } else if (wfGoal.subtitle) {
            workflowGoalSubtitle = wfGoal.subtitle;
          }
        } else if (tc.name === 'send_message') {
          const rec = String(parseToolArg(tc.args?.Recipient, '') || '').trim();
          const msgRaw = String(parseToolArg(tc.args?.Message, '') || '').trim();
          if (rec) {
            sendMsgCounts.set(rec, (sendMsgCounts.get(rec) || 0) + 1);
            if (o.created_at) sendMsgLastTs.set(rec, o.created_at);
            const recRole = subRoleByCid.get(rec) || '';
            liveBoardRaw.push({
              _recCid: rec,
              ts: o.created_at || '',
              author_id: 'live_lead',
              author_role: 'Orchestrator',
              author_conversation_id: convId,
              author_status: isRunning ? 'running' : 'paused',
              mascot_key: 'directeur',
              kind: 'handoff',
              mentions: [recRole ? toMentionHandle(recRole) : '@agent'],
              body_fr: sanitizeBoardBodyFr(msgRaw, 'Sending follow-up instructions to sub-agent.'),
            });
          }
        } else if (tc.name === 'invoke_subagent') {
          const roleRaw = String(
            parseToolArg(tc.args?.Role, '') || parseToolArg(tc.args?.TypeName, '') || 'Sub-agent'
          ).trim();
          const promptRaw = String(parseToolArg(tc.args?.Prompt, '') || '')
            .replace(/\s+/g, ' ')
            .trim();
          const cleanRole = stripLongDashes(roleRaw || 'Sub-agent');
          const cleanPrompt = stripLongDashes(promptRaw).slice(0, 160);
          const handle = toMentionHandle(cleanRole);
          liveBoardRaw.push({
            ts: o.created_at || '',
            author_id: 'live_lead',
            author_role: 'Orchestrator',
            author_conversation_id: convId,
            author_status: isRunning ? 'running' : 'paused',
            mascot_key: 'directeur',
            kind: 'brief',
            mentions: [handle],
            body_fr: sanitizeBoardBodyFr(
              summarizeSubagentMissionFr(cleanRole, cleanPrompt),
              `Task assigned to ${cleanRole}.`
            ),
          });
          pendingSubRoles.push({
            role: cleanRole,
            prompt: cleanPrompt,
            ts: o.created_at || '',
            handle,
          });
        }
      }
    }

    if (o.type === 'GENERIC' && typeof o.content === 'string' && o.content.includes('Created the following subagent:')) {
      const mCid = o.content.match(/"conversationId"\s*:\s*"([0-9a-f-]{8,64})"/i);
      if (mCid) {
        const childCid = mCid[1];
        const meta = pendingSubRoles.shift() || { role: 'Sub-agent', prompt: '', ts: o.created_at || '' };
        const childInfo = inspectChildSubagent(childCid, dbChildMap.get(childCid) || null);
        const childRunning = childInfo.running;
        const childMtimeMs = childInfo.mtimeMs;
        const subStartedAt =
          meta.ts || childInfo.startedIso || o.created_at || (childMtimeMs ? new Date(childMtimeMs).toISOString() : '');
        const subUpdatedAt =
          childInfo.lastStepIso ||
          (childMtimeMs ? new Date(childMtimeMs).toISOString() : '') ||
          o.created_at ||
          meta.ts ||
          '';
        const startMs = subStartedAt ? Date.parse(subStartedAt) : 0;
        const endMs = childInfo.lastStepIso ? Date.parse(childInfo.lastStepIso) : childMtimeMs;
        let durS = null;
        if (!childRunning && Number.isFinite(startMs) && startMs > 0 && Number.isFinite(endMs) && endMs > startMs) {
          const diffS = Math.round((endMs - startMs) / 1000);
          if (diffS >= 1 && diffS <= 3600) durS = diffS;
        }
        const missionFr = summarizeSubagentMissionFr(meta.role, meta.prompt || childInfo.firstPrompt);
        const exchCount = 1 + (sendMsgCounts.get(childCid) || 0) + (childRunning ? 0 : 1);
        subRoleByCid.set(childCid, meta.role);
        briefedCids.add(childCid);
        const subMascotKey = inferMascotKey(meta.role, 's2_tournoi', 'subagent', `sub_${childCid.slice(0, 8)}`);
        subagents.push({
          id: `sub_${childCid.slice(0, 8)}`,
          stage_id: 's2_tournoi',
          raw_stage: 'subagent',
          role: meta.role,
          mascot_key: subMascotKey,
          model: modelName,
          status: childRunning ? 'running' : childInfo.cancelled ? 'paused' : 'done',
          started_at: subStartedAt,
          finished_at: childRunning ? null : subUpdatedAt,
          updated_at: subUpdatedAt,
          duration_s: durS,
          conversation_id: childCid,
          live_action_fr: childRunning ? childInfo.latestActivityFr || 'Working in background' : '',
          detail_fr: childRunning && childInfo.latestActivityFr ? childInfo.latestActivityFr : missionFr,
          summary_fr: missionFr,
          final_snippet_fr: childInfo.finalSnippetFr || '',
          step_count: childInfo.stepCount || 1,
          exchange_count: exchCount,
          needs_user: Boolean(childInfo.needsUser),
          needs_user_reason: childInfo.needsUser ? childInfo.needsUserReason : '',
        });
        liveBoardRaw.push({
          ts: subUpdatedAt || subStartedAt,
          author_id: `sub_${childCid.slice(0, 8)}`,
          author_role: meta.role,
          author_conversation_id: childCid,
          author_status: childRunning ? 'running' : 'done',
          mascot_key: subMascotKey,
          kind: childRunning ? 'update' : 'handoff',
          mentions: ['@orchestrator'],
          body_fr: sanitizeBoardBodyFr(
            childRunning
              ? childInfo.latestActivityFr || 'Working in background on assigned task.'
              : childInfo.finalSnippetFr || missionFr,
            childRunning
              ? 'Working in background on assigned task.'
              : 'Task completed and results handed off to Orchestrator.'
          ),
        });
      }
    }
  }

  return {
    modelName,
    primaryUserTitle,
    latestUserTitle,
    lastArenaTitle,
    workflowGoalTitle,
    workflowGoalSubtitle,
    latestActivityFr,
    latestFocusFr,
    turnStartedAtIso,
    latestSteps: rawUpdateSteps,
    rawUpdateSteps,
    queuedRequests,
    pendingSubRoles,
    sendMsgCounts,
    sendMsgLastTs,
    subagents,
    liveBoardRaw,
    subRoleByCid,
    briefedCids,
    isCancelled,
    cancelTs,
  };
}

/**
 * Exact Swarm `turnEnded()` algorithm on parsed transcript steps:
 * A turn ONLY ended when the newest non-GENERIC step is a PLANNER_RESPONSE
 * with ZERO tool_calls AND no trailing GENERIC tool results.
 * Anything else (USER_INPUT, PLANNER_RESPONSE with tool_calls, trailing GENERIC
 * tool results waiting for the next planner step) means the agent is ACTIVELY WORKING!
 */
export function transcriptTurnEnded(parsed, endExclusive = undefined) {
  if (!Array.isArray(parsed) || parsed.length === 0) return true;
  const end =
    endExclusive === undefined
      ? parsed.length
      : Math.min(parsed.length, Math.max(0, Math.floor(Number(endExclusive) || 0)));
  if (end === 0) return true;
  let trailingResults = 0;
  for (let i = end - 1; i >= 0; i--) {
    const step = parsed[i];
    if (!step || typeof step !== 'object') return false;
    if (step.type === 'GENERIC') {
      trailingResults += 1;
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return calls.length === 0 && trailingResults === 0;
  }
  return true;
}

const MAX_NEEDS_USER_REASON_LEN = 64;

const TERMINAL_AGENT_STATUS_RE = /^(?:done|completed|complete|approved|skipped|pending|cancell?ed)$/i;
const EXPLICIT_WAITING_USER_STATUS_RE =
  /(?:waiting_for_user|waiting[-_\s]*for[-_\s]*user|awaiting[-_\s]*user|user[-_\s]*input[-_\s]*required|waiting[-_\s]*input|needs[-_\s]*user)/i;
const EXPLICIT_APPROVAL_STATUS_RE =
  /(?:awaiting[-_\s]*approval|pending[-_\s]*approval|needs[-_\s]*approval|waiting[-_\s]*approval|approval[-_\s]*required)/i;
const EXPLICIT_PERMISSION_STATUS_RE =
  /(?:permission[-_\s]*required|awaiting[-_\s]*permission|pending[-_\s]*permission|needs[-_\s]*permission|waiting[-_\s]*permission)/i;
const EXPLICIT_PAYMENT_STATUS_RE = /(?:payment[-_\s]*required)/i;
const EXPLICIT_BLOCKED_STATUS_RE = /(?:^blocked$|blocked[-_\s]*on[-_\s]*user|blocked[-_\s]*user)/i;

const WAITING_STEP_TYPE_RE =
  /^(?:WAITING_FOR_USER|AWAITING_USER|USER_INPUT_REQUIRED|ASK_USER|ASK_QUESTION|USER_QUESTION|QUESTION|NEEDS_USER)$/i;
const APPROVAL_STEP_TYPE_RE =
  /^(?:APPROVAL_REQUEST|USER_APPROVAL|AWAITING_APPROVAL|PENDING_APPROVAL|CONFIRM_ACTION|CONFIRMATION_REQUEST)$/i;
const PERMISSION_STEP_TYPE_RE = /^(?:PERMISSION_REQUEST|PERMISSION_REQUIRED)$/i;
const PAYMENT_STEP_TYPE_RE = /^(?:PAYMENT_REQUIRED)$/i;
const BLOCKED_STEP_TYPE_RE = /^(?:BLOCKED|BLOCKED_ON_USER)$/i;

const ASK_USER_TOOL_RE = /^(?:ask_question|ask_user|ask_user_question|request_user_input|prompt_user|wait_for_user)$/i;
const APPROVAL_TOOL_RE =
  /^(?:request_approval|user_approval|confirm_action|approve_command|request_confirmation)$/i;
const PERMISSION_TOOL_RE = /^(?:request_permission)$/i;
const READ_LIKE_TOOL_RE =
  /^(?:read_file|view_file|search_web|list_dir|find_by_name|grep_search|read_resource|list_resources)$/i;

const IDLE_OR_CANCEL_TEXT_RE =
  /^(?:ready\b|idle\b|waiting for your next request\b|stopped when run was cancelled\b|run cancelled\b|working\b|analyzing request\b|starting sub-agent\b|completed\b|isolated error\b|stalled and timed out\b)/i;

const APPROVAL_TEXT_RE =
  /\b(?:awaiting (?:your |the |user )?(?:approval|confirmation)|pending (?:user )?(?:approval|confirmation)|requires? (?:your |user )?(?:approval|confirmation)|needs? (?:your |user )?(?:approval|confirmation)|(?:user |manual )?(?:approval|confirmation) (?:required|needed)|waiting for (?:your |the |user )?(?:approval|confirmation)|approve (?:this )?(?:command|action|tool|request|execution|change)|approval_required|awaiting_approval|pending_approval)\b/i;

const PERMISSION_TEXT_RE =
  /\b(?:permission (?:required|needed|prompt|request)|awaiting (?:your |user )?permission|pending (?:user )?permission|requires? (?:your |user )?permission|needs? (?:your |user )?permission|grant permission|permission_required|browser access prompt)\b/i;

const WAITING_USER_TEXT_RE =
  /\b(?:waiting_for_user|waiting for (?:your |the )?(?:user|answer|input|response|reply|feedback|decision)|awaiting (?:your |the |user )?(?:input|answer|response|reply|feedback|decision)|needs? (?:your |user )?(?:input|answer|response|feedback|decision|attention)|requires? (?:your |user )?(?:input|answer|response|feedback|decision)|blocked_on_user|blocked on user|unanswered question|asking (?:you|the user|user) a question)\b/i;

const BLOCKED_GATE_TEXT_RE =
  /(?:^\[?BLOCKED(?:\s*\/\s*[A-Z_]+)?\]?\s*[:\-]|\b(?:blocked\s*\/\s*payment_required|payment_required|complete the payment|captcha|verify you are human|anti-bot challenge|please (?:sign in|log in|authenticate|complete login)|(?:login|sign[- ]in|authentication) required|re-?authenticate|reconnect (?:in|your) (?:plugins? manager|account)|missing (?:api key|credentials|auth token)|user declined|user intervention|manual (?:action|intervention) required|(?:requires?|needs?) (?:your |user |manual )?(?:action|intervention))\b)/i;

const BLOCKED_ERROR_TEXT_RE =
  /\b(?:blocked|user intervention|manual (?:action|intervention|fix|step) required|requires? (?:your |user |manual )?(?:action|intervention)|needs? (?:your |user |manual )?(?:action|intervention)|cannot proceed without|unable to proceed|permission denied|access denied|EACCES|EPERM|unauthorized|401 unauthorized|403 forbidden|invalid (?:api key|credentials|token)|expired (?:token|credentials)|quota (?:exhausted|exceeded))\b/i;

const DONE_GENERIC_SENTINEL_RE =
  /^(?:\[?(?:WAITING_FOR_USER|AWAITING_APPROVAL|APPROVAL_REQUIRED|PERMISSION_REQUIRED|BLOCKED(?:\s*\/\s*PAYMENT_REQUIRED)?|PAYMENT_REQUIRED|NEEDS_USER)\]?(?:\s*[:\-]|\s|$)|Awaiting (?:your |the |user )?(?:approval|permission|input|confirmation)\b|Waiting for (?:your |the )?(?:user|answer|input|approval)\b|Permission required\b)/i;

function formatNeedsUserReason(raw, fallback = 'Needs your input') {
  let s = stripLongDashes(String(raw || ''))
    .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/\r?\n[\s\S]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:;,\-|·]+|[\s:;,|·]+$/g, '')
    .trim();
  if (!s) s = stripLongDashes(String(fallback || 'Needs your input')).trim();
  if (s.length <= MAX_NEEDS_USER_REASON_LEN) return s;
  let cut = s.slice(0, MAX_NEEDS_USER_REASON_LEN - 1);
  const sp = cut.lastIndexOf(' ');
  if (sp >= Math.floor(MAX_NEEDS_USER_REASON_LEN * 0.5)) {
    cut = cut.slice(0, sp);
  }
  cut = cut.replace(/[\s,;:\-(["']+$/, '').trim();
  return cut ? `${cut}…` : `${s.slice(0, MAX_NEEDS_USER_REASON_LEN - 1).trim()}…`;
}

function classifyNeedsUserStatus(rawStatus) {
  const st = String(rawStatus || '').trim();
  if (!st) return null;
  if (EXPLICIT_PAYMENT_STATUS_RE.test(st)) return 'Payment confirmation required';
  if (EXPLICIT_PERMISSION_STATUS_RE.test(st)) return 'Permission required to continue';
  if (EXPLICIT_APPROVAL_STATUS_RE.test(st)) return 'Awaiting your approval';
  if (EXPLICIT_WAITING_USER_STATUS_RE.test(st)) return 'Waiting for your input';
  if (EXPLICIT_BLOCKED_STATUS_RE.test(st)) return 'Blocked and needs your action';
  return null;
}

function classifyNeedsUserText(rawText, includeBlockedErrors = false) {
  const txt = stripLongDashes(String(rawText || '')).replace(/\s+/g, ' ').trim();
  if (!txt || IDLE_OR_CANCEL_TEXT_RE.test(txt)) return null;
  if (EXPLICIT_PAYMENT_STATUS_RE.test(txt) || /\b(?:payment_required|complete the payment)\b/i.test(txt)) {
    return formatNeedsUserReason('Payment confirmation required');
  }
  if (/\b(?:captcha|verify you are human|anti-bot challenge)\b/i.test(txt)) {
    return formatNeedsUserReason('Human verification (CAPTCHA) required');
  }
  if (
    /\b(?:please (?:sign in|log in|authenticate|complete login)|(?:login|sign[- ]in|authentication) required|re-?authenticate|reconnect (?:in|your) (?:plugins? manager|account))\b/i.test(
      txt
    )
  ) {
    return formatNeedsUserReason('Sign-in required to continue');
  }
  if (PERMISSION_TEXT_RE.test(txt)) {
    return formatNeedsUserReason(
      txt.length <= MAX_NEEDS_USER_REASON_LEN ? txt : 'Permission required to continue',
      'Permission required to continue'
    );
  }
  if (APPROVAL_TEXT_RE.test(txt)) {
    return formatNeedsUserReason(
      txt.length <= MAX_NEEDS_USER_REASON_LEN ? txt : 'Awaiting your approval',
      'Awaiting your approval'
    );
  }
  if (WAITING_USER_TEXT_RE.test(txt)) {
    return formatNeedsUserReason(
      txt.length <= MAX_NEEDS_USER_REASON_LEN ? txt : 'Waiting for your input',
      'Waiting for your input'
    );
  }
  if (BLOCKED_GATE_TEXT_RE.test(txt)) {
    return formatNeedsUserReason(txt, 'Blocked and needs your action');
  }
  if (includeBlockedErrors && BLOCKED_ERROR_TEXT_RE.test(txt)) {
    if (/\b(?:permission denied|access denied|EACCES|EPERM|403 forbidden)\b/i.test(txt)) {
      return formatNeedsUserReason('Permission denied, needs your action');
    }
    if (
      /\b(?:unauthorized|401 unauthorized|invalid (?:api key|credentials|token)|expired (?:token|credentials)|missing (?:api key|credentials|auth token))\b/i.test(
        txt
      )
    ) {
      return formatNeedsUserReason('Authentication or credentials required');
    }
    if (/\bquota (?:exhausted|exceeded)\b/i.test(txt)) {
      return formatNeedsUserReason('Quota exhausted, needs your action');
    }
    return formatNeedsUserReason(txt, 'Blocked and needs your intervention');
  }
  return null;
}

function resolveEffectiveToolName(tc) {
  if (!tc || typeof tc !== 'object') return '';
  let name = String(tc.name || '').trim();
  if (name === 'call_mcp_tool') {
    const args = parseToolArg(tc.args, {}) || {};
    if (args.ToolName) {
      name = String(args.ToolName).replace(/^"+|"+$/g, '').trim();
    }
  }
  return name.replace(/^"+|"+$/g, '').trim().toLowerCase();
}

function extractQuestionReasonFromTool(tc) {
  const args = parseToolArg(tc?.args, {}) || {};
  const questions = parseToolArg(args.questions, null);
  if (Array.isArray(questions) && questions.length > 0) {
    const firstQ = questions[0];
    const qText =
      typeof firstQ === 'string'
        ? firstQ
        : String(firstQ?.question || firstQ?.prompt || firstQ?.title || '');
    if (qText.trim()) {
      return formatNeedsUserReason(`Answer needed: ${qText.trim()}`, 'Waiting for your answer');
    }
  }
  const direct = String(args.question || args.prompt || args.message || args.Message || args.title || '').trim();
  if (direct) {
    return formatNeedsUserReason(`Answer needed: ${direct}`, 'Waiting for your answer');
  }
  return 'Waiting for your answer';
}

function detectStepExplicitNeedsUser(step) {
  if (!step || typeof step !== 'object') return null;
  const stepType = String(step.type || '').trim();
  const stepStatus = String(step.status || '').trim();
  const rawContent = stripLongDashes(
    String(step.needs_user_reason || step.reason || step.content || step.message || '').trim()
  );
  const shortContent = rawContent && !IDLE_OR_CANCEL_TEXT_RE.test(rawContent) ? rawContent : '';

  if (step.needs_user === true) {
    return { needs_user: true, needs_user_reason: formatNeedsUserReason(shortContent, 'Needs your input') };
  }
  if (
    step.permission_required === true ||
    step.requires_permission === true ||
    PERMISSION_STEP_TYPE_RE.test(stepType)
  ) {
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(shortContent, 'Permission required to continue'),
    };
  }
  if (
    step.awaiting_approval === true ||
    step.requires_approval === true ||
    step.pending_approval === true ||
    APPROVAL_STEP_TYPE_RE.test(stepType)
  ) {
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(shortContent, 'Awaiting your approval'),
    };
  }
  if (PAYMENT_STEP_TYPE_RE.test(stepType)) {
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(shortContent, 'Payment confirmation required'),
    };
  }
  if (
    step.waiting_for_user === true ||
    step.blocked_on_user === true ||
    WAITING_STEP_TYPE_RE.test(stepType)
  ) {
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(shortContent, 'Waiting for your input'),
    };
  }
  if (BLOCKED_STEP_TYPE_RE.test(stepType)) {
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(shortContent, 'Blocked and needs your action'),
    };
  }

  const statusReason = classifyNeedsUserStatus(stepStatus);
  if (statusReason) {
    if (stepType === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
      const lastTc = step.tool_calls[step.tool_calls.length - 1];
      const toolName = resolveEffectiveToolName(lastTc);
      if (ASK_USER_TOOL_RE.test(toolName)) {
        return { needs_user: true, needs_user_reason: extractQuestionReasonFromTool(lastTc) };
      }
      if (toolName === 'run_command') {
        const args = parseToolArg(lastTc?.args, {}) || {};
        const summary = stripLongDashes(String(args.toolSummary || '').trim());
        return {
          needs_user: true,
          needs_user_reason: summary
            ? formatNeedsUserReason(`Approve: ${summary}`, 'Awaiting command approval')
            : 'Awaiting command approval',
        };
      }
    }
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(shortContent.length <= 120 ? shortContent : '', statusReason),
    };
  }
  return null;
}

const IN_FLIGHT_GENERIC_STATUS_RE = /^(?:running|pending|in_progress|waiting|awaiting)/i;

function getStepCallId(step) {
  const cid = step?.tool_call_id || step?.call_id || step?.toolCallId || step?.callId || step?.id;
  return typeof cid === 'string' && cid.trim() ? cid.trim() : '';
}

function findPendingToolCalls(lastPlanner, trailingSteps) {
  const calls = Array.isArray(lastPlanner?.tool_calls) ? lastPlanner.tool_calls : [];
  if (calls.length === 0) return [];
  const completedGenerics = trailingSteps.filter(
    (s) => s.type === 'GENERIC' && !IN_FLIGHT_GENERIC_STATUS_RE.test(String(s.status || '').trim())
  );
  if (completedGenerics.length === 0) return calls;

  const answeredIds = new Set();
  const answeredToolNames = new Map();
  for (const g of completedGenerics) {
    const cid = g.tool_call_id || g.call_id || g.toolCallId || g.callId;
    if (typeof cid === 'string' && cid.trim()) answeredIds.add(cid.trim());
    const tName = String(g.tool_name || g.toolName || g.name || '').trim().toLowerCase();
    if (tName) answeredToolNames.set(tName, (answeredToolNames.get(tName) || 0) + 1);
  }
  if (answeredIds.size > 0) {
    const remaining = calls.filter((tc) => {
      const tid = String(tc?.id || tc?.tool_call_id || tc?.call_id || tc?.toolCallId || tc?.callId || '').trim();
      return !tid || !answeredIds.has(tid);
    });
    if (remaining.length > 0 || completedGenerics.length < calls.length) {
      return remaining;
    }
    return [];
  }

  if (completedGenerics.length >= calls.length) return [];

  if (answeredToolNames.size > 0) {
    const consumed = new Map(answeredToolNames);
    const remaining = [];
    for (const tc of calls) {
      const eff = resolveEffectiveToolName(tc);
      const count = eff ? consumed.get(eff) || 0 : 0;
      if (count > 0) {
        consumed.set(eff, count - 1);
      } else {
        remaining.push(tc);
      }
    }
    return remaining;
  }

  return calls;
}

function detectPendingToolCallNeedsUser(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const toolName = resolveEffectiveToolName(tc);
  const args = parseToolArg(tc.args, {}) || {};

  if (ASK_USER_TOOL_RE.test(toolName)) {
    return { needs_user: true, needs_user_reason: extractQuestionReasonFromTool(tc) };
  }
  if (PERMISSION_TOOL_RE.test(toolName)) {
    const detail = String(args.reason || args.message || args.permission || '').trim();
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(detail, 'Permission required to continue'),
    };
  }
  if (APPROVAL_TOOL_RE.test(toolName)) {
    const detail = String(args.reason || args.message || args.title || args.action || '').trim();
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(detail, 'Awaiting your approval'),
    };
  }

  const tcStatusReason = classifyNeedsUserStatus(tc.status);
  const hasFlag =
    tc.needs_user === true ||
    tc.waiting_for_user === true ||
    tc.awaiting_approval === true ||
    tc.requires_approval === true ||
    tc.permission_required === true ||
    tc.blocked_on_user === true ||
    args.BlockedOnUser === true ||
    args.blocked_on_user === true ||
    args.requires_approval === true ||
    args.awaiting_approval === true;

  if (tcStatusReason || hasFlag) {
    if (toolName === 'run_command') {
      const summary = stripLongDashes(String(args.toolSummary || '').trim());
      return {
        needs_user: true,
        needs_user_reason: summary
          ? formatNeedsUserReason(`Approve: ${summary}`, 'Awaiting command approval')
          : 'Awaiting command approval',
      };
    }
    const detail = String(
      tc.needs_user_reason || args.Message || args.message || args.reason || args.prompt || ''
    ).trim();
    const fallback =
      tc.permission_required === true
        ? 'Permission required to continue'
        : tc.awaiting_approval === true ||
            tc.requires_approval === true ||
            args.requires_approval === true ||
            args.awaiting_approval === true
          ? 'Awaiting your approval'
          : tcStatusReason || 'Waiting for your input';
    return {
      needs_user: true,
      needs_user_reason: formatNeedsUserReason(detail.length <= 120 ? detail : '', fallback),
    };
  }
  return null;
}

function countNeedsUserAgents(agents) {
  if (!Array.isArray(agents)) return 0;
  let count = 0;
  for (const ag of agents) {
    if (ag && ag.needs_user === true) count += 1;
  }
  return count;
}

function needsUserFingerprint(agents) {
  if (!Array.isArray(agents) || agents.length === 0) return '0:';
  const flagged = [];
  for (const ag of agents) {
    if (ag && ag.needs_user === true) {
      flagged.push(`${ag.id || ''}=${ag.needs_user_reason || ''}`);
    }
  }
  return `${flagged.length}:${flagged.join('|')}`;
}

/**
 * Pure detector determining whether an agent currently needs user input, approval,
 * permission, or manual intervention on a blocked error.
 * Strictly avoids false positives on finished turns, cancelled runs, and normal
 * in-flight non-blocking tool calls.
 */
export function detectAgentNeedsUser(steps, status = '', lastAction = '') {
  const none = { needs_user: false, needs_user_reason: '' };
  const rawStatus = String(status || '').trim();
  const statusLow = rawStatus.toLowerCase();

  if (TERMINAL_AGENT_STATUS_RE.test(statusLow) || isCancelStatus(statusLow)) {
    return none;
  }

  const isErrorLikeStatus = statusLow === 'error' || statusLow === 'failed';
  const explicitStatusReason = classifyNeedsUserStatus(rawStatus);
  const stepList = Array.isArray(steps) ? steps.filter((s) => s && typeof s === 'object') : [];

  if (stepList.length > 0) {
    const hasRawTypes = stepList.some((s) => typeof s.type === 'string' && s.type.length > 0);
    if (!hasRawTypes) {
      const lastEv = stepList[stepList.length - 1];
      if (lastEv.kind === 'message') {
        return explicitStatusReason
          ? { needs_user: true, needs_user_reason: formatNeedsUserReason(explicitStatusReason) }
          : none;
      }
      if (lastEv.kind === 'tool') {
        const toolLow = String(lastEv.rawTool || '').trim().toLowerCase();
        if (ASK_USER_TOOL_RE.test(toolLow)) {
          return { needs_user: true, needs_user_reason: formatNeedsUserReason(lastEv.title, 'Waiting for your answer') };
        }
        if (APPROVAL_TOOL_RE.test(toolLow)) {
          return { needs_user: true, needs_user_reason: formatNeedsUserReason(lastEv.title, 'Awaiting your approval') };
        }
        if (PERMISSION_TOOL_RE.test(toolLow)) {
          return {
            needs_user: true,
            needs_user_reason: formatNeedsUserReason(lastEv.title, 'Permission required to continue'),
          };
        }
      }
      if (lastEv.kind === 'tool_error') {
        const errReason = classifyNeedsUserText(lastEv.text || lastEv.title, isErrorLikeStatus);
        if (errReason) return { needs_user: true, needs_user_reason: errReason };
      }
      if (explicitStatusReason) {
        return {
          needs_user: true,
          needs_user_reason: formatNeedsUserReason(lastAction || explicitStatusReason, explicitStatusReason),
        };
      }
      const actReason = classifyNeedsUserText(lastAction, isErrorLikeStatus);
      if (actReason) return { needs_user: true, needs_user_reason: actReason };
      return none;
    }

    let turnStartIdx = 0;
    for (let i = stepList.length - 1; i >= 0; i--) {
      if (stepList[i].type === 'USER_INPUT') {
        turnStartIdx = i;
        break;
      }
    }
    const turnSteps = stepList.slice(turnStartIdx);
    const lastStep = turnSteps[turnSteps.length - 1];

    if (
      lastStep.type === 'GOAL_CANCELLED' ||
      isCancelStatus(lastStep.status) ||
      ((lastStep.type === 'GENERIC' || lastStep.type === 'SYSTEM_MESSAGE' || lastStep.type === 'ERROR') &&
        /Tool execution was cancel(?:l)?ed|\bGOAL_CANCELLED\b/i.test(String(lastStep.content || '')))
    ) {
      return none;
    }

    const lastStepSignal = detectStepExplicitNeedsUser(lastStep);
    if (lastStepSignal) return lastStepSignal;

    const turnEnded = transcriptTurnEnded(turnSteps);
    if (turnEnded) {
      if (explicitStatusReason) {
        return {
          needs_user: true,
          needs_user_reason: formatNeedsUserReason(lastAction || explicitStatusReason, explicitStatusReason),
        };
      }
      if (isErrorLikeStatus) {
        const errAct = classifyNeedsUserText(lastAction, true);
        if (errAct) return { needs_user: true, needs_user_reason: errAct };
      }
      return none;
    }

    let lastPlannerIdx = -1;
    for (let i = turnSteps.length - 1; i >= 0; i--) {
      if (turnSteps[i].type === 'PLANNER_RESPONSE') {
        lastPlannerIdx = i;
        break;
      }
    }
    const lastPlanner = lastPlannerIdx >= 0 ? turnSteps[lastPlannerIdx] : null;
    const trailingSteps =
      lastPlannerIdx >= 0
        ? turnSteps.slice(lastPlannerIdx + 1)
        : turnSteps.filter((s) => s.type !== 'USER_INPUT');

    const plannerCalls = Array.isArray(lastPlanner?.tool_calls) ? lastPlanner.tool_calls : [];
    const allCallsReadLike =
      plannerCalls.length > 0 && plannerCalls.every((tc) => READ_LIKE_TOOL_RE.test(resolveEffectiveToolName(tc)));
    const toolNameByCallId = new Map();
    for (const tc of plannerCalls) {
      const tid = getStepCallId(tc);
      if (tid) toolNameByCallId.set(tid, resolveEffectiveToolName(tc));
    }

    const resolvedCallIds = new Set();
    let completedGenericCount = 0;
    for (const st of trailingSteps) {
      if (st.type === 'GENERIC' && /^done$/i.test(String(st.status || '').trim())) {
        completedGenericCount += 1;
        const cid = st.tool_call_id || st.call_id || st.toolCallId || st.callId;
        if (typeof cid === 'string' && cid.trim()) resolvedCallIds.add(cid.trim());
      }
    }
    const isParallelBatch = plannerCalls.length > 1;

    for (let i = trailingSteps.length - 1; i >= 0; i--) {
      const st = trailingSteps[i];
      const stStat = String(st.status || '').trim();
      const isGenericDone = st.type === 'GENERIC' && /^done$/i.test(stStat);
      const stCallId =
        typeof (st.tool_call_id || st.call_id || st.toolCallId || st.callId) === 'string'
          ? String(st.tool_call_id || st.call_id || st.toolCallId || st.callId).trim()
          : '';
      if (!isGenericDone && stCallId && resolvedCallIds.has(stCallId)) {
        continue;
      }

      const explicit = detectStepExplicitNeedsUser(st);
      if (explicit) return explicit;

      const content = stripLongDashes(String(st.content || st.message || st.error || '').trim());
      if (content) {
        const stepToolName =
          (stCallId && toolNameByCallId.get(stCallId)) ||
          String(st.tool_name || st.toolName || '').trim().toLowerCase();
        const stepIsReadLike = allCallsReadLike || (stepToolName ? READ_LIKE_TOOL_RE.test(stepToolName) : false);

        if (st.type === 'ERROR' || st.type === 'SYSTEM_MESSAGE') {
          const reason = classifyNeedsUserText(content.slice(0, 500), st.type === 'ERROR' || isErrorLikeStatus);
          if (reason) return { needs_user: true, needs_user_reason: reason };
        } else if (st.type === 'GENERIC') {
          const isGenericError = st.is_error === true || /^error$/i.test(stStat);
          if (isGenericError) {
            const reason = classifyNeedsUserText(content.slice(0, 500), isErrorLikeStatus);
            if (reason) return { needs_user: true, needs_user_reason: reason };
          } else if (!stepIsReadLike && content.length <= 400 && !/^(?:Showing lines \d|1:\s)/.test(content)) {
            if (!isGenericDone) {
              const reason = classifyNeedsUserText(content, false);
              if (reason) return { needs_user: true, needs_user_reason: reason };
            } else if (DONE_GENERIC_SENTINEL_RE.test(content)) {
              const reason = classifyNeedsUserText(content, true);
              if (reason) return { needs_user: true, needs_user_reason: reason };
            }
          }
        }
      }

      if (isGenericDone && (!isParallelBatch || completedGenericCount >= plannerCalls.length)) break;
    }

    const pendingCalls = lastPlanner ? findPendingToolCalls(lastPlanner, trailingSteps) : [];
    for (const tc of pendingCalls) {
      const tcSignal = detectPendingToolCallNeedsUser(tc);
      if (tcSignal) return tcSignal;
    }

    if (explicitStatusReason) {
      return {
        needs_user: true,
        needs_user_reason: formatNeedsUserReason(
          pendingCalls.length > 0 ? lastAction || explicitStatusReason : explicitStatusReason,
          explicitStatusReason
        ),
      };
    }

    if (pendingCalls.length > 0 || isErrorLikeStatus) {
      const actReason = classifyNeedsUserText(lastAction, isErrorLikeStatus);
      if (actReason) return { needs_user: true, needs_user_reason: actReason };
    }

    return none;
  }

  if (explicitStatusReason) {
    const actReason = classifyNeedsUserText(lastAction, true);
    return {
      needs_user: true,
      needs_user_reason: actReason || formatNeedsUserReason(explicitStatusReason),
    };
  }
  const actReason = classifyNeedsUserText(lastAction, isErrorLikeStatus);
  if (actReason) {
    return { needs_user: true, needs_user_reason: actReason };
  }
  return none;
}

/**
 * Builds an instant live snapshot directly from the active conversation's own
 * transcript.jsonl + Antigravity live DB status (100 % Swarm-grade real-time detection!),
 * strictly isolated to `convId` (never leaking any other chat).
 */
export function buildLiveConversationSnapshot(convId) {
  if (!convId || !isValidConvId(convId)) return null;
  const trPath = join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const tk = isInsideDir(BRAIN_DIR, trPath) ? statKey(trPath) : '';
  const dbRow = getConversationDbStatus(convId);
  const dbStatusRaw = String(dbRow?.status || '');
  const dbWaitingUser = Boolean(classifyNeedsUserStatus(dbStatusRaw));
  const dbRunning = Boolean(
    dbRow &&
      (dbStatusRaw.includes('RUNNING') || Number(dbRow.not_fully_idle || 0) === 1)
  );
  const chatTitle = getConversationTitle(convId);
  const dbChildren = getRecentChildSubagentsFromDb(convId, 30);
  const dbChildMap = new Map(dbChildren.map((r) => [String(r.conversation_id || '').trim(), r]));

  const prevHit = _liveChatCache.get(convId);
  const knownChildIds = new Set([
    ...dbChildMap.keys(),
    ...(prevHit?.subConvIds || []),
  ]);
  const childSigParts = [];
  for (const cid of [...knownChildIds].sort()) {
    if (!cid || !isValidConvId(cid)) continue;
    const cTr = join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
    const cTk = isInsideDir(BRAIN_DIR, cTr) ? statKey(cTr) : '';
    const cRow = dbChildMap.get(cid);
    const cDb = cRow
      ? `${cRow.status || ''}:${cRow.not_fully_idle || 0}:${cRow.step_count || 0}:${cRow.title || ''}`
      : '';
    childSigParts.push(`${cid}=${cTk}|${cDb}`);
  }
  const childSig = childSigParts.join(',');
  const cacheKey = `${tk}|${dbRunning ? 'R' : 'I'}|${dbStatusRaw}|${Number(dbRow?.not_fully_idle || 0)}|${chatTitle}|${childSig}`;
  if (prevHit && prevHit.key === cacheKey && (!prevHit.expiresAt || Date.now() < prevHit.expiresAt)) {
    return prevHit.snap;
  }

  let mtimeMs = 0;
  let headTitle = '';
  let lastArenaTitle = '';
  let latestUserTitle = '';
  let workflowGoalTitle = '';
  let workflowGoalSubtitle = '';
  let latestActivityFr = '';
  let latestFocusFr = '';
  let isRunning = dbRunning || dbWaitingUser;
  let isCancelled = false;
  let turnEnded = true;
  let stepCount = 0;
  let modelName = 'Gemini 4';
  let startedAtIso = new Date().toISOString();
  let turnStartedAtIso = '';
  let lastStepAtIso = '';
  let rawUpdateSteps = null;
  let queuedRequests = [];
  let sendMsgCounts = new Map();
  let sendMsgLastTs = new Map();
  let subagents = [];
  let liveBoardRaw = [];
  let subRoleByCid = new Map();
  let briefedCids = new Set();
  let leadNeeds = dbWaitingUser
    ? detectAgentNeedsUser([], dbStatusRaw, '')
    : { needs_user: false, needs_user_reason: '' };

  if (tk) {
    mtimeMs = Number(tk.split(':')[0]) || 0;
    const incTr = readTranscriptStepsIncremental(trPath, { copySteps: false });
    const parsed = incTr.parsedSteps;
    let step0 = !incTr.truncated && parsed.length > 0 ? parsed[0] : null;
    if (!step0) {
      const s0Key = `${trPath}|${incTr.headFingerprint || tk}`;
      if (_transcriptStep0Cache.has(s0Key)) {
        step0 = _transcriptStep0Cache.get(s0Key);
      } else {
        let headTxt = readHeadBytes(trPath, 6144);
        let nlPos = headTxt.indexOf('\n');
        if (nlPos === -1 && incTr.size > 6144) {
          headTxt = readHeadBytes(trPath, 131072);
          nlPos = headTxt.indexOf('\n');
        }
        const firstLine = (nlPos !== -1 ? headTxt.slice(0, nlPos) : headTxt).replace(/\r$/, '');
        step0 = safeJsonParse(firstLine, null);
        _transcriptStep0Cache.set(s0Key, step0);
      }
    }
    if (step0?.created_at) startedAtIso = step0.created_at;
    if (step0?.content) headTitle = cleanUserPromptTitle(step0.content);

    if (parsed.length > 0) {
      const last = parsed[parsed.length - 1];
      stepCount = Number(last.step_index || parsed.length);
      lastStepAtIso = last.created_at || (mtimeMs ? new Date(mtimeMs).toISOString() : '');
      const recentAgeMs = Date.now() - mtimeMs;
      turnEnded = transcriptTurnEnded(parsed);
      // Match Swarm identically: active if DB says RUNNING OR transcript turn hasn't ended (within 10 min safety window)
      isRunning = dbRunning || dbWaitingUser || (!turnEnded && recentAgeMs < 10 * 60 * 1000);

      const tel = extractLiveTranscriptTelemetry(parsed, {
        convId,
        isRunning,
        dbChildMap,
        initialModel: modelName,
      });
      modelName = tel.modelName;
      latestUserTitle = tel.latestUserTitle;
      lastArenaTitle = tel.lastArenaTitle;
      workflowGoalTitle = tel.workflowGoalTitle || '';
      workflowGoalSubtitle = tel.workflowGoalSubtitle || '';
      latestActivityFr = tel.latestActivityFr;
      latestFocusFr = tel.latestFocusFr;
      turnStartedAtIso = tel.turnStartedAtIso;
      rawUpdateSteps = tel.rawUpdateSteps;
      queuedRequests = tel.queuedRequests;
      sendMsgCounts = tel.sendMsgCounts;
      sendMsgLastTs = tel.sendMsgLastTs || new Map();
      subagents = tel.subagents;
      liveBoardRaw = tel.liveBoardRaw;
      subRoleByCid = tel.subRoleByCid;
      briefedCids = tel.briefedCids;
      isCancelled = Boolean(tel.isCancelled && !dbRunning);
      if (isCancelled) {
        isRunning = false;
      }
      leadNeeds = isCancelled
        ? { needs_user: false, needs_user_reason: '' }
        : detectAgentNeedsUser(
            parsed,
            dbWaitingUser ? dbStatusRaw : (isRunning ? 'running' : 'paused'),
            latestActivityFr || latestFocusFr
          );

      // Immediate lookahead: materialize in-flight invoke_subagent calls before GENERIC confirmation arrives
      if (!isCancelled && tel.pendingSubRoles.length > 0 && (isRunning || !turnEnded)) {
        tel.pendingSubRoles.forEach((meta, idx) => {
          const missionFr = summarizeSubagentMissionFr(meta.role, meta.prompt);
          subagents.push({
            id: `sub_pending_${idx}`,
            stage_id: 's2_tournoi',
            raw_stage: 'subagent_pending',
            role: meta.role,
            mascot_key: inferMascotKey(meta.role, 's2_tournoi', 'subagent_pending', `sub_pending_${idx}`),
            model: modelName,
            status: 'running',
            started_at: meta.ts || lastStepAtIso || new Date().toISOString(),
            finished_at: null,
            updated_at: lastStepAtIso || meta.ts || new Date().toISOString(),
            duration_s: null,
            conversation_id: null,
            live_action_fr: 'Starting sub-agent...',
            detail_fr: missionFr,
            summary_fr: missionFr,
            step_count: 1,
            exchange_count: 1,
            is_pending_launch: true,
            needs_user: false,
            needs_user_reason: '',
          });
        });
      }
    }
  }

  // Always merge real child sub-agents directly from Antigravity's conversation_summaries.db
  // so sub-agents never disappear when transcript.jsonl grows past 220 KB or compacts!
  const seenSubCids = new Set(subagents.map((s) => s.conversation_id).filter(Boolean));
  for (const row of [...dbChildren].reverse()) {
    const childCid = String(row.conversation_id || '').trim();
    if (!childCid || seenSubCids.has(childCid)) continue;
    seenSubCids.add(childCid);
    const roleFromBlob = extractSubagentRoleFromRawSummary(row.raw_summary, row.agent_name);
    const roleLabel =
      roleFromBlob ||
      stripLongDashes(String(row.title || '').trim()) ||
      stripLongDashes(String(row.agent_name || 'Sub-agent').trim());
    const childInfo = inspectChildSubagent(childCid, row);
    const childRunning = !isCancelled && childInfo.running;
    const rawMod = String(row.last_modified_time || '').trim().replace(' ', 'T');
    const parsedMod = rawMod ? Date.parse(rawMod) : NaN;
    const startedIso = childInfo.startedIso;
    const updatedIso =
      childInfo.lastStepIso ||
      (childInfo.mtimeMs
        ? new Date(childInfo.mtimeMs).toISOString()
        : Number.isFinite(parsedMod)
          ? new Date(parsedMod).toISOString()
          : startedIso || new Date().toISOString());
    const startMs = startedIso ? Date.parse(startedIso) : NaN;
    const lastStepMs = childInfo.lastStepIso ? Date.parse(childInfo.lastStepIso) : NaN;
    const endMs = Number.isFinite(lastStepMs) ? lastStepMs : childInfo.mtimeMs || parsedMod;
    let durS = null;
    if (!childRunning && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      const diffS = Math.round((endMs - startMs) / 1000);
      if (diffS >= 1 && diffS <= 3600) durS = diffS;
    }
    const missionFr = summarizeSubagentMissionFr(roleLabel, childInfo.firstPrompt);
    const exchCount = 1 + (sendMsgCounts.get(childCid) || 0) + (childRunning ? 0 : 1);
    subRoleByCid.set(childCid, roleLabel);
    const dbMascotKey = inferMascotKey(roleLabel, 's2_tournoi', 'subagent', `sub_${childCid.slice(0, 8)}`);
    if (!briefedCids.has(childCid)) {
      briefedCids.add(childCid);
      liveBoardRaw.push({
        ts: startedIso || updatedIso,
        author_id: 'live_lead',
        author_role: 'Orchestrator',
        author_conversation_id: convId,
        author_status: isRunning ? 'running' : 'paused',
        mascot_key: 'directeur',
        kind: 'brief',
        mentions: [toMentionHandle(roleLabel)],
        body_fr: sanitizeBoardBodyFr(missionFr, `Task assigned to ${roleLabel}.`),
      });
    }
    liveBoardRaw.push({
      ts: updatedIso,
      author_id: `sub_${childCid.slice(0, 8)}`,
      author_role: roleLabel,
      author_conversation_id: childCid,
      author_status: childRunning ? 'running' : 'done',
      mascot_key: dbMascotKey,
      kind: childRunning ? 'update' : 'handoff',
      mentions: ['@orchestrator'],
      body_fr: sanitizeBoardBodyFr(
        childRunning
          ? childInfo.latestActivityFr || 'Working in background on assigned task.'
          : childInfo.finalSnippetFr || missionFr,
        childRunning
          ? 'Working in background on assigned task.'
          : 'Task completed and results handed off to Orchestrator.'
      ),
    });
    const childNeedsUser = !isCancelled && Boolean(childInfo.needsUser);
    subagents.push({
      id: `sub_${childCid.slice(0, 8)}`,
      stage_id: 's2_tournoi',
      raw_stage: 'subagent',
      role: roleLabel,
      mascot_key: dbMascotKey,
      model: modelName,
      status: childRunning ? 'running' : childInfo.cancelled || (isCancelled && childInfo.running) ? 'paused' : 'done',
      started_at: startedIso || updatedIso,
      finished_at: childRunning ? null : updatedIso,
      updated_at: updatedIso,
      duration_s: durS,
      conversation_id: childCid,
      live_action_fr: childRunning ? childInfo.latestActivityFr || 'Working in background' : '',
      detail_fr: childRunning && childInfo.latestActivityFr ? childInfo.latestActivityFr : missionFr,
      summary_fr: missionFr,
      final_snippet_fr: childInfo.finalSnippetFr || '',
      step_count: childInfo.stepCount || Number(row.step_count || 1),
      exchange_count: exchCount,
      needs_user: childNeedsUser,
      needs_user_reason: childNeedsUser ? childInfo.needsUserReason : '',
    });
  }

  // Materialize reactivated subagents targeted via send_message even if they originated in an earlier run
  for (const [recCid] of sendMsgCounts.entries()) {
    if (!recCid || recCid === convId || !isValidConvId(recCid) || seenSubCids.has(recCid)) continue;
    const childInfo = inspectChildSubagent(recCid, dbChildMap.get(recCid) || null);
    if (!childInfo.tk) continue;
    seenSubCids.add(recCid);
    const childRunning = !isCancelled && childInfo.running;
    const msgTs = sendMsgLastTs.get(recCid) || '';
    const startedIso = childInfo.startedIso || msgTs;
    const updatedIso =
      childInfo.lastStepIso ||
      (childInfo.mtimeMs ? new Date(childInfo.mtimeMs).toISOString() : '') ||
      msgTs ||
      startedIso ||
      new Date().toISOString();
    const startMs = startedIso ? Date.parse(startedIso) : NaN;
    const lastStepMs = childInfo.lastStepIso ? Date.parse(childInfo.lastStepIso) : NaN;
    const endMs = Number.isFinite(lastStepMs) ? lastStepMs : childInfo.mtimeMs;
    let durS = null;
    if (!childRunning && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      const diffS = Math.round((endMs - startMs) / 1000);
      if (diffS >= 1 && diffS <= 3600) durS = diffS;
    }
    const roleLabel =
      subRoleByCid.get(recCid) ||
      getConversationTitle(recCid) ||
      'Sub-agent';
    const missionFr = summarizeSubagentMissionFr(roleLabel, childInfo.firstPrompt);
    const exchCount = 1 + (sendMsgCounts.get(recCid) || 0) + (childRunning ? 0 : 1);
    subRoleByCid.set(recCid, roleLabel);
    const recMascotKey = inferMascotKey(roleLabel, 's2_tournoi', 'subagent', `sub_${recCid.slice(0, 8)}`);
    liveBoardRaw.push({
      ts: updatedIso,
      author_id: `sub_${recCid.slice(0, 8)}`,
      author_role: roleLabel,
      author_conversation_id: recCid,
      author_status: childRunning ? 'running' : 'done',
      mascot_key: recMascotKey,
      kind: childRunning ? 'update' : 'handoff',
      mentions: ['@orchestrator'],
      body_fr: sanitizeBoardBodyFr(
        childRunning
          ? childInfo.latestActivityFr || 'Working in background on assigned task.'
          : childInfo.finalSnippetFr || missionFr,
        childRunning
          ? 'Working in background on assigned task.'
          : 'Task completed and results handed off to Orchestrator.'
      ),
    });
    const childNeedsUser = !isCancelled && Boolean(childInfo.needsUser);
    subagents.push({
      id: `sub_${recCid.slice(0, 8)}`,
      stage_id: 's2_tournoi',
      raw_stage: 'subagent',
      role: roleLabel,
      mascot_key: recMascotKey,
      model: modelName,
      status: childRunning ? 'running' : childInfo.cancelled || (isCancelled && childInfo.running) ? 'paused' : 'done',
      started_at: startedIso || updatedIso,
      finished_at: childRunning ? null : updatedIso,
      updated_at: updatedIso,
      last_messaged_at: msgTs,
      duration_s: durS,
      conversation_id: recCid,
      live_action_fr: childRunning ? childInfo.latestActivityFr || 'Working in background' : '',
      detail_fr: childRunning && childInfo.latestActivityFr ? childInfo.latestActivityFr : missionFr,
      summary_fr: missionFr,
      final_snippet_fr: childInfo.finalSnippetFr || '',
      step_count: childInfo.stepCount || 1,
      exchange_count: exchCount,
      needs_user: childNeedsUser,
      needs_user_reason: childNeedsUser ? childInfo.needsUserReason : '',
    });
  }

  // If the turn was cancelled, park any previously running sub-agents cleanly to paused
  if (isCancelled) {
    for (const s of subagents) {
      if (s.status === 'running') {
        s.status = 'paused';
        s.live_action_fr = '';
        if (!s.detail_fr) s.detail_fr = 'Stopped when run was cancelled';
      }
      s.needs_user = false;
      s.needs_user_reason = '';
    }
  }

  // Recompute exact exchange counts AFTER scanning all parent messages (including send_message emitted after GENERIC)
  for (const s of subagents) {
    if (s.conversation_id) {
      const sent = sendMsgCounts.get(s.conversation_id) || 0;
      s.exchange_count = 1 + sent + (s.status === 'running' ? 0 : 1);
      const lastMsg = sendMsgLastTs.get(s.conversation_id);
      if (lastMsg && !s.last_messaged_at) s.last_messaged_at = lastMsg;
    }
  }

  // Never drop active running or needs_user subagents when trimming history
  const runningSubs = subagents.filter((s) => s.status === 'running');
  const activeSubs = subagents.filter((s) => s.status === 'running' || s.needs_user === true);
  const otherSubs = subagents.filter((s) => s.status !== 'running' && s.needs_user !== true);
  const keepInactiveCount = Math.max(0, 12 - activeSubs.length);
  const recentSubs = keepInactiveCount > 0 ? [...activeSubs, ...otherSubs.slice(-keepInactiveCount)] : activeSubs;

  const anySubRunning = !isCancelled && runningSubs.length > 0;
  const effectiveRunning = !isCancelled && (isRunning || anySubRunning);
  const status = isCancelled ? 'cancelled' : effectiveRunning ? 'running' : 'paused';
  const leadUpdatedAt = lastStepAtIso || (mtimeMs ? new Date(mtimeMs).toISOString() : new Date().toISOString());

  const leadAgent = {
    id: 'live_lead',
    stage_id: 's1_director',
    raw_stage: 'coordinator',
    role: 'Orchestrator',
    mascot_key: 'directeur',
    model: modelName,
    status: effectiveRunning ? 'running' : 'paused',
    started_at: startedAtIso,
    updated_at: leadUpdatedAt,
    conversation_id: convId,
    live_action_fr: effectiveRunning
      ? latestFocusFr || latestActivityFr || 'Analyzing request and planning next steps'
      : '',
    detail_fr: isCancelled
      ? 'Stopped when run was cancelled'
      : effectiveRunning
        ? latestFocusFr || latestActivityFr || 'Analyzing request and planning next steps'
        : latestActivityFr
          ? `Last action: ${latestActivityFr}`
          : 'Ready · waiting for your next request',
    summary_fr: latestFocusFr || latestActivityFr || 'Orchestrator active in this conversation',
    step_count: stepCount || 1,
    exchange_count: Math.max(1, recentSubs.reduce((acc, s) => acc + (s.exchange_count || 1), 0)),
    needs_user: Boolean(!isCancelled && leadNeeds.needs_user),
    needs_user_reason: !isCancelled && leadNeeds.needs_user ? leadNeeds.needs_user_reason : '',
  };

  const agents = [leadAgent, ...recentSubs];
  const rawTask = latestUserTitle || lastArenaTitle || headTitle || chatTitle || 'FoxSwarm Session';
  const headlineFr = isCancelled
    ? 'Run cancelled'
    : effectiveRunning
      ? latestFocusFr || latestActivityFr || 'Orchestrator active'
      : recentSubs.length > 0
        ? 'Idle · ready to resume'
        : 'Ready · no active sub-agents';

  const activeSubForGoal = runningSubs[runningSubs.length - 1] || null;
  const goal_card = resolveLiveGoalCard({
    rawTask,
    chatTitle,
    workflowGoalTitle,
    workflowGoalSubtitle,
    latestFocusFr,
    latestActivityFr,
    steps: rawUpdateSteps,
    activeSubagent: activeSubForGoal,
    inactiveSubsCount: recentSubs.length,
    effectiveRunning,
    isCancelled,
    queuedRequests,
  });

  const isOrchestratorRoleName = (r) => {
    const low = String(r || '').trim().toLowerCase();
    return !low || low === 'orchestrator' || low === "chef d'orchestre";
  };

  let tasks = [];
  if (Array.isArray(rawUpdateSteps) && rawUpdateSteps.length > 0) {
    tasks = rawUpdateSteps.map((item, idx) => {
      const tTitle = stripLongDashes(String(item?.title || item?.name || item?.step || `Step ${idx + 1}`).trim());
      const tSummary = stripLongDashes(String(item?.summary || item?.detail || '').trim());
      const rawSt = normalizeTaskStatus(item?.status);
      const tStatus = isCancelled && rawSt === 'in_progress' ? 'pending' : rawSt;
      let assignedRole = 'Orchestrator';
      let matchedSub = null;
      if (recentSubs.length > 0) {
        const explicitRole = stripLongDashes(String(item?.agent_role || '').trim());
        if (explicitRole && !isOrchestratorRoleName(explicitRole)) {
          assignedRole = explicitRole;
          const explicitLow = explicitRole.toLowerCase();
          matchedSub =
            recentSubs.find((s) => String(s.role || '').trim().toLowerCase() === explicitLow) || null;
        } else if (!explicitRole) {
          if (tStatus === 'in_progress' && activeSubForGoal) {
            assignedRole = activeSubForGoal.role;
            matchedSub = activeSubForGoal;
          } else {
            const titleLow = tTitle.toLowerCase();
            matchedSub =
              recentSubs.find((s) => {
                const words = String(s.role || '')
                  .toLowerCase()
                  .split(/\s+/)
                  .filter((w) => w.length >= 4);
                return words.some((w) => titleLow.includes(w));
              }) || null;
            assignedRole = matchedSub ? matchedSub.role : 'Orchestrator';
          }
        }
      }
      const isSoloOrOrch = recentSubs.length === 0 || isOrchestratorRoleName(assignedRole);
      const finalRole = isSoloOrOrch ? 'Orchestrator' : assignedRole;
      const defaultMascot = isSoloOrOrch
        ? 'directeur'
        : matchedSub
          ? resolveAgentMascotKey(matchedSub)
          : inferMascotKey(finalRole, '', '', '');
      const mKey = sanitizeMascotKey(item?.mascot_key, defaultMascot);
      return {
        id: `step_${idx}`,
        title: tTitle,
        summary: tSummary,
        status: tStatus,
        agent_role: finalRole,
        mascot_key: mKey,
      };
    });
  } else if (recentSubs.length > 0 && !turnStartedAtIso) {
    tasks = recentSubs.map((s) => ({
      id: s.id,
      title: stripLongDashes(s.role),
      summary: stripLongDashes(s.live_action_fr || s.detail_fr || '').slice(0, 140),
      status:
        s.status === 'running'
          ? 'in_progress'
          : s.status === 'error' || s.status === 'failed'
            ? 'failed'
            : s.status === 'paused' || s.status === 'pending'
              ? 'pending'
              : 'done',
      agent_role: stripLongDashes(s.role),
      mascot_key: resolveAgentMascotKey(s),
    }));
  }

  const effectiveTurnStartIso = turnStartedAtIso || startedAtIso;
  const turnStartMs = effectiveTurnStartIso ? Date.parse(effectiveTurnStartIso) : NaN;
  const turnEndMs = effectiveRunning ? Date.now() : (lastStepAtIso ? Date.parse(lastStepAtIso) : mtimeMs || Date.now());
  const turnElapsedS =
    Number.isFinite(turnStartMs) && Number.isFinite(turnEndMs) && turnEndMs > turnStartMs
      ? Math.min(7200, Math.round((turnEndMs - turnStartMs) / 1000))
      : 0;

  const leadStatusNow = effectiveRunning ? 'running' : 'paused';
  for (const bp of liveBoardRaw) {
    if (bp.author_id === 'live_lead') bp.author_status = leadStatusNow;
    if (bp._recCid && subRoleByCid.has(bp._recCid)) {
      bp.mentions = [toMentionHandle(subRoleByCid.get(bp._recCid))];
    }
  }
  const board_posts = finalizeBoardPosts(liveBoardRaw);

  const needsUserCount = countNeedsUserAgents(agents);
  const subConvIds = [...new Set(recentSubs.map((s) => s.conversation_id).filter(Boolean))];
  const liveEtag = createHash('sha256')
    .update(
      JSON.stringify([
        convId,
        tk,
        status,
        effectiveRunning,
        chatTitle,
        childSig,
        goal_card,
        tasks.map((t) => `${t.title}:${t.status}:${t.mascot_key}:${t.agent_role || ''}:${t.summary || ''}`),
        recentSubs.map(
          (s) =>
            `${s.id}:${s.status}:${s.mascot_key || ''}:${s.live_action_fr || ''}:${s.exchange_count || 1}:${s.updated_at || ''}:${s.last_messaged_at || ''}:${s.needs_user ? 1 : 0}:${s.needs_user_reason || ''}`
        ),
        boardPostsFingerprint(board_posts),
        needsUserCount,
        needsUserFingerprint(agents),
      ])
    )
    .digest('hex')
    .slice(0, 20);

  const snap = {
    run_id: `live_${convId}`,
    parent_conversation_id: convId,
    chat_title: chatTitle || null,
    is_live_chat: true,
    is_demo: false,
    is_legacy_v4: false,
    engine_version: '5.8-studio-proof-live',
    status,
    raw_task: rawTask,
    goal_card,
    tasks,
    board_posts,
    profile: 'studio',
    execution_mode: null,
    active_studios: [],
    active_studio_names: [],
    is_hybrid: false,
    free_ram_gb: null,
    git_enabled: false,
    require_visual_proof: false,
    visual_ab_enabled: false,
    target_score: 93,
    max_rounds: 2,
    live_bar: {
      headline_fr: stripLongDashes(headlineFr).slice(0, 64),
      progress_pct: tasks.length
        ? Math.round((tasks.filter((t) => t.status === 'done').length / tasks.length) * 100)
        : 0,
      active_agents_count: agents.filter((a) => a.status === 'running').length,
      total_agents_count: agents.length,
      started_at: effectiveTurnStartIso,
      updated_at: leadUpdatedAt,
      elapsed_s: turnElapsedS,
      wave: null,
    },
    stages: buildStageDefinitions(false),
    agents,
    needs_user_count: needsUserCount,
    phase_timings: [],
    verdicts: [],
    experiment_log: [],
    current_run_rounds: 0,
    preflight: null,
    ab_decision: null,
    artifacts: [],
    final_render: null,
    jury_notes: [],
    jury_chat_open: false,
    skills_used: [],
    mcp_servers_used: [],
    best_min_score: null,
    best_avg_score: null,
    jury: buildJuryState({ currentRunReady: false }),
    current_run_jury_done: false,
    hide_overview_score: true,
    previous_jury_runs: [],
    live_events_tail: [],
    etag: `live_${liveEtag}`,
  };

  let cacheExpiresAt = 0;
  if (!isCancelled && effectiveRunning && !dbRunning && !dbWaitingUser) {
    if (!turnEnded && mtimeMs > 0) {
      cacheExpiresAt = mtimeMs + 10 * 60 * 1000;
    }
    for (const s of runningSubs) {
      if (!s.conversation_id) continue;
      const cHit = _childInspectCache.get(s.conversation_id);
      if (cHit && cHit.expiresAt > 0 && (!cacheExpiresAt || cHit.expiresAt < cacheExpiresAt)) {
        cacheExpiresAt = cHit.expiresAt;
      }
    }
  }
  _liveChatCache.set(convId, { key: cacheKey, subConvIds, expiresAt: cacheExpiresAt, snap });
  return snap;
}

/**
 * Strictly resolve Arena runs belonging ONLY to `convId` (never leaking other chats' runs,
 * exactly like native Swarm!).
 * Matches:
 * 1. Exact `parent_conversation_id === convId` (all v5.8+ runs)
 * 2. `convId` is a sub-agent conversation of a run (works when viewing a worker chat too!)
 * 3. Legacy v4 runs whose `run_workflow(ScriptPath=...max_quality_arena.py)` tool_call was
 *    actually invoked inside `convId`'s own transcript.jsonl (never mere mentions!).
 * 4. Instant Swarm-style live session (`live_<convId>`) showing the Chef d'orchestre and
 *    any direct sub-agents of THIS chat immediately, even before tournament sub-agents exist!
 */
function findArenaRunsForConversation(rawConvId) {
  if (!rawConvId || !isValidConvId(rawConvId)) return { rootConvId: '', runs: [] };
  const resolvedRoot = resolveRootConversationId(rawConvId);
  const convId = resolvedRoot || rawConvId;
  const allRuns = listRuns();
  if (!allRuns.length) return { rootConvId: convId, runs: [] };

  // 1. Direct v5.8+ parent_conversation_id match (on root OR raw convId)
  const direct = allRuns.filter(
    (r) => r.parent_conversation_id === convId || r.parent_conversation_id === rawConvId
  );
  if (direct.length) {
    const effectiveRoot = direct[0].parent_conversation_id || convId;
    return { rootConvId: effectiveRoot, runs: direct };
  }

  // 2. Check if rawConvId itself is a workflow sub-agent (attach to its parent chat's continuous stream)
  let selfEntry = null;
  for (const candCid of new Set([rawConvId, convId])) {
    if (!candCid || !isValidConvId(candCid)) continue;
    const trPath = join(BRAIN_DIR, candCid, '.system_generated', 'logs', 'transcript.jsonl');
    const k = isInsideDir(BRAIN_DIR, trPath) ? statKey(trPath) : '';
    if (!k) continue;
    const meta = readBrainHeadMeta(candCid, trPath, k);
    if (meta) {
      selfEntry = meta;
      break;
    }
  }
  if (selfEntry) {
    let hit = selfEntry.tagRun ? allRuns.find((r) => r.run_id === selfEntry.tagRun) : null;
    if (!hit) {
      for (const r of allRuns) {
        const snap = buildRawRunSnapshot(r.run_id);
        if (snap && (snap.agents || []).some((a) => a.conversation_id === rawConvId || a.conversation_id === convId)) {
          hit = r;
          break;
        }
      }
    }
    if (hit) {
      const parentRoot = hit.parent_conversation_id;
      if (parentRoot && isValidConvId(parentRoot)) {
        const siblings = allRuns.filter((r) => r.parent_conversation_id === parentRoot);
        return { rootConvId: parentRoot, runs: siblings.length ? siblings : [hit] };
      }
      return { rootConvId: convId, runs: [hit] };
    }
  }

  // 3. Legacy v4 exact parent verification (strictly for legacy runs without parent_conversation_id)
  const legacyRuns = allRuns.filter((r) => !r.parent_conversation_id);
  if (legacyRuns.length === 0) return { rootConvId: convId, runs: [] };

  const trPath = join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const tk = statKey(trPath);
  if (!tk || !isInsideDir(BRAIN_DIR, trPath)) return { rootConvId: convId, runs: [] };

  const matchLegacyRuns = (launchTimes, launchTasks) => {
    if (!launchTimes.length && !launchTasks.length) return [];
    const matched = [];
    for (const r of legacyRuns) {
      const rStart = parseRunStartMs(r.run_id);
      const toks = extractTaskTokens(r.raw_task);
      const primary = toks[0] || '';
      const timeHit = launchTimes.some((lt) => Math.abs(lt - rStart) <= 180 * 1000);
      const taskHit = primary && launchTasks.some((lt) => lt.includes(primary));
      if (timeHit || taskHit) matched.push(r);
    }
    return matched;
  };

  const cached = _parentRunsCache.get(convId);
  if (cached && cached.k === tk) {
    return { rootConvId: convId, runs: matchLegacyRuns(cached.launchTimes, cached.launchTasks) };
  }

  const launchTimes = [];
  const launchTasks = [];
  let fd = -1;
  try {
    const st = statSync(trPath);
    if (st.size > 0 && st.size <= 35 * 1024 * 1024) {
      fd = openSync(trPath, 'r');
      const chunkSize = 262144;
      const chunkBuf = Buffer.allocUnsafe(chunkSize);
      let pos = 0;
      let carry = '';
      const inspectLine = (ln) => {
        if (!ln || !ln.includes('"run_workflow"') || (!ln.includes('max_quality_arena.py') && !ln.includes('foxswarm'))) return;
        const step = safeJsonParse(ln, null);
        if (!step || step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) return;
        for (const tc of step.tool_calls) {
          if (tc?.name !== 'run_workflow') continue;
          const tcArgs = parseToolArg(tc.args, {}) || {};
          const sp = String(tcArgs.ScriptPath || '');
          if (!sp.includes('max_quality_arena.py') && !sp.includes('foxswarm')) continue;
          const tMs = step.created_at ? Date.parse(step.created_at) : 0;
          if (Number.isFinite(tMs) && tMs > 0) launchTimes.push(tMs);
          const wfArgs = parseToolArg(tcArgs.Args, {}) || {};
          const taskTxt = String(wfArgs.task || tcArgs.Description || '').toLowerCase();
          if (taskTxt) launchTasks.push(taskTxt);
        }
      };
      while (pos < st.size) {
        const n = readSync(fd, chunkBuf, 0, Math.min(chunkSize, st.size - pos), pos);
        if (n <= 0) break;
        pos += n;
        const text = carry + chunkBuf.subarray(0, n).toString('utf8');
        const lines = text.split(/\r?\n/);
        carry = lines.pop() || '';
        for (const ln of lines) inspectLine(ln);
      }
      if (carry) inspectLine(carry);
    }
  } catch {
    // ignore
  } finally {
    if (fd !== -1) { try { closeSync(fd); } catch {} }
  }

  _parentRunsCache.set(convId, { k: tk, launchTimes, launchTasks });
  return { rootConvId: convId, runs: matchLegacyRuns(launchTimes, launchTasks) };
}

export function conversationHasFoxSwarmActivity(convId) {
  if (!convId || !isValidConvId(convId)) return false;
  const trPath = join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!isInsideDir(BRAIN_DIR, trPath)) return false;
  const k = statKey(trPath);
  if (!k) return false;
  const cached = _foxswarmTriggerCache.get(convId);
  if (cached && cached.k === k) return cached.hasTrigger;

  let hasTrigger = false;
  try {
    const st = statSync(trPath);
    const sample =
      st.size <= 512 * 1024
        ? readFileSync(trPath, 'utf8')
        : `${readHeadBytes(trPath, 262144)}\n${readTailBytes(trPath, 262144)}`;
    for (const ln of sample.split(/\r?\n/)) {
      if (!ln) continue;
      if (
        !ln.includes('foxswarm') &&
        !ln.includes('max-quality-arena') &&
        !ln.includes('max_quality_arena') &&
        !ln.includes('ARENA_TAG')
      ) {
        continue;
      }
      const step = safeJsonParse(ln, null);
      if (!step) continue;
      if (step.type === 'USER_INPUT') {
        const rawTxt = String(step.content || step.text || '').replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
        if (/(?:^|[\s>])\/(?:foxswarm|max-quality-arena)\b/i.test(rawTxt) || rawTxt.includes('[ARENA_TAG')) {
          hasTrigger = true;
          break;
        }
      } else if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc?.name === 'run_workflow') {
            const tcArgs = parseToolArg(tc.args, {}) || {};
            const sp = String(tcArgs.ScriptPath || '');
            if (sp.includes('foxswarm') || sp.includes('max_quality_arena')) {
              hasTrigger = true;
              break;
            }
          }
        }
        if (hasTrigger) break;
      }
    }
  } catch {
    hasTrigger = false;
  }

  _foxswarmTriggerCache.set(convId, { k, hasTrigger });
  return hasTrigger;
}

export function resolveRunsForConversation(rawConvId) {
  if (!rawConvId || !isValidConvId(rawConvId)) return [];
  const { rootConvId, runs } = findArenaRunsForConversation(rawConvId);
  const convId = rootConvId || resolveRootConversationId(rawConvId) || rawConvId;

  const liveFallback = () => {
    // Strict Swarm parity: only show an active live session if /foxswarm was actually invoked here.
    // Brand-new or regular conversations without /foxswarm return [] so the calm empty state appears.
    if (!conversationHasFoxSwarmActivity(convId) && !conversationHasFoxSwarmActivity(rawConvId)) {
      return [];
    }
    const snap = buildLiveConversationSnapshot(convId);
    if (!snap) return [];
    return [
      {
        run_id: snap.run_id,
        parent_conversation_id: convId,
        chat_title: snap.chat_title || null,
        is_live_chat: true,
        raw_task: snap.raw_task,
        profile: snap.profile,
        execution_mode: snap.execution_mode ?? null,
        engine_version: snap.engine_version,
        status: snap.status,
        active_studios: [],
        active_studio_names: [],
        best_min_score: null,
        needs_user_count: Number(snap.needs_user_count || 0),
        updated_at: snap.live_bar.updated_at || snap.live_bar.started_at,
        mtimeMs: Date.parse(snap.live_bar.updated_at || '') || Date.now(),
        has_live_stream: true,
      },
    ];
  };

  if (!runs.length) return liveFallback();

  const chatTitle = getConversationTitle(convId) || getConversationTitle(rawConvId) || '';
  const runsWithTitle = chatTitle
    ? runs.map((r) => ({ ...r, chat_title: r.chat_title || chatTitle }))
    : runs;
  const contSnap = buildContinuousChatSnapshot(convId, runsWithTitle);
  const maxMtime = runsWithTitle.reduce((m, r) => Math.max(m, Number(r.mtimeMs || 0)), 0);

  const continuousEntry = {
    run_id: `chat_${convId}`,
    parent_conversation_id: convId,
    chat_title: chatTitle || runsWithTitle[0]?.chat_title || null,
    is_continuous_chat: true,
    runs_count: runsWithTitle.length,
    raw_task: contSnap?.raw_task || runsWithTitle[0].raw_task,
    profile: contSnap?.profile || runsWithTitle[0].profile || 'studio',
    execution_mode: contSnap?.execution_mode ?? runsWithTitle[0]?.execution_mode ?? null,
    engine_version: contSnap?.engine_version || runsWithTitle[0].engine_version || '5.8-studio-proof-live',
    status: contSnap?.status || runsWithTitle[0].status,
    quota_pause: contSnap?.quota_pause || runsWithTitle[0]?.quota_pause || null,
    active_studios: contSnap?.active_studios || runsWithTitle[0].active_studios || [],
    active_studio_names: contSnap?.active_studio_names || runsWithTitle[0].active_studio_names || [],
    best_min_score: contSnap ? contSnap.best_min_score : (runsWithTitle[0].best_min_score ?? null),
    needs_user_count: Number(contSnap?.needs_user_count || 0),
    updated_at: contSnap?.live_bar?.updated_at || runsWithTitle[0].updated_at,
    mtimeMs: maxMtime,
    has_live_stream: true,
  };

  return [continuousEntry, ...runsWithTitle];
}

// Between two events a run may stay silent for as long as one agent is allowed to work:
// the engine stops an agent after 50 min at most (45 min ceiling + 5 min grace).
const RUN_IDLE_MS = 10 * 60 * 1000;
const RUN_ABANDONED_MS = 60 * 60 * 1000;

function hasUnfinishedAgent(events) {
  const open = new Set();
  for (const e of events) {
    const key = e?.data?.agent_key;
    if (!key) continue;
    if (e.type === 'agent_started') open.add(key);
    else if (e.type === 'agent_finished' || e.type === 'agent_stalled') open.delete(key);
  }
  return open.size > 0;
}

export function listRuns(preferredConvId = '') {
  const existingRoots = RUNS_DIRS.filter((d) => existsSync(d));
  if (existingRoots.length === 0) return [];

  const sigParts = [];
  const validDirs = [];
  const seenRunIds = new Set();
  const ptrPathsToRead = [];

  for (const root of existingRoots) {
    const ptrPath = join(root, 'latest_run.json');
    const ptrKey = statKey(ptrPath);
    sigParts.push(`${root}|ptr=${ptrKey}`);
    if (ptrKey) ptrPathsToRead.push(ptrPath);
    const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of dirs) {
      if (!isValidRunId(d.name) || seenRunIds.has(d.name)) continue;
      const full = join(root, d.name);
      const evK = statKey(join(full, 'live_events.jsonl'));
      const stK = statKey(join(full, 'arena_state.json'));
      const cpK = statKey(join(full, 'resume_checkpoint.json'));
      if (!evK && !stK && !cpK) continue;
      seenRunIds.add(d.name);
      sigParts.push(`${d.name}|${evK}|${stK}|${cpK}`);
      validDirs.push({
        name: d.name,
        full,
        evK,
        stK,
        cpK,
        hasLive: Boolean(evK),
        hasState: Boolean(stK),
      });
    }
  }

  // Include parent transcript statKey for potentially running or quota-paused runs so live cancellation invalidates cache immediately
  for (const d of validDirs) {
    const metaK = `${d.evK}|${d.stK}|${d.cpK}`;
    let meta = _runMetaCache.get(d.full);
    if (!meta || meta.k !== metaK) {
      const evs = d.hasLive ? readLiveEventsFile(d.full) : [];
      const st = d.hasState ? readArenaStateFile(d.full) : null;
      const startEv = evs.find((e) => e.type === 'run_started')?.data || {};
      const finishEv = findLast(evs, (e) => isTerminalFinishEvent(e))?.data || null;
      const pCid = startEv.parent_conversation_id || st?.parent_conversation_id || '';
      const isArtCancelled =
        evs.some((e) => e && /^run_cancell?ed$/i.test(String(e.type || ''))) ||
        isCancelStatus(finishEv?.status) ||
        isCancelStatus(st?.status) ||
        isCancelStatus(st?.phase_completed);
      const isPausedQuota = !isArtCancelled && Boolean(extractQuotaPauseInfo(st, evs, d.full));
      const isPotentiallyRunning = Boolean(
        !isArtCancelled && !finishEv && st?.phase_completed !== 'done' && pCid && isValidConvId(pCid)
      );
      meta = { k: metaK, pCid, isPotentiallyRunning, isPausedQuota };
      _runMetaCache.set(d.full, meta);
    }
    if (meta.isPotentiallyRunning) {
      const pTr = join(BRAIN_DIR, meta.pCid, '.system_generated', 'logs', 'transcript.jsonl');
      sigParts.push(`p:${d.name}:${statKey(pTr)}`);
    }
  }

  const now = Date.now();
  const cacheSig = sigParts.join('\n');
  if (
    _runsListCache.key === cacheSig &&
    _runsListCache.runs.length > 0 &&
    (_runsListCache.runningExpiresAt === 0 || now < _runsListCache.runningExpiresAt)
  ) {
    if (!preferredConvId) return _runsListCache.runs;
    return [..._runsListCache.runs].sort((a, b) => {
      const aMatch = a.parent_conversation_id === preferredConvId ? 1 : 0;
      const bMatch = b.parent_conversation_id === preferredConvId ? 1 : 0;
      return bMatch - aMatch;
    });
  }

  const latestPtrs = [];
  for (const ptrPath of ptrPathsToRead) {
    try {
      const parsedPtr = safeJsonParse(readFileSync(ptrPath, 'utf8'), null);
      if (parsedPtr) latestPtrs.push(parsedPtr);
    } catch {
      // ignore transient read errors
    }
  }

  const runs = [];
  const activeUntilByRun = new Map();

  for (const d of validDirs) {
    const full = d.full;
    const hasLive = d.hasLive;
    const hasState = d.hasState;
    const mtimeMs = Math.max(statKeyMtime(d.evK), statKeyMtime(d.stK), statKeyMtime(d.cpK));

    const events = hasLive ? readLiveEventsFile(full) : [];
    const state = hasState ? readArenaStateFile(full) : null;
    const latestPtr = latestPtrs.find((p) => p?.run_id === d.name) || null;

    const startEv = events.find((e) => e.type === 'run_started')?.data || {};
    const finishEv = findLast(events, (e) => isTerminalFinishEvent(e))?.data || null;
    const parentConvId = startEv.parent_conversation_id || state?.parent_conversation_id || null;

    const artifactCancelled =
      events.some((e) => e && /^run_cancell?ed$/i.test(String(e.type || ''))) ||
      isCancelStatus(finishEv?.status) ||
      isCancelStatus(state?.status) ||
      isCancelStatus(state?.phase_completed) ||
      (latestPtr?.run_id === d.name && isCancelStatus(latestPtr?.status));

    const quotaPauseRaw = artifactCancelled ? null : extractQuotaPauseInfo(state, events, full);

    const isFailed =
      !artifactCancelled &&
      (finishEv?.status === 'failed' || finishEv?.status === 'error' || finishEv?.ok === false ||
        state?.status === 'failed' || state?.status === 'error' || state?.status === 'interrupted' ||
        (!quotaPauseRaw && latestPtr?.run_id === d.name && latestPtr?.status === 'failed'));

    const isDone =
      !artifactCancelled &&
      (isFailed ||
        Boolean(finishEv) ||
        state?.phase_completed === 'done' ||
        (!quotaPauseRaw && latestPtr?.run_id === d.name && latestPtr?.status === 'done'));

    const runStartMs = (events[0]?.ts ? Date.parse(events[0].ts) : 0) || parseRunStartMs(d.name) || 0;
    const parentCancel =
      !artifactCancelled && !isDone && parentConvId
        ? detectParentTranscriptCancellation(parentConvId, d.name, runStartMs)
        : { cancelled: false, ts: '' };

    const isCancelled = artifactCancelled || parentCancel.cancelled;
    const quotaPause = !isCancelled && !isDone && !isFailed ? quotaPauseRaw : null;
    const isPausedQuota = Boolean(quotaPause);
    const activeUntilMs = mtimeMs + (hasUnfinishedAgent(events) ? RUN_ABANDONED_MS : RUN_IDLE_MS);
    const isRunning = !isCancelled && !isDone && !isPausedQuota && Date.now() < activeUntilMs;
    if (isRunning) activeUntilByRun.set(d.name, activeUntilMs);

    const rawTask = extractReadableTask(d.name, startEv, state, latestPtr);
    const activeStudios = startEv.active_studios || state?.active_studios || [];

    const latestRoundEv = findLast(events, (e) => isRoundJudgedEvent(e))?.data || null;
    const bestMin =
      finishEv?.best_min_score ??
      state?.final_summary?.best_min_score ??
      state?.best_min_score ??
      (state?.experiment_log?.length ? state.experiment_log[state.experiment_log.length - 1].min_score : null) ??
      latestRoundEv?.min_score ??
      null;

    const engineVersion =
      startEv.engine_version ||
      state?.final_summary?.engine_version ||
      (hasLive ? '5.7-studio-proof-live' : '4.x');

    const executionMode = resolveExecutionMode(startEv, state, events, finishEv);
    runs.push({
      run_id: d.name,
      parent_conversation_id: parentConvId,
      raw_task: rawTask,
      profile: startEv.profile || state?.final_summary?.profile || 'studio',
      execution_mode: executionMode,
      engine_version: engineVersion,
      status: isCancelled
        ? 'cancelled'
        : isPausedQuota
          ? 'paused_quota'
          : isRunning
            ? 'running'
            : isFailed
              ? 'failed'
              : isDone
                ? 'done'
                : 'paused',
      quota_pause: quotaPause,
      active_studios: activeStudios,
      active_studio_names: activeStudios.map(studioLabel),
      best_min_score: bestMin,
      updated_at: state?.updated_at || new Date(mtimeMs).toISOString(),
      mtimeMs,
      has_live_stream: hasLive,
    });
  }

  // Anti-zombie guard: at most ONE run per parent_conversation_id can remain 'running' (supersede older ghosts).
  // Explicitly protect 'paused_quota' runs from anti-zombie failure downgrade.
  const newestRunStartByParent = new Map();
  for (const r of runs) {
    if (!r.parent_conversation_id) continue;
    const stMs = parseRunStartMs(r.run_id) || Number(r.mtimeMs || 0);
    const prev = newestRunStartByParent.get(r.parent_conversation_id) || 0;
    if (stMs > prev) newestRunStartByParent.set(r.parent_conversation_id, stMs);
  }
  for (const r of runs) {
    if (r.status !== 'running' || r.status === 'paused_quota' || !r.parent_conversation_id) continue;
    const stMs = parseRunStartMs(r.run_id) || Number(r.mtimeMs || 0);
    const newestMs = newestRunStartByParent.get(r.parent_conversation_id) || 0;
    if (newestMs > stMs) {
      r.status = 'failed';
    }
  }

  const runSortRank = (s) => (s === 'running' ? 0 : s === 'paused_quota' ? 1 : 2);
  runs.sort((a, b) => {
    const rankDiff = runSortRank(a.status) - runSortRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    return b.mtimeMs - a.mtimeMs;
  });

  let runningExpiresAt = 0;
  for (const r of runs) {
    if (r.status === 'running' && r.mtimeMs > 0) {
      const exp = activeUntilByRun.get(r.run_id);
      if (!runningExpiresAt || exp < runningExpiresAt) runningExpiresAt = exp;
    }
  }
  _runsListCache = { key: cacheSig, runs, runningExpiresAt };
  if (!preferredConvId) return runs;
  return [...runs].sort((a, b) => {
    const aMatch = a.parent_conversation_id === preferredConvId ? 1 : 0;
    const bMatch = b.parent_conversation_id === preferredConvId ? 1 : 0;
    return bMatch - aMatch;
  });
}

function mapStageBucket(stageId, isLegacyV4) {
  const s = String(stageId || '').toLowerCase();
  if (isLegacyV4) {
    if (s.includes('sharpen') || s.includes('reframe')) return 'v4_m1_sharpen';
    if (s.includes('studio') || s.includes('skill')) return 'v4_0_studios';
    if (s.includes('ground')) return 'v4_05_refs';
    if (s.includes('arch') || s.includes('director')) return 'v4_1_arch';
    if (s.includes('compete') || s.includes('semi')) return 'v4_2_tournoi';
    if (s.includes('synth') || s.includes('finale')) return 'v4_3_finale';
    if (s.includes('judge') || s.includes('improve') || s.includes('round')) return 'v4_4_jury';
    if (s.includes('blind') || s.includes('audit')) return 'v4_5_audit';
    return 'v4_4_jury';
  }
  if (s === 's0_init' || s === 'stage_0' || s.startsWith('stage_0_')) return 's0_init';
  if (s === 's1_director' || s.includes('stage_1_director') || s.includes('stage_1_grounding') || s === 'stage_1') return 's1_director';
  if (s === 's2_tournoi' || s.includes('stage_2_compete') || s.includes('stage_2_semi') || s.includes('stage_2_specialist') || s.includes('stage_2_builder') || s.includes('stage_2_single') || s.includes('stage_2_focused') || s.includes('stage_2_worker') || s === 'stage_2' || s === 'specialist') return 's2_tournoi';
  if (s === 's3_fusion_ab' || s.includes('stage_2_synth') || s.includes('stage_2_visual_ab') || s.includes('integrat') || s.includes('fusion')) return 's3_fusion_ab';
  if (s === 's4_jury_vision' || s.includes('stage_3') || s.includes('judge') || s.includes('jury') || s.includes('improve') || s.includes('preflight')) return 's4_jury_vision';
  return 's1_director';
}

const PHASE_TIMING_DEFS = [
  { id: 'prep', label: 'Prep' },
  { id: 'builders', label: 'Builders' },
  { id: 'groups', label: 'Groups' },
  { id: 'integrator', label: 'Integrator' },
  { id: 'jury', label: 'Jury' },
  { id: 'improver', label: 'Improver' },
];

const DIRECT_PHASE_IDS = new Set(PHASE_TIMING_DEFS.map((p) => p.id));

function phaseBucketOfAgent(ag) {
  if (!ag || typeof ag !== 'object') return null;
  if (ag.is_planned || ag.is_historical || ag.is_solo_turn) return null;
  if (ag.status === 'pending') return null;

  const idStr = String(ag.id || '').toLowerCase();
  const rawSt = String(ag.raw_stage || '').toLowerCase();
  const stId = String(ag.stage_id || '').toLowerCase();
  const role = String(ag.role || '').toLowerCase();

  // Skip synthetic 0-token Stage 0 router and live chat coordinator
  if (
    idStr === 'stage_0_core' ||
    idStr === 'live_lead' ||
    rawSt === 'stage_0' ||
    rawSt === 'coordinator' ||
    rawSt === 'historical_coordinator'
  ) {
    return null;
  }

  if (DIRECT_PHASE_IDS.has(rawSt)) return rawSt;
  if (DIRECT_PHASE_IDS.has(stId)) return stId;

  const stageCombined = `${rawSt} ${stId}`;

  // 1. Authoritative explicit raw_stage / stage_id routing (immune to track names containing "jury"/"improver")
  if (rawSt.includes('improve') || stId.includes('improve')) return 'improver';
  if (
    rawSt.includes('stage_2_semi') ||
    stId.includes('stage_2_semi') ||
    /(?:^|[_\-\s])semi(?:$|[_\-\s\d])/.test(stageCombined) ||
    stageCombined.includes('group_synth')
  ) {
    return 'groups';
  }
  if (
    rawSt.includes('stage_2_compete') ||
    stId.includes('stage_2_compete') ||
    rawSt.includes('stage_2_specialist') ||
    rawSt.includes('stage_2_builder') ||
    rawSt.includes('stage_2_single') ||
    rawSt.includes('stage_2_focused') ||
    rawSt.includes('stage_2_worker') ||
    rawSt === 'stage_2' ||
    rawSt === 'specialist' ||
    rawSt === 'subagent' ||
    rawSt === 'subagent_pending'
  ) {
    return 'builders';
  }
  if (
    rawSt.includes('stage_2_synth') ||
    stId.includes('stage_2_synth') ||
    rawSt.includes('visual_ab') ||
    stId.includes('visual_ab') ||
    rawSt.includes('integrat')
  ) {
    return 'integrator';
  }
  if (
    rawSt.includes('judge') ||
    stId.includes('judge') ||
    rawSt.includes('jury') ||
    rawSt.includes('stage_3') ||
    stId.includes('stage_3')
  ) {
    return 'jury';
  }
  if (
    rawSt.includes('stage_1') ||
    stId.includes('stage_1') ||
    rawSt.includes('director') ||
    rawSt.includes('grounding') ||
    rawSt.includes('sharpen')
  ) {
    return 'prep';
  }

  // 2. Bucket stage_id routing (demo / legacy v4 / minimal snapshots)
  if (stId === 's4_jury_vision' || stId === 'v4_4_jury' || stId === 'v4_5_audit') {
    return role.includes('improv') ? 'improver' : 'jury';
  }
  if (stId === 's3_fusion_ab' || stId === 'v4_3_finale') {
    if (
      idStr.startsWith('v4_semi_') ||
      role.includes('semifinal') ||
      role.includes('demi-finaliste') ||
      role.includes('group synth') ||
      role.includes('group integrator')
    ) {
      return 'groups';
    }
    return 'integrator';
  }
  if (stId === 's2_tournoi' || stId === 'v4_2_tournoi') {
    if (
      role.includes('group synth') ||
      role.includes('group integrator') ||
      role.includes('semifinal') ||
      role.includes('demi-finaliste') ||
      role.includes('wave synth')
    ) {
      return 'groups';
    }
    return 'builders';
  }
  if (
    stId === 's1_director' ||
    stId === 's0_init' ||
    stId === 'v4_m1_sharpen' ||
    stId === 'v4_0_studios' ||
    stId === 'v4_05_refs' ||
    stId === 'v4_1_arch'
  ) {
    return 'prep';
  }

  // 3. Fallback role-based routing when stage metadata is absent
  if (role.includes('improv')) return 'improver';
  if (
    role.includes('group synth') ||
    role.includes('group integrator') ||
    role.includes('semifinal') ||
    role.includes('demi-finaliste') ||
    role.includes('wave synth')
  ) {
    return 'groups';
  }
  if (
    /^[vw]\d+\s*·/.test(role) ||
    role.includes('builder') ||
    role.includes('track') ||
    role.includes('piste') ||
    role.includes('specialist')
  ) {
    return 'builders';
  }
  if (
    role.includes('integrat') ||
    role.includes('synthesiz') ||
    role.includes('fusion') ||
    role.includes('champion') ||
    role.includes('finale') ||
    role.includes('visual a/b') ||
    role.includes('selector')
  ) {
    return 'integrator';
  }
  if (
    role.includes('judge') ||
    role.includes('juge') ||
    role.includes('jury') ||
    role.includes('advocate') ||
    role.includes('devil') ||
    role.includes('benchmark')
  ) {
    return 'jury';
  }
  if (
    role.includes('director') ||
    role.includes('directeur') ||
    role.includes('ground') ||
    role.includes('ancrage') ||
    role.includes('sharpen') ||
    role.includes('architect')
  ) {
    return 'prep';
  }
  return null;
}

/** Normalizes engine-reported token usage to { fresh, cached }, or null when nothing was measured. */
export function normalizeAgentTokens(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const read = (key) => {
    const n = Number(raw[key]);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  const fresh = read('input_tokens') + read('output_tokens');
  const cached = read('cache_read_tokens');
  return fresh || cached ? { fresh, cached } : null;
}

/**
 * Computes true wall-clock duration per FoxSwarm phase in chronological order
 * (Prep, Builders, Groups, Integrator, Jury, Improver) without summing parallel CPU durations.
 * Uses max(finished_at) - min(started_at) per phase, falling back to max(duration_s).
 * Returns [{ id, label, duration_s }] strictly for phases >= 1s, plus
 * tokens: { fresh, cached, share_pct } on phases whose agents reported token usage.
 */
export function computePhaseTimings(agents) {
  if (!Array.isArray(agents) || agents.length === 0) return [];
  const buckets = new Map();
  for (const ag of agents) {
    const phaseId = phaseBucketOfAgent(ag);
    if (!phaseId) continue;
    let b = buckets.get(phaseId);
    if (!b) {
      b = { minStartMs: Infinity, maxFinishMs: -Infinity, maxDurS: 0, fresh: 0, cached: 0 };
      buckets.set(phaseId, b);
    }
    const startMs = ag.started_at ? Date.parse(String(ag.started_at)) : NaN;
    const finishMs = ag.finished_at ? Date.parse(String(ag.finished_at)) : NaN;
    if (Number.isFinite(startMs) && startMs > 0 && startMs < b.minStartMs) {
      b.minStartMs = startMs;
    }
    if (Number.isFinite(finishMs) && finishMs > 0 && finishMs > b.maxFinishMs) {
      b.maxFinishMs = finishMs;
    }
    const dur = Number(ag.duration_s);
    if (Number.isFinite(dur) && dur > b.maxDurS) {
      b.maxDurS = dur;
    }
    if (ag.tokens) {
      b.fresh += ag.tokens.fresh;
      b.cached += ag.tokens.cached;
    }
  }

  const freshTotal = [...buckets.values()].reduce((sum, b) => sum + b.fresh, 0);
  const out = [];
  for (const def of PHASE_TIMING_DEFS) {
    const b = buckets.get(def.id);
    if (!b) continue;
    const hasWallSpan =
      Number.isFinite(b.minStartMs) &&
      Number.isFinite(b.maxFinishMs) &&
      b.maxFinishMs > b.minStartMs;
    const spanSec = hasWallSpan ? (b.maxFinishMs - b.minStartMs) / 1000 : 0;
    const rawSec = spanSec >= 1 ? spanSec : b.maxDurS;
    if (!Number.isFinite(rawSec) || rawSec < 1) continue;
    out.push({
      id: def.id,
      label: def.label,
      duration_s: Math.round(rawSec),
      ...(b.fresh > 0
        ? { tokens: { fresh: b.fresh, cached: b.cached, share_pct: Math.round((100 * b.fresh) / freshTotal) } }
        : {}),
    });
  }
  return out;
}

function buildStageDefinitions(isLegacyV4) {
  if (isLegacyV4) {
    return [
      { id: 'v4_m1_sharpen', code: '-1', label: 'Sharpen', explain: 'Refines the initial request with precise domain terminology without inflating scope.' },
      { id: 'v4_0_studios', code: '0', label: 'Studios', explain: 'Automatically detects active studios (UI, 3D, Video, Code) and selects relevant skills.' },
      { id: 'v4_05_refs', code: '0.5', label: 'References', explain: 'Collects real examples (Mobbin, 60fps, Context7, project files) before building.' },
      { id: 'v4_1_arch', code: '1', label: 'Architect', explain: 'Defines measurable criteria, required checks, and competing tracks.' },
      { id: 'v4_2_tournoi', code: '2', label: 'Tournament', explain: 'Runs multiple specialist tracks in parallel to explore distinct approaches.' },
      { id: 'v4_3_finale', code: '3', label: 'Grand Finale', explain: 'Fuses the strongest breakthroughs from all tracks into one cohesive Champion.' },
      { id: 'v4_4_jury', code: '4', label: '4-Judge Jury', explain: 'Specialized judges score out of 100, enforce quality caps when needed, and guide fixes.' },
      { id: 'v4_5_audit', code: '5', label: 'Final Audit', explain: 'Independent final audit before approval and durable lesson capture.' },
    ];
  }
  return [
    { id: 's0_init', code: '0', label: 'Studios & Probes', explain: 'Detects active studios, filters relevant skills, checks free RAM, and prepares the Git checkpoint.' },
    { id: 's1_director', code: '1', label: 'Director & Grounding', explain: 'Sharpens the brief in parallel with collecting real visual, motion, and documentation references.' },
    { id: 's2_tournoi', code: '2', label: 'Parallel Tracks', explain: 'Multiple specialist agents explore distinct approaches simultaneously in a single wave.' },
    { id: 's3_fusion_ab', code: '3', label: 'Synthesis & Visual A/B', explain: 'Assembles Champion v1 and compares silent visual PNG variants on real pixels.' },
    { id: 's4_jury_vision', code: '4', label: 'Jury & Vision-First', explain: 'Zero-token disk probes, hybrid multi-judge Jury, Vision-First improver, and Git Keep/Revert checkpoints.' },
  ];
}

function collectRunArtifacts(runId, state, events, runDirOverride = null) {
  const resolvedRunDir = runDirOverride || findRunDir(runId);
  const allowedDirs = resolveRunArtifactAllowedDirs(runId, state, events, resolvedRunDir);
  if (allowedDirs.length === 0) return [];

  const candidates = [];
  const seenRealPaths = new Set();

  const resolveContainedArtifact = (rawPath) => {
    if (!rawPath || typeof rawPath !== 'string') return null;
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || isWindowsUncPath(trimmed) || hasWindowsAdsColon(trimmed)) return null;
    const ext = extname(trimmed).toLowerCase();
    if (!SAFE_ARTIFACT_EXTS.has(ext)) return null;

    const pathsToTry = isAbsolute(trimmed)
      ? [trimmed]
      : allowedDirs.map((base) => join(base, trimmed));

    for (const cand of pathsToTry) {
      if (!existsSync(cand)) continue;
      if (!allowedDirs.some((baseDir) => isInsideDir(baseDir, cand))) continue;
      try {
        const real = realpathSync(cand);
        const realExt = extname(real).toLowerCase();
        if (!SAFE_ARTIFACT_EXTS.has(realExt)) continue;
        const st = statSync(real);
        if (!st.isFile()) continue;
        const sizeCap = SAFE_VIDEO_EXTS.has(realExt) ? MAX_SAFE_VIDEO_BYTES : MAX_SAFE_ARTIFACT_BYTES;
        if (st.size > sizeCap) continue;
        return {
          path: cand,
          real,
          ext: realExt,
          kind: SAFE_VIDEO_EXTS.has(realExt) ? 'video' : 'image',
          mime: MIME_BY_EXT[realExt],
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        };
      } catch {
        continue;
      }
    }
    return null;
  };

  const pushArt = (p, label, source) => {
    const resolved = resolveContainedArtifact(p);
    if (!resolved || !resolved.mime) return;
    const dedupKey = normalizePathForCompare(resolved.real);
    if (seenRealPaths.has(dedupKey)) return;
    seenRealPaths.add(dedupKey);
    candidates.push({
      id: `art_${candidates.length}`,
      label: stripLongDashes(label || basename(resolved.path)),
      filename: basename(resolved.path),
      ext: resolved.ext,
      kind: resolved.kind,
      mime: resolved.mime,
      size: resolved.size,
      mtime_ms: resolved.mtimeMs,
      source,
      path: resolved.path,
    });
  };

  const pushItemEntry = (entry, source) => {
    if (typeof entry === 'string') {
      pushArt(entry, basename(entry), source);
      return;
    }
    if (entry && typeof entry === 'object') {
      const p = entry.path || entry.artifact_path || entry.file || entry.primary_path || '';
      if (typeof p === 'string' && p.trim()) {
        pushArt(p, entry.label || entry.name || basename(p), source);
      }
    }
  };

  // 1. Prioritize explicit final_render_ready events (newest first)
  const evList = Array.isArray(events) ? events : [];
  for (let i = evList.length - 1; i >= 0; i--) {
    const ev = evList[i];
    if (ev?.type !== 'final_render_ready' || !ev.data) continue;
    const d = ev.data;
    if (d.primary) pushItemEntry(d.primary, 'Final Render');
    if (typeof d.primary_path === 'string') pushArt(d.primary_path, basename(d.primary_path), 'Final Render');
    if (typeof d.path === 'string') pushArt(d.path, d.label || basename(d.path), 'Final Render');
    if (typeof d.file === 'string') pushArt(d.file, d.label || basename(d.file), 'Final Render');
    for (const entry of d.items || []) pushItemEntry(entry, 'Final Render');
    for (const entry of d.artifacts || []) pushItemEntry(entry, 'Final Render');
    for (const entry of d.rendered_artifacts || []) pushItemEntry(entry, 'Final Render');
    for (const entry of d.files || []) pushItemEntry(entry, 'Final Render');
  }

  // 2. Final champion & explicit video/render deliverables from state
  for (const entry of state?.final_render_artifacts || []) {
    pushItemEntry(entry, 'Final Render');
  }
  for (const entry of state?.final_summary?.rendered_artifacts || []) {
    pushItemEntry(entry, 'Final Champion');
  }
  if (typeof state?.best_champion?.final_video === 'string') {
    pushArt(state.best_champion.final_video, basename(state.best_champion.final_video), 'Final Champion');
  }
  if (typeof state?.best_champion?.video_path === 'string') {
    pushArt(state.best_champion.video_path, basename(state.best_champion.video_path), 'Final Champion');
  }
  for (const p of state?.best_champion?.rendered_artifacts || []) {
    pushItemEntry(p, 'Final Champion');
  }
  if (typeof state?.champion_v1?.video_path === 'string') {
    pushArt(state.champion_v1.video_path, basename(state.champion_v1.video_path), 'Champion v1');
  }
  for (const p of state?.champion_v1?.rendered_artifacts || []) {
    pushItemEntry(p, 'Champion v1');
  }

  // 3. Round-judged renders & preflight verified visual proofs (newest rounds first)
  for (let i = evList.length - 1; i >= 0; i--) {
    const ev = evList[i];
    if (isRoundJudgedEvent(ev) && Array.isArray(ev.data?.rendered_artifacts)) {
      for (const p of ev.data.rendered_artifacts) {
        const pStr = typeof p === 'string' ? p : p?.path || '';
        if (pStr) pushArt(pStr, `Round ${ev.data.round}: ${basename(pStr)}`, `Round ${ev.data.round}`);
      }
    }
    if (ev?.type === 'preflight_done' && Array.isArray(ev.data?.visual_artifacts?.verified)) {
      for (const p of ev.data.visual_artifacts.verified) {
        pushItemEntry(p, 'Visual QA');
      }
    }
  }
  for (const p of state?.preflight_final?.visual_artifacts?.verified || []) {
    pushItemEntry(p, 'Visual QA');
  }

  // 4. Visual A/B variants (lower priority than final champion/renders)
  for (const ab of state?.best_champion?.ab_variants || state?.champion_v1?.ab_variants || []) {
    if (ab?.artifact_path) pushArt(ab.artifact_path, `Variant ${ab.label || ''}: ${ab.concept || ''}`, 'A/B Compare');
  }
  for (const ev of evList) {
    if (ev?.type === 'ab_decision' && Array.isArray(ev.data?.variants)) {
      for (const v of ev.data.variants) {
        if (v?.artifact_path) pushArt(v.artifact_path, `Variant ${v.label || ''}: ${v.concept || ''}`, 'A/B Compare');
      }
    }
  }

  const abDir = resolvedRunDir ? join(resolvedRunDir, 'visual_ab') : '';
  if (abDir && existsSync(abDir) && isInsideDir(resolvedRunDir, abDir)) {
    try {
      for (const f of readdirSync(abDir)) {
        pushArt(join(abDir, f), f, 'Visual A/B');
      }
    } catch {
      // ignore
    }
  }

  return candidates;
}

function extractLatestRenderPathSets(latestFinalRenderEv) {
  const primarySet = new Set();
  const itemSet = new Set();
  const primarySuffixes = [];
  const itemSuffixes = [];
  const d = latestFinalRenderEv?.data;
  if (!d || typeof d !== 'object') return { primarySet, itemSet, primarySuffixes, itemSuffixes };
  const addPath = (targetSet, targetSuffixes, entry) => {
    const p =
      typeof entry === 'string'
        ? entry.trim()
        : entry && typeof entry === 'object'
          ? String(entry.path || entry.artifact_path || entry.file || entry.primary_path || '').trim()
          : '';
    if (!p) return;
    targetSet.add(normalizePathForCompare(p));
    try {
      if (existsSync(p)) targetSet.add(normalizePathForCompare(realpathSync(p)));
    } catch {}
    if (!isAbsolute(p)) {
      const rel = p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
      if (rel) targetSuffixes.push(`/${process.platform === 'win32' ? rel.toLowerCase() : rel}`);
    }
  };
  if (d.primary) addPath(primarySet, primarySuffixes, d.primary);
  if (typeof d.primary_path === 'string') addPath(primarySet, primarySuffixes, d.primary_path);
  if (typeof d.path === 'string') addPath(primarySet, primarySuffixes, d.path);
  if (typeof d.file === 'string') addPath(primarySet, primarySuffixes, d.file);
  for (const list of [d.items, d.artifacts, d.rendered_artifacts, d.files]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) addPath(itemSet, itemSuffixes, entry);
  }
  return { primarySet, itemSet, primarySuffixes, itemSuffixes };
}

function scoreFinalRenderArtifact(art, idx = 0, latestRenderCtx = null) {
  let score = 0;
  const ext = String(art?.ext || extname(art?.filename || art?.path || '')).toLowerCase();
  const isVideo = art?.kind === 'video' || SAFE_VIDEO_EXTS.has(ext);
  if (isVideo) {
    score += 1000;
    if (ext === '.mp4') score += 20;
  }

  const src = String(art?.source || '');
  if (src === 'Final Render') score += 500;
  else if (src === 'Final Champion') score += 400;
  else if (src === 'Champion v1') score += 300;
  else if (src.startsWith('Round ')) {
    const rm = src.match(/Round\s+(\d+)/i);
    score += 250 + (rm ? Math.min(90, Number(rm[1]) * 10) : 0);
  } else if (src === 'Visual QA') score += 200;
  else if (src === 'A/B Compare') score += 120;
  else if (src === 'Visual A/B') score += 80;

  if (latestRenderCtx && art?.path) {
    const normArt = normalizePathForCompare(art.path);
    const normArtSlash = normArt.replace(/\\/g, '/');
    let realNormArt = '';
    try {
      realNormArt = normalizePathForCompare(realpathSync(art.path));
    } catch {}
    const realNormSlash = realNormArt.replace(/\\/g, '/');
    const matchesSuffix = (suffixes) =>
      Array.isArray(suffixes) &&
      suffixes.some((sfx) => normArtSlash.endsWith(sfx) || (realNormSlash && realNormSlash.endsWith(sfx)));
    if (
      latestRenderCtx.primarySet.has(normArt) ||
      (realNormArt && latestRenderCtx.primarySet.has(realNormArt)) ||
      matchesSuffix(latestRenderCtx.primarySuffixes)
    ) {
      score += 220;
    } else if (
      latestRenderCtx.itemSet.has(normArt) ||
      (realNormArt && latestRenderCtx.itemSet.has(realNormArt)) ||
      matchesSuffix(latestRenderCtx.itemSuffixes)
    ) {
      score += 140;
    }
  }

  const text = `${art?.filename || ''} ${art?.label || ''}`.toLowerCase();
  if (/\b(final|master|export|output|render|hero|preview|showcase|deliverable|champion|overview|demo)\b/.test(text)) {
    score += 120;
  }
  if (/\b(1440|1920|1080|4k|hd|desktop|dark)\b/.test(text)) {
    score += 25;
  }
  if (/\b(tmp|temp|debug|raw|intermediate|frame[_-]?\d+|thumb|thumbnail|diff|mask|wireframe|sketch|wip|draft|dump|probe|before|old)\b/.test(text)) {
    score -= 180;
  }
  if (/\b(420|mobile|narrow|small)\b/.test(text)) {
    score -= 10;
  }
  if (Number(art?.size || 0) >= 4096) {
    score += 15;
  }
  // Stable minor tie-breaker preferring earlier authoritative entries
  return score - idx * 0.01;
}

export function buildFinalRender(runId, artifacts, opts = {}) {
  const safeList = (Array.isArray(artifacts) ? artifacts : []).filter((a) => {
    if (!a || !a.id) return false;
    const ext = String(a.ext || extname(a.filename || a.path || '')).toLowerCase();
    return SAFE_ARTIFACT_EXTS.has(ext) && Boolean(MIME_BY_EXT[ext]);
  });
  if (safeList.length === 0) return null;

  const latestFinalRenderEv = opts?.latestFinalRenderEv || null;
  const latestRenderCtx = latestFinalRenderEv ? extractLatestRenderPathSets(latestFinalRenderEv) : null;

  const ranked = safeList
    .map((art, idx) => ({ art, score: scoreFinalRenderArtifact(art, idx, latestRenderCtx), idx }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const mtDiff = Number(b.art.mtime_ms || 0) - Number(a.art.mtime_ms || 0);
      if (mtDiff !== 0) return mtDiff;
      return a.idx - b.idx;
    })
    .slice(0, 6);

  const items = ranked.map(({ art }) => {
    const ext = String(art.ext || extname(art.filename || art.path || '')).toLowerCase();
    const kind = SAFE_VIDEO_EXTS.has(ext) ? 'video' : 'image';
    const mime = art.mime || MIME_BY_EXT[ext] || 'application/octet-stream';
    const name = stripLongDashes(art.filename || basename(art.path || '') || art.id);
    return {
      id: art.id,
      name,
      kind,
      ext,
      url_hint: `/api/artifact?runId=${encodeURIComponent(String(runId || ''))}&artifactId=${encodeURIComponent(art.id)}`,
      mime,
    };
  });

  const primary = items[0];
  if (!primary) return null;

  const isDone = Boolean(opts?.isDone);
  const inJuryReviewPhase = Boolean(opts?.inJuryReviewPhase);
  const roundCount = Number(opts?.roundCount || 0);
  const hasFinalDeliverableSource =
    Boolean(latestFinalRenderEv) ||
    ranked.some(({ art }) => art.source && art.source !== 'Visual A/B') ||
    isDone ||
    inJuryReviewPhase;

  const revisionSig = ranked
    .map(({ art }) => `${art.id}:${art.filename || ''}:${art.size || 0}:${art.mtime_ms || 0}:${art.source || ''}`)
    .join('|');
  const revision = createHash('sha256')
    .update(
      `${revisionSig}|${latestFinalRenderEv?.ts || ''}|${latestFinalRenderEv?.data?.revision || ''}|r${roundCount}`
    )
    .digest('hex')
    .slice(0, 16);

  return {
    ready: Boolean(hasFinalDeliverableSource),
    kind: primary.kind,
    revision,
    primary,
    items,
  };
}

function remapFinalRenderForContinuous(baseFinalRender, mergedArtifacts, continuousRunId, latestArtifacts) {
  if (!baseFinalRender || !Array.isArray(baseFinalRender.items) || baseFinalRender.items.length === 0) {
    return null;
  }
  const latestById = new Map((latestArtifacts || []).map((a) => [a.id, a]));
  const mergedByPath = new Map(
    (mergedArtifacts || []).map((a) => [normalizePathForCompare(a?.path || ''), a])
  );
  const remappedItems = [];
  for (const item of baseFinalRender.items.slice(0, 3)) {
    const origArt = latestById.get(item.id);
    const mergedMatch = origArt?.path ? mergedByPath.get(normalizePathForCompare(origArt.path)) : null;
    const nextId = mergedMatch?.id || item.id;
    remappedItems.push({
      ...item,
      id: nextId,
      url_hint: `/api/artifact?runId=${encodeURIComponent(continuousRunId)}&artifactId=${encodeURIComponent(nextId)}`,
    });
  }
  if (remappedItems.length === 0) return null;
  return {
    ...baseFinalRender,
    primary: remappedItems[0],
    items: remappedItems,
  };
}

function isInJuryReviewImproverPhase({
  status,
  isDone,
  isFailed,
  isCancelled,
  latestPhaseEv,
  latestFinalRenderEv,
  state,
  agents,
  experimentLog,
  livePartialVerdicts,
  latestVerdicts,
}) {
  if (status !== 'running' || isDone || isFailed || isCancelled) return false;
  if (latestFinalRenderEv) return true;

  const phaseStr = `${latestPhaseEv?.stage_id || ''} ${latestPhaseEv?.stage_label || ''} ${latestPhaseEv?.phase || ''}`.toLowerCase();
  if (
    phaseStr.includes('s4_jury') ||
    phaseStr.includes('v4_4_jury') ||
    phaseStr.includes('v4_5_audit') ||
    phaseStr.includes('stage_3') ||
    phaseStr.includes('stage_4') ||
    /\b(jury|judge|judging|review|improver|improve|refinement|preflight|audit)\b/.test(phaseStr)
  ) {
    return true;
  }

  for (const ag of agents || []) {
    const bucket = phaseBucketOfAgent(ag);
    if (bucket === 'jury' || bucket === 'improver') return true;
  }

  if (
    (Array.isArray(experimentLog) && experimentLog.length > 0) ||
    (Array.isArray(livePartialVerdicts) && livePartialVerdicts.length > 0) ||
    (Array.isArray(latestVerdicts) && latestVerdicts.length > 0)
  ) {
    return true;
  }

  const pc = String(state?.phase_completed || '').toLowerCase().trim();
  if (
    pc &&
    (pc.includes('jury') ||
      pc.includes('judge') ||
      pc.includes('improv') ||
      pc.includes('review') ||
      pc.includes('round') ||
      pc === 'stage_2_synth' ||
      pc === 'champion_v1' ||
      pc === 'stage_2_visual_ab' ||
      pc === 'stage_3')
  ) {
    return true;
  }

  return false;
}

function resolveWritableRunDir(runId) {
  if (typeof runId !== 'string') return null;
  const trimmed = runId.trim();
  if (!trimmed || trimmed === 'demo_live_studio' || trimmed.startsWith('live_')) return null;

  let targetRunId = trimmed;
  if (trimmed.startsWith('chat_')) {
    const convId = trimmed.slice(5);
    if (!isValidConvId(convId)) return null;
    const found = findArenaRunsForConversation(convId);
    const runs = Array.isArray(found?.runs) ? found.runs : [];
    if (runs.length === 0) return null;
    const ordered = [...runs].sort((a, b) => {
      const aMs = parseRunStartMs(a.run_id) || Date.parse(a.updated_at || '') || Number(a.mtimeMs || 0);
      const bMs = parseRunStartMs(b.run_id) || Date.parse(b.updated_at || '') || Number(b.mtimeMs || 0);
      return aMs !== bMs ? aMs - bMs : String(a.run_id).localeCompare(String(b.run_id));
    });
    targetRunId = String(ordered[ordered.length - 1]?.run_id || '').trim();
  }

  if (!isValidRunId(targetRunId)) return null;
  const dir = findRunDir(targetRunId);
  if (!dir || !existsSync(dir)) return null;
  const containedInRuns = RUNS_DIRS.some((root) => existsSync(root) && isInsideDir(root, dir));
  if (!containedInRuns) return null;
  try {
    const real = realpathSync(dir);
    if (!statSync(real).isDirectory()) return null;
    return { runId: targetRunId, runDir: real };
  } catch {
    return null;
  }
}

function cloneJuryNotesList(list) {
  return list.map((n) => ({
    ...n,
    attachments: Array.isArray(n.attachments) ? n.attachments.map((a) => (a && typeof a === 'object' ? { ...a } : a)) : [],
  }));
}

function resolveExecutionMode(startEv = null, state = null, events = null, finishEv = null) {
  const updatedEv = findLast(events, (e) => {
    if (e?.type !== 'execution_mode_updated') return false;
    const val = e?.data?.execution_mode ?? e?.execution_mode;
    return typeof val === 'string' && val.trim().length > 0;
  });
  const candidates = [
    updatedEv?.data?.execution_mode ?? updatedEv?.execution_mode,
    finishEv?.execution_mode ?? finishEv?.data?.execution_mode,
    state?.execution_mode,
    state?.final_summary?.execution_mode,
    state?.director_pack?.execution_mode,
    startEv?.execution_mode ?? startEv?.data?.execution_mode,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const cleaned = stripLongDashes(raw).trim().slice(0, 64);
    if (cleaned) return cleaned;
  }
  return null;
}

function readJuryNotesRaw(runDir) {
  if (!runDir || typeof runDir !== 'string') return [];
  const notesPath = join(runDir, 'jury_notes.jsonl');
  const k = statKey(notesPath);
  if (!k) {
    _juryNotesCache.delete(notesPath);
    return [];
  }
  const cached = _juryNotesCache.get(notesPath);
  const recentWrite = Math.abs(Date.now() - statKeyMtime(k)) < 2000;
  if (cached && cached.k === k && !recentWrite) {
    return cloneJuryNotesList(cached.notes);
  }
  if (!isInsideDir(runDir, notesPath)) return [];
  let raw = '';
  try {
    const st = statSync(notesPath);
    if (!st.isFile()) return [];
    raw =
      st.size > MAX_JURY_NOTES_FILE_READ_BYTES
        ? readTailBytes(notesPath, MAX_JURY_NOTES_FILE_READ_BYTES)
        : readFileSync(notesPath, 'utf8');
  } catch {
    _juryNotesCache.delete(notesPath);
    return [];
  }
  const byId = new Map();
  const maxActiveMapEntries = MAX_JURY_NOTES_PER_RUN * 2;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const obj = safeJsonParse(trimmed, null);
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'status_update') {
      const rawSt =
        typeof (obj.status ?? obj.new_status) === 'string'
          ? String(obj.status ?? obj.new_status).trim()
          : '';
      const validSt = VALID_JURY_NOTE_STATUSES.has(rawSt) ? rawSt : null;
      if (!validSt) continue;
      const targetIds = [];
      if (typeof obj.id === 'string' && obj.id.trim()) targetIds.push(obj.id.trim());
      if (typeof obj.note_id === 'string' && obj.note_id.trim()) targetIds.push(obj.note_id.trim());
      if (Array.isArray(obj.note_ids)) {
        for (const nid of obj.note_ids) {
          if (typeof nid === 'string' && nid.trim()) targetIds.push(nid.trim());
        }
      }
      if (Array.isArray(obj.ids)) {
        for (const nid of obj.ids) {
          if (typeof nid === 'string' && nid.trim()) targetIds.push(nid.trim());
        }
      }
      for (const tid of targetIds) {
        const existing = byId.get(tid);
        if (existing) existing.status = validSt;
      }
      continue;
    }
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) continue;
    if (obj.deleted === true || obj.status === 'deleted') {
      byId.delete(id);
      continue;
    }
    const rawStatus = typeof obj.status === 'string' ? obj.status.trim() : '';
    const validStatus = VALID_JURY_NOTE_STATUSES.has(rawStatus) ? rawStatus : null;
    const existing = byId.get(id);
    if (existing) {
      if (validStatus) existing.status = validStatus;
      if (typeof obj.text === 'string') {
        existing.text = stripLongDashes(obj.text);
      }
      if (obj.timecode !== undefined) {
        existing.timecode = obj.timecode ? stripLongDashes(String(obj.timecode).trim()).slice(0, 32) : null;
      }
      if (Array.isArray(obj.attachments)) {
        existing.attachments = obj.attachments;
      }
      continue;
    }
    byId.set(id, {
      id,
      text: stripLongDashes(String(obj.text || '')).slice(0, MAX_JURY_NOTE_TEXT_LEN),
      timecode: obj.timecode ? stripLongDashes(String(obj.timecode).trim()).slice(0, 32) : null,
      attachments: Array.isArray(obj.attachments) ? obj.attachments : [],
      status: validStatus || 'queued',
      created_at:
        typeof obj.created_at === 'string' && obj.created_at.trim()
          ? obj.created_at.trim()
          : new Date().toISOString(),
    });
    if (byId.size > maxActiveMapEntries) {
      const oldestKey = byId.keys().next().value;
      if (oldestKey !== undefined) byId.delete(oldestKey);
    }
  }
  const notes = Array.from(byId.values());
  _juryNotesCache.set(notesPath, { k, notes });
  return cloneJuryNotesList(notes);
}

function toPublicJuryNote(note) {
  const safeAtts = Array.isArray(note?.attachments)
    ? note.attachments
        .filter((a) => a && typeof a === 'object')
        .map((a) => {
          const ext = extname(String(a.filename || a.name || '')).toLowerCase();
          const id = String(a.id || '').trim();
          const fallbackArtId = id && SAFE_ARTIFACT_EXTS.has(ext) ? `jatt_${id}` : null;
          return {
            id,
            name: stripLongDashes(String(a.name || a.filename || 'attachment')),
            mime: String(a.mime || JURY_ATTACHMENT_EXT_MIME[ext] || 'application/octet-stream'),
            artifact_id:
              typeof a.artifact_id === 'string' && a.artifact_id.trim()
                ? a.artifact_id.trim()
                : fallbackArtId,
          };
        })
    : [];
  return {
    id: String(note.id || ''),
    text: stripLongDashes(String(note.text || '')),
    timecode: note.timecode ? stripLongDashes(String(note.timecode)) : null,
    attachments: safeAtts,
    status: VALID_JURY_NOTE_STATUSES.has(note.status) ? note.status : 'queued',
    created_at: String(note.created_at || ''),
  };
}

export function readJuryNotes(runDir) {
  return readJuryNotesRaw(runDir).map(toPublicJuryNote);
}

function juryNotesFingerprint(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return '0';
  return createHash('sha1').update(JSON.stringify(notes)).digest('hex').slice(0, 16);
}

function sanitizeAttachmentFilename(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes('\0') || hasWindowsAdsColon(trimmed)) return null;
  const base = basename(trimmed.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..' || base.includes(':')) return null;
  const ext = extname(base).toLowerCase();
  const mime = JURY_ATTACHMENT_EXT_MIME[ext];
  if (!mime) return null;
  const rawStem = base.slice(0, base.length - ext.length);
  const safeStem =
    rawStem
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 64) || 'file';
  return {
    ext,
    mime,
    cleanName: `${safeStem}${ext}`,
  };
}

function appendJuryNotesRecord(runDir, record) {
  const realRunDir = realpathSync(runDir);
  const notesPath = resolve(realRunDir, 'jury_notes.jsonl');
  if (dirname(notesPath) !== realRunDir) {
    throw new Error('invalid_notes_path');
  }
  let needsLeadingNewline = false;
  if (existsSync(notesPath)) {
    const lst = lstatSync(notesPath);
    if (lst.isSymbolicLink() || !lst.isFile() || !isInsideDir(realRunDir, notesPath)) {
      throw new Error('invalid_notes_path');
    }
    let checkFd = -1;
    try {
      checkFd = openSync(notesPath, 'r');
      const nst = fstatSync(checkFd);
      if (nst.size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        if (readSync(checkFd, lastByte, 0, 1, nst.size - 1) === 1 && lastByte[0] !== 0x0a) {
          needsLeadingNewline = true;
        }
      }
    } catch {
      // ignore check errors and fall back to plain append
    } finally {
      if (checkFd !== -1) {
        try { closeSync(checkFd); } catch {}
      }
    }
  }
  appendFileSync(notesPath, `${needsLeadingNewline ? '\n' : ''}${JSON.stringify(record)}\n`, 'utf8');
}

function computeRunJuryAttachmentsBytes(runDir) {
  const attDir = join(runDir, 'jury_attachments');
  if (!existsSync(attDir) || !isInsideDir(runDir, attDir)) return 0;
  let total = 0;
  try {
    for (const entry of readdirSync(attDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const p = join(attDir, entry.name);
      try {
        const st = lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile()) total += st.size;
      } catch {}
    }
  } catch {}
  return total;
}

export function addJuryNote(runId, payload = {}) {
  const resolved = resolveWritableRunDir(runId);
  if (!resolved) {
    return { ok: false, status: 404, error: 'run_not_found', message: 'Target FoxSwarm run not found.' };
  }
  const { runId: targetRunId, runDir } = resolved;

  const runSnap = buildRawRunSnapshot(targetRunId);
  const canAcceptJuryNote = Boolean(runSnap && runSnap.jury_chat_open === true);
  if (!canAcceptJuryNote) {
    return {
      ok: false,
      status: 409,
      error: 'jury_chat_closed',
      message: 'Jury review notes can only be added while the run is active.',
    };
  }

  const rawText = typeof payload?.text === 'string' ? payload.text : '';
  const cleanText = stripLongDashes(rawText.replace(/\0/g, '').trim()).slice(0, MAX_JURY_NOTE_TEXT_LEN);
  const rawTc = payload?.timecode;
  const cleanTimecode =
    typeof rawTc === 'string' && rawTc.trim()
      ? stripLongDashes(rawTc.replace(/\0/g, '').trim()).slice(0, 32)
      : null;

  const rawAttachments = payload?.attachments === undefined ? [] : payload.attachments;
  if (!Array.isArray(rawAttachments)) {
    return { ok: false, status: 400, error: 'invalid_attachments', message: 'attachments must be an array.' };
  }
  if (rawAttachments.length > MAX_JURY_ATTACHMENTS_PER_NOTE) {
    return {
      ok: false,
      status: 400,
      error: 'too_many_attachments',
      message: `Maximum ${MAX_JURY_ATTACHMENTS_PER_NOTE} attachments per note.`,
    };
  }
  if (!cleanText && rawAttachments.length === 0) {
    return { ok: false, status: 400, error: 'empty_note', message: 'Note text or at least one attachment is required.' };
  }

  const existingNotes = readJuryNotesRaw(runDir);
  if (existingNotes.length >= MAX_JURY_NOTES_PER_RUN) {
    return {
      ok: false,
      status: 429,
      error: 'too_many_notes',
      message: `Maximum ${MAX_JURY_NOTES_PER_RUN} Jury notes per run reached.`,
    };
  }

  // Validate and decode ALL attachments before writing anything to disk
  const preparedAttachments = [];
  const maxB64Len = Math.ceil((MAX_JURY_ATTACHMENT_BYTES * 4) / 3) + 64;
  for (const rawAtt of rawAttachments) {
    if (!rawAtt || typeof rawAtt !== 'object') {
      return { ok: false, status: 400, error: 'invalid_attachment', message: 'Invalid attachment object.' };
    }
    const sanitized = sanitizeAttachmentFilename(rawAtt.name);
    if (!sanitized) {
      return {
        ok: false,
        status: 400,
        error: 'unsupported_attachment_type',
        message: 'Attachment extension is not in the safe allowlist.',
      };
    }
    const rawB64 = String(rawAtt.dataBase64 || rawAtt.data_base64 || rawAtt.dataUri || '').trim();
    if (!rawB64) {
      return { ok: false, status: 400, error: 'empty_attachment', message: 'Attachment dataBase64 is required.' };
    }
    const strippedB64 = rawB64.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
    if (!strippedB64 || strippedB64.length > maxB64Len) {
      return {
        ok: false,
        status: 413,
        error: 'attachment_too_large',
        message: 'Attachment exceeds 10 MiB limit.',
      };
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(strippedB64) || strippedB64.length % 4 === 1 || (strippedB64.includes('=') && strippedB64.length % 4 !== 0)) {
      return { ok: false, status: 400, error: 'invalid_base64', message: 'Attachment base64 payload is malformed.' };
    }
    const buf = Buffer.from(strippedB64, 'base64');
    if (buf.length === 0) {
      return { ok: false, status: 400, error: 'empty_attachment', message: 'Attachment decoded to 0 bytes.' };
    }
    if (buf.length > MAX_JURY_ATTACHMENT_BYTES) {
      return {
        ok: false,
        status: 413,
        error: 'attachment_too_large',
        message: 'Attachment exceeds 10 MiB limit.',
      };
    }
    const safeAttId = `att_${randomBytes(6).toString('hex')}`;
    const diskFilename = `${safeAttId}_${sanitized.cleanName}`;
    preparedAttachments.push({
      id: safeAttId,
      name: sanitized.cleanName,
      ext: sanitized.ext,
      mime: sanitized.mime,
      diskFilename,
      buf,
    });
  }

  if (preparedAttachments.length > 0) {
    const existingAttBytes = computeRunJuryAttachmentsBytes(runDir);
    const incomingAttBytes = preparedAttachments.reduce((sum, item) => sum + item.buf.length, 0);
    if (existingAttBytes + incomingAttBytes > MAX_JURY_ATTACHMENTS_TOTAL_BYTES) {
      return {
        ok: false,
        status: 413,
        error: 'attachments_quota_exceeded',
        message: 'Run Jury attachments exceed 100 MiB total limit.',
      };
    }
  }

  const savedAttachments = [];
  const cleanupSavedAttachments = () => {
    for (const saved of savedAttachments) {
      if (saved?.path) { try { unlinkSync(saved.path); } catch {} }
    }
  };
  let noteRecord;
  try {
    if (preparedAttachments.length > 0) {
      const attDir = join(runDir, 'jury_attachments');
      mkdirSync(attDir, { recursive: true });
      if (!isInsideDir(runDir, attDir)) {
        return { ok: false, status: 500, error: 'invalid_attachment_dir', message: 'Attachment directory containment failed.' };
      }
      const realAttDir = realpathSync(attDir);
      const normRealAttDir = realAttDir.endsWith(sep) ? realAttDir : realAttDir + sep;
      for (const item of preparedAttachments) {
        const targetPath = resolve(realAttDir, item.diskFilename);
        const insidePreWrite = isCaseInsensitivePlatform()
          ? targetPath.toLowerCase().startsWith(normRealAttDir.toLowerCase())
          : targetPath.startsWith(normRealAttDir);
        if (
          !insidePreWrite ||
          dirname(targetPath) !== realAttDir ||
          hasWindowsAdsColon(targetPath) ||
          isWindowsUncPath(targetPath)
        ) {
          cleanupSavedAttachments();
          return { ok: false, status: 400, error: 'attachment_containment_error', message: 'Attachment path containment failed.' };
        }
        writeFileSync(targetPath, item.buf, { flag: 'wx', mode: 0o600 });
        if (!isInsideDir(realAttDir, targetPath)) {
          try { unlinkSync(targetPath); } catch {}
          cleanupSavedAttachments();
          return { ok: false, status: 500, error: 'attachment_containment_error', message: 'Attachment path containment failed.' };
        }
        savedAttachments.push({
          id: item.id,
          name: item.name,
          mime: item.mime,
          artifact_id: SAFE_ARTIFACT_EXTS.has(item.ext) ? `jatt_${item.id}` : null,
          filename: item.diskFilename,
          rel_path: `jury_attachments/${item.diskFilename}`,
          path: realpathSync(targetPath),
          size: item.buf.length,
        });
      }
    }
    noteRecord = {
      id: `note_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
      text: cleanText,
      timecode: cleanTimecode,
      attachments: savedAttachments,
      status: 'queued',
      created_at: new Date().toISOString(),
    };
    appendJuryNotesRecord(runDir, noteRecord);
  } catch {
    cleanupSavedAttachments();
    return { ok: false, status: 500, error: 'note_write_failed', message: 'Failed to persist Jury note.' };
  }

  _juryNotesCache.delete(join(runDir, 'jury_notes.jsonl'));
  _snapshotCache.delete(targetRunId);
  _continuousChatCache.clear();

  const publicNote = toPublicJuryNote(noteRecord);
  const publicNotes = readJuryNotes(runDir);
  return {
    ok: true,
    status: 200,
    run_id: targetRunId,
    note: publicNote,
    jury_notes: publicNotes,
  };
}

export function deleteJuryNote(runId, noteId) {
  const resolved = resolveWritableRunDir(runId);
  if (!resolved) {
    return { ok: false, status: 404, error: 'run_not_found', message: 'Target FoxSwarm run not found.' };
  }
  const { runId: targetRunId, runDir } = resolved;
  const cleanNoteId = typeof noteId === 'string' ? noteId.trim() : '';
  if (!cleanNoteId || cleanNoteId.includes('\0') || cleanNoteId.length > 128) {
    return { ok: false, status: 400, error: 'invalid_note_id', message: 'Valid noteId is required.' };
  }

  const allNotes = readJuryNotesRaw(runDir);
  const idx = allNotes.findIndex((n) => n.id === cleanNoteId);
  if (idx === -1) {
    return { ok: false, status: 404, error: 'note_not_found', message: 'Jury note not found.' };
  }
  const target = allNotes[idx];
  if (target.status !== 'queued') {
    return {
      ok: false,
      status: 409,
      error: 'note_not_deletable',
      note_status: target.status,
      message: `Cannot delete note once status is ${target.status}.`,
    };
  }

  try {
    appendJuryNotesRecord(runDir, {
      id: cleanNoteId,
      deleted: true,
      deleted_at: new Date().toISOString(),
    });
  } catch {
    return { ok: false, status: 500, error: 'note_delete_failed', message: 'Failed to delete Jury note.' };
  }

  // Best-effort cleanup of attachment files belonging strictly to the deleted note
  const attDir = join(runDir, 'jury_attachments');
  if (existsSync(attDir) && isInsideDir(runDir, attDir)) {
    for (const att of target.attachments || []) {
      const fname = typeof att?.filename === 'string' ? basename(att.filename) : '';
      if (!fname) continue;
      const cand = join(attDir, fname);
      if (existsSync(cand) && isInsideDir(attDir, cand)) {
        try { unlinkSync(cand); } catch {}
      }
    }
  }

  _juryNotesCache.delete(join(runDir, 'jury_notes.jsonl'));
  _snapshotCache.delete(targetRunId);
  _continuousChatCache.clear();

  const remainingPublic = readJuryNotes(runDir);
  return {
    ok: true,
    status: 200,
    deleted: true,
    id: cleanNoteId,
    run_id: targetRunId,
    jury_notes: remainingPublic,
  };
}

function buildTournamentBoardPosts(events, agents, verdicts, abDecision, startEv, finishEv, rawTask) {
  const byId = new Map((agents || []).map((a) => [a.id, a]));
  const byRoleLow = new Map();
  for (const a of agents || []) {
    const k = String(a.role || '').toLowerCase();
    if (k && !byRoleLow.has(k)) byRoleLow.set(k, a);
  }
  const findByRole = (role) => byRoleLow.get(String(role || '').toLowerCase()) || null;
  const posts = [];

  if (Array.isArray(events) && events.length > 0) {
    const startedRunningSeen = new Set();
    for (const ev of events) {
      if (!ev || !ev.type) continue;
      const d = ev.data || {};
      const ts = ev.ts || '';

      if (ev.type === 'run_started') {
        const goalShort = simplifyGoalTitle(d.raw_task || rawTask, 56);
        const goalPunct = /[…!.?]$/.test(goalShort) ? '' : '.';
        const studiosTxt = (d.active_studios || []).map(studioShortLabel).filter(Boolean).slice(0, 2).join(' · ');
        posts.push({
          ts,
          author_id: 'stage_0_core',
          author_role: 'Orchestrator',
          author_conversation_id: d.parent_conversation_id || null,
          author_status: (agents || []).some((a) => a.status === 'running') ? 'running' : 'done',
          mascot_key: 'directeur',
          kind: 'brief',
          mentions: ['@grounding', '@tracks'],
          body_fr: sanitizeBoardBodyFr(
            studiosTxt
              ? `Run started (${studiosTxt}): ${goalShort}${goalPunct}`
              : `Run started: ${goalShort}${goalPunct}`,
            'New FoxSwarm run launched and dispatched across the squad.'
          ),
        });
      } else if (ev.type === 'agent_finished') {
        const ag = byId.get(d.agent_key) || findByRole(d.role) || null;
        const stRaw = String(d.stage_id || ag?.raw_stage || ag?.stage_id || '').toLowerCase();
        const role = stripLongDashes(d.role || ag?.role || d.agent_key || 'Agent');
        let kind = 'handoff';
        let mentions = ['@orchestrator'];
        let fallback = 'Step completed and handed off to the next stage.';

        if (stRaw.includes('director') || stRaw.includes('arch') || stRaw.includes('sharpen')) {
          kind = 'brief';
          mentions = ['@grounding', '@tracks'];
          fallback = 'Brief sharpened and competing tracks ready for launch.';
        } else if (stRaw.includes('ground') || stRaw.includes('refs')) {
          kind = 'handoff';
          mentions = ['@tracks', '@champion'];
          fallback = 'Verified real-world references shared with specialist tracks.';
        } else if (stRaw.includes('compete') || stRaw.includes('semi') || stRaw.includes('tournoi') || stRaw.includes('specialist') || stRaw.includes('builder') || stRaw === 'stage_2') {
          kind = 'handoff';
          mentions = ['@champion'];
          fallback = 'Track proposal completed and handed off to Lead Synthesizer.';
        } else if (stRaw.includes('visual_ab')) {
          kind = 'handoff';
          mentions = ['@champion', '@jury'];
          fallback = 'Visual variants compared and selected on rendered pixels.';
        } else if (stRaw.includes('synth') || stRaw.includes('finale') || stRaw.includes('fusion')) {
          kind = 'handoff';
          mentions = startEv?.visual_ab_enabled ? ['@visual', '@jury'] : ['@jury'];
          fallback = 'Champion assembled and submitted to the Jury for evaluation.';
        } else if (stRaw.includes('improve')) {
          kind = 'handoff';
          mentions = ['@jury'];
          fallback = 'Targeted improvements applied and returned to the Jury.';
        } else if (stRaw.includes('judge') || stRaw.includes('jury') || stRaw.includes('audit') || stRaw.includes('stage_3')) {
          kind = 'verdict';
          mentions = ['@champion', '@orchestrator'];
          fallback = 'Jury evaluation complete and reported to Orchestrator.';
        }

        posts.push({
          ts,
          author_id: ag?.id || d.agent_key || 'agent',
          author_role: role,
          author_conversation_id: ag?.conversation_id || d.conversation_id || null,
          author_status: ag?.status || (d.ok ? 'done' : 'error'),
          mascot_key: ag ? resolveAgentMascotKey(ag) : inferMascotKey(role, d.stage_id || '', d.stage_id || '', d.agent_key || ''),
          kind,
          mentions,
          body_fr: sanitizeBoardBodyFr(d.summary_fr || ag?.summary_fr || ag?.detail_fr, fallback),
        });
      } else if (ev.type === 'agent_started') {
        const ag = byId.get(d.agent_key);
        if (ag && ag.status === 'running' && !startedRunningSeen.has(ag.id)) {
          startedRunningSeen.add(ag.id);
          posts.push({
            ts,
            author_id: ag.id,
            author_role: ag.role,
            author_conversation_id: ag.conversation_id || null,
            author_status: 'running',
            mascot_key: resolveAgentMascotKey(ag),
            kind: 'update',
            mentions: ['@orchestrator'],
            body_fr: sanitizeBoardBodyFr(
              ag.live_action_fr || d.detail_fr,
              `${ag.role} is currently working on its stage.`
            ),
          });
        }
      } else if (ev.type === 'followup_injected') {
        const rawList = Array.isArray(d.messages)
          ? d.messages
          : d.message
            ? [d.message]
            : d.text
              ? [d.text]
              : [];
        const stageRaw = String(d.stage_id || '').toLowerCase();
        const targetMentions = stageRaw.includes('improve')
          ? ['@champion', '@jury']
          : stageRaw.includes('synth') || stageRaw.includes('champion')
            ? ['@champion']
            : ['@orchestrator'];
        for (const msg of rawList) {
          const cleanBody = sanitizeBoardBodyFr(msg, '');
          if (!cleanBody) continue;
          posts.push({
            ts,
            author_id: 'user_steering',
            author_role: 'User',
            author_conversation_id: startEv?.parent_conversation_id || null,
            author_status: 'done',
            mascot_key: 'directeur',
            kind: 'steering',
            mentions: targetMentions,
            body_fr: cleanBody,
          });
        }
      } else if (ev.type === 'ab_decision') {
        const abAg = (agents || []).find((a) => String(a.role || '').toLowerCase().includes('a/b') || String(a.raw_stage || '').includes('visual_ab'));
        posts.push({
          ts,
          author_id: abAg?.id || 'ab_selector',
          author_role: abAg?.role || 'Visual A/B Selector',
          author_conversation_id: abAg?.conversation_id || null,
          author_status: abAg?.status || 'done',
          mascot_key: abAg ? resolveAgentMascotKey(abAg) : 'visuel_ab',
          kind: 'handoff',
          mentions: ['@champion', '@jury'],
          body_fr: sanitizeBoardBodyFr(
            d.winner_label
              ? `Variant ${d.winner_label} selected: ${d.visual_rationale_fr || 'stronger clarity verified on real captures.'}`
              : d.visual_rationale_fr,
            'Visual variant selected from rendered captures.'
          ),
        });
      } else if (isRoundJudgedEvent(ev) && Array.isArray(d.verdicts)) {
        const roundNum = d.round || 1;
        for (const v of d.verdicts) {
          const jAg = findMatchingJudgeAgentForVerdict(v, agents) || findByRole(v.judge);
          const needsWork =
            (Array.isArray(v.blocking_issues) && v.blocking_issues.length > 0) ||
            String(v.verdict || '').toUpperCase().startsWith('REVISE');
          const scorePrefix = v.score != null ? `Round ${roundNum} · ${v.score}/100: ` : `Round ${roundNum}: `;
          const verdictBody = v.verdict_summary || v.verdict_fr || v.verdict || (needsWork ? 'Polish requested before approval.' : 'Approved.');
          posts.push({
            ts: v.ts || ts,
            author_id: jAg?.id || `judge_${roundNum}_${toMentionHandle(v.judge).slice(1)}`,
            author_role: stripLongDashes(v.judge || 'Judge'),
            author_conversation_id: v.conversation_id || jAg?.conversation_id || null,
            author_status: jAg?.status || 'done',
            mascot_key: jAg ? resolveAgentMascotKey(jAg) : resolveJudgeMascotKey(v, agents),
            kind: 'verdict',
            mentions: needsWork ? ['@champion', '@orchestrator'] : ['@orchestrator'],
            body_fr: sanitizeBoardBodyFr(
              `${scorePrefix}${verdictBody}`,
              `${scorePrefix}${needsWork ? 'Polish requested before approval.' : 'Approved.'}`
            ),
          });
        }
      } else if (ev.type === 'quota_paused') {
        const reasonTxt = sanitizeQuotaReason(d.quota_reason || d.reason, 'Provider quota limit reached');
        posts.push({
          ts,
          author_id: 'stage_0_core',
          author_role: 'Orchestrator',
          author_conversation_id: startEv?.parent_conversation_id || null,
          author_status: 'paused',
          kind: 'update',
          mentions: ['@all'],
          body_fr: sanitizeBoardBodyFr(
            `Paused for quota reset: ${reasonTxt}. Saved tracks and checkpoint remain intact.`,
            'Paused for quota reset. Saved tracks and checkpoint remain intact.'
          ),
        });
      } else if (ev.type === 'quota_resumed') {
        posts.push({
          ts,
          author_id: 'stage_0_core',
          author_role: 'Orchestrator',
          author_conversation_id: startEv?.parent_conversation_id || null,
          author_status: 'done',
          kind: 'update',
          mentions: ['@all'],
          body_fr: 'Resumed after quota reset from saved checkpoint.',
        });
      } else if (ev.type === 'run_cancelled' || ev.type === 'run_canceled') {
        posts.push({
          ts,
          author_id: 'stage_0_core',
          author_role: 'Orchestrator',
          author_conversation_id: startEv?.parent_conversation_id || null,
          author_status: 'paused',
          mascot_key: 'directeur',
          kind: 'update',
          mentions: ['@all'],
          body_fr: 'Run cancelled by user. Completed work and agent chats remain available.',
        });
      } else if (ev.type === 'run_finished') {
        if (isQuotaPausedStatus(d.status)) continue;
        const sc = d.best_min_score;
        const wasCancelled = isCancelStatus(d.status);
        posts.push({
          ts,
          author_id: 'stage_0_core',
          author_role: 'Orchestrator',
          author_conversation_id: startEv?.parent_conversation_id || null,
          author_status: wasCancelled ? 'paused' : 'done',
          mascot_key: 'directeur',
          kind: wasCancelled ? 'update' : 'verdict',
          mentions: ['@all'],
          body_fr: sanitizeBoardBodyFr(
            wasCancelled
              ? 'Run cancelled by user. Completed work and agent chats remain available.'
              : sc != null
                ? `Run completed and deliverable finalized (${sc}/100).`
                : 'FoxSwarm run completed.',
            'FoxSwarm run completed.'
          ),
        });
      }
    }
  } else {
    // Legacy v4 fallback reconstructed cleanly from agents + verdicts
    for (const ag of agents || []) {
      const st = String(ag.stage_id || '').toLowerCase();
      if (st.includes('jury')) continue;
      let kind = 'handoff';
      let mentions = ['@champion'];
      if (st.includes('sharpen') || st.includes('arch') || st.includes('director')) {
        kind = 'brief';
        mentions = ['@grounding', '@tracks'];
      } else if (st.includes('studios')) {
        kind = 'update';
        mentions = ['@orchestrator'];
      } else if (st.includes('refs')) {
        kind = 'handoff';
        mentions = ['@tracks', '@champion'];
      } else if (st.includes('finale') || st.includes('fusion')) {
        kind = 'handoff';
        mentions = ['@jury'];
      }
      posts.push({
        ts: ag.finished_at || ag.updated_at || ag.started_at || '',
        author_id: ag.id,
        author_role: ag.role,
        author_conversation_id: ag.conversation_id || null,
        author_status: ag.status || 'done',
        mascot_key: resolveAgentMascotKey(ag),
        kind,
        mentions,
        body_fr: sanitizeBoardBodyFr(ag.summary_fr || ag.detail_fr, `${ag.role} completed its stage.`),
      });
    }
    for (const v of verdicts || []) {
      const jAg = findMatchingJudgeAgentForVerdict(v, agents) || findByRole(v.judge);
      const needsWork =
        (Array.isArray(v.blocking_issues) && v.blocking_issues.length > 0) ||
        String(v.verdict || '').toUpperCase().startsWith('REVISE');
      const vText = v.verdict_summary || v.verdict_fr || v.verdict || '';
      posts.push({
        ts: v.ts || jAg?.finished_at || '',
        author_id: jAg?.id || `judge_${toMentionHandle(v.judge).slice(1)}`,
        author_role: stripLongDashes(v.judge || 'Judge'),
        author_conversation_id: v.conversation_id || jAg?.conversation_id || null,
        author_status: jAg?.status || 'done',
        mascot_key: jAg ? resolveAgentMascotKey(jAg) : resolveJudgeMascotKey(v, agents),
        kind: 'verdict',
        mentions: needsWork ? ['@champion', '@orchestrator'] : ['@orchestrator'],
        body_fr: sanitizeBoardBodyFr(
          v.score != null ? `Score ${v.score}/100: ${vText}` : vText,
          needsWork ? 'Polish requested before approval.' : 'Approved by judge.'
        ),
      });
    }
  }

  return finalizeBoardPosts(posts);
}

function applyCancelledStateToSnapshot(snap, cancelTs = '') {
  if (!snap) return snap;
  const revertedById = new Map();
  const cleanedAgents = (snap.agents || [])
    .filter((a) => a && !a.is_planned)
    .map((a) => {
      if (a.recovered_by_integrator) {
        const restored = a.error || (Number(a.stalled_count || 0) > 0
          ? (a.last_stall_kind === 'hard_timeout' ? 'Timed out after hard limit' : 'Stalled with no progress')
          : 'Isolated error');
        revertedById.set(a.id, restored);
        return { ...a, status: 'error', recovered_by_integrator: false, stalled: Number(a.stalled_count || 0) > 0, detail_fr: restored, detail: restored, live_action_fr: '', needs_user: false, needs_user_reason: '' };
      }
      if (a.status !== 'running') {
        if (!a.needs_user && a.needs_user_reason === '') return a;
        return {
          ...a,
          needs_user: false,
          needs_user_reason: '',
        };
      }
      return {
        ...a,
        status: 'paused',
        live_action_fr: '',
        needs_user: false,
        needs_user_reason: '',
        detail_fr:
          a.detail_fr && !/^(Working|En cours)$/i.test(String(a.detail_fr).trim())
            ? a.detail_fr
            : 'Stopped when run was cancelled',
      };
    });

  const cleanedTasks = (snap.tasks || []).map((t) => {
    if (!t) return t;
    if (t.recovered_by_integrator || revertedById.has(t.id)) {
      const restored = revertedById.get(t.id) || 'Stalled with no progress';
      return { ...t, status: 'error', recovered_by_integrator: false, summary: restored, detail: restored };
    }
    return t.status === 'in_progress' ? { ...t, status: 'pending' } : t;
  });

  const nextGoalCard = snap.goal_card
    ? {
        ...snap.goal_card,
        subtitle:
          typeof snap.goal_card.subtitle === 'string' && /\bIn progress$/i.test(snap.goal_card.subtitle.trim())
            ? snap.goal_card.subtitle.trim().replace(/\bIn progress$/i, 'Cancelled')
            : snap.goal_card.subtitle,
        is_pending: false,
        queued_requests: Array.isArray(snap.goal_card.queued_requests) ? snap.goal_card.queued_requests : [],
      }
    : snap.goal_card;

  const hasCurrentRunVerdict = Boolean(
    !snap.jury_pending_new_run &&
      snap.jury?.current_run_ready === true &&
      snap.best_min_score != null &&
      snap.best_min_score !== '' &&
      Number.isFinite(Number(snap.best_min_score)) &&
      ((Array.isArray(snap.verdicts) && snap.verdicts.length > 0) ||
        Number(snap.current_run_rounds || 0) > 0 ||
        Number(snap.jury?.completed_rounds || 0) > 0)
  );
  const nextJury = hasCurrentRunVerdict
    ? buildJuryState({
        currentRunReady: true,
        completedRounds: Math.max(1, Number(snap.jury?.completed_rounds || snap.current_run_rounds || 0)),
        latestRoundScore: snap.best_min_score,
        judgesTotal: snap.jury?.judges_total || 0,
        judgesDone: snap.jury?.judges_done || 0,
      })
    : buildJuryState({
        currentRunReady: false,
        completedRounds: 0,
        latestRoundScore: null,
        judgesTotal: snap.jury?.judges_total || 0,
        judgesDone: snap.jury?.judges_done || 0,
      });

  const nextSnap = {
    ...snap,
    status: 'cancelled',
    quota_pause: null,
    live_headline_fr: 'Run cancelled',
    jury: nextJury,
    current_run_jury_done: nextJury.current_run_ready,
    hide_overview_score: !nextJury.current_run_ready,
    jury_chat_open: false,
    goal_card: nextGoalCard,
    agents: cleanedAgents,
    needs_user_count: 0,
    tasks: cleanedTasks,
    live_bar: {
      ...snap.live_bar,
      headline_fr: 'Run cancelled',
      active_agents_count: 0,
      total_agents_count: cleanedAgents.length,
      updated_at: cancelTs || snap.live_bar?.updated_at || new Date().toISOString(),
    },
  };

  nextSnap.etag = createHash('sha256')
    .update(
      `${snap.etag || ''}|cancelled|${cancelTs || ''}|${cleanedAgents.length}|0|${nextJury.current_run_ready ? 1 : 0}|${nextGoalCard?.is_pending ? 1 : 0}|${nextGoalCard?.subtitle || ''}`
    )
    .digest('hex')
    .slice(0, 20);
  return nextSnap;
}

function buildRawRunSnapshot(runId) {
  if (!isValidRunId(runId)) return null;
  const runDir = findRunDir(runId);
  if (!runDir || !existsSync(runDir)) return null;

  const evK = statKey(join(runDir, 'live_events.jsonl'));
  const stK = statKey(join(runDir, 'arena_state.json'));
  const cpK = statKey(join(runDir, 'resume_checkpoint.json'));
  const jnK = statKey(join(runDir, 'jury_notes.jsonl'));
  const abDirK = statKey(join(runDir, 'visual_ab'));
  const evStKey = `${evK}|${stK}|${cpK}|${jnK}|${abDirK}`;

  const cached = _snapshotCache.get(runId);
  if (cached && cached.evStKey === evStKey && (!cached.expiresAt || Date.now() < cached.expiresAt)) {
    let valid = true;
    if (cached.dependsOnParentTk) {
      const cachedParentPath =
        cached.parentConvId && isValidConvId(cached.parentConvId)
          ? join(BRAIN_DIR, cached.parentConvId, '.system_generated', 'logs', 'transcript.jsonl')
          : '';
      const cachedParentTk =
        cachedParentPath && isInsideDir(BRAIN_DIR, cachedParentPath) ? statKey(cachedParentPath) : '';
      if (cached.parentTk !== cachedParentTk) valid = false;
    }
    if (valid && cached.hasUnmatchedAgents) {
      if (cached.brainDirKey !== statKey(BRAIN_DIR)) {
        valid = false;
      } else if (_brainPendingDirs.size > 0) {
        for (const pendingId of _brainPendingDirs) {
          const pTr = join(BRAIN_DIR, pendingId, '.system_generated', 'logs', 'transcript.jsonl');
          if (statKey(pTr)) {
            valid = false;
            break;
          }
        }
      }
    }
    if (valid && cached.childConvIds && cached.childConvIds.length > 0) {
      for (let i = 0; i < cached.childConvIds.length; i++) {
        const cid = cached.childConvIds[i];
        const cPath = join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
        const cTk = isInsideDir(BRAIN_DIR, cPath) ? statKey(cPath) : '';
        if (cTk !== cached.childTks[i]) {
          valid = false;
          break;
        }
      }
    }
    if (valid && cached.artifactPaths && cached.artifactPaths.length > 0) {
      for (let i = 0; i < cached.artifactPaths.length; i++) {
        if (statKey(cached.artifactPaths[i]) !== cached.artifactTks[i]) {
          valid = false;
          break;
        }
      }
    }
    if (valid) {
      return cached.snap;
    }
  }

  const events = readLiveEventsFile(runDir);
  const state = readArenaStateFile(runDir) || {};
  const isLegacyV4 = events.length === 0 && !String(state?.final_summary?.engine_version || '').startsWith('5.');

  const startEv = events.find((e) => e.type === 'run_started')?.data || {};
  const finishEv = findLast(events, (e) => isTerminalFinishEvent(e))?.data || null;
  const parentConvId = startEv.parent_conversation_id || state.parent_conversation_id || null;
  const parentTrPath =
    parentConvId && isValidConvId(parentConvId)
      ? join(BRAIN_DIR, parentConvId, '.system_generated', 'logs', 'transcript.jsonl')
      : '';
  const parentTk = parentTrPath && isInsideDir(BRAIN_DIR, parentTrPath) ? statKey(parentTrPath) : '';

  const snapKey = `${evStKey}|${parentTk}`;

  const latestPhaseEv = findLast(events, (e) => e.type === 'phase_started')?.data || null;
  const latestWaveEv = findLast(events, (e) => e.type === 'wave_progress')?.data || null;
  const latestGoalEv = findLast(events, (e) => e.type === 'goal_updated')?.data || null;
  const latestFinalRenderEv = findLast(events, (e) => e.type === 'final_render_ready') || null;
  const latestPreflight = findLast(events, (e) => e.type === 'preflight_done')?.data || state.preflight_final || null;
  const abDecision = findLast(events, (e) => e.type === 'ab_decision')?.data || state.ab_visual_decision || null;

  const stages = buildStageDefinitions(isLegacyV4);
  const agentsMap = new Map();

  for (const ev of events) {
    if (ev.type === 'agent_started' && ev.data) {
      const d = ev.data;
      agentsMap.set(d.agent_key, {
        id: d.agent_key,
        stage_id: mapStageBucket(d.stage_id, isLegacyV4),
        raw_stage: d.stage_id,
        role: stripLongDashes(d.role || d.agent_key),
        model: d.model || 'inherit',
        studio_id: d.studio_id || '',
        status: 'running',
        started_at: ev.ts,
        finished_at: null,
        duration_s: null,
        conversation_id: d.conversation_id || null,
        detail_fr: stripLongDashes(d.detail_fr || 'Working'),
        summary_fr: '',
        error: null,
        stalled_count: 0,
        last_stall_kind: null,
        recovered_from_stall: false,
        recovered_by_integrator: false,
        stalled: false,
        needs_user: Boolean(d.needs_user),
        needs_user_reason: d.needs_user ? formatNeedsUserReason(d.needs_user_reason, 'Needs your input') : '',
      });
    } else if (ev.type === 'agent_needs_user' && ev.data) {
      const d = ev.data;
      const existing = agentsMap.get(d.agent_key);
      if (existing) {
        const flag = d.needs_user !== false;
        existing.needs_user = flag;
        existing.needs_user_reason = flag
          ? formatNeedsUserReason(d.needs_user_reason || d.reason, 'Needs your input')
          : '';
        agentsMap.set(d.agent_key, existing);
      }
    } else if (ev.type === 'agent_stalled' && ev.data) {
      const d = ev.data;
      const existing = agentsMap.get(d.agent_key) || {
        id: d.agent_key,
        stage_id: mapStageBucket(d.stage_id, isLegacyV4),
        raw_stage: d.stage_id,
        role: stripLongDashes(d.role || d.agent_key),
        model: d.model || 'inherit',
        studio_id: d.studio_id || '',
        status: 'running',
        started_at: ev.ts,
        finished_at: null,
        duration_s: null,
        conversation_id: d.conversation_id || null,
        detail_fr: '',
        summary_fr: '',
        error: null,
        stalled_count: 0,
        last_stall_kind: null,
        recovered_from_stall: false,
        recovered_by_integrator: false,
        stalled: false,
      };
      existing.stalled_count = (existing.stalled_count || 0) + 1;
      existing.last_stall_kind = d.kind ? stripLongDashes(String(d.kind)) : existing.last_stall_kind || 'stall';
      const recAttempt = Number(d.recovery_attempt || 0);
      if (recAttempt > 0) {
        existing.status = 'running';
        existing.detail_fr =
          existing.last_stall_kind === 'hard_timeout'
            ? `Recovering after timeout (attempt ${recAttempt})`
            : `Recovering after stall (attempt ${recAttempt})`;
      } else {
        existing.detail_fr =
          existing.last_stall_kind === 'hard_timeout'
            ? 'Timed out after hard limit'
            : 'Stalled with no progress';
      }
      agentsMap.set(d.agent_key, existing);
    } else if (ev.type === 'agent_finished' && ev.data) {
      const d = ev.data;
      const existing = agentsMap.get(d.agent_key) || {
        id: d.agent_key,
        stage_id: mapStageBucket(d.stage_id, isLegacyV4),
        raw_stage: d.stage_id,
        role: stripLongDashes(d.role || d.agent_key),
        model: d.model || 'inherit',
        studio_id: d.studio_id || '',
        started_at: ev.ts,
        detail_fr: '',
        stalled_count: 0,
        last_stall_kind: null,
        recovered_from_stall: false,
        recovered_by_integrator: false,
        stalled: false,
      };
      existing.status = d.ok ? 'done' : 'error';
      existing.finished_at = ev.ts;
      existing.duration_s = d.duration_s ?? existing.duration_s;
      existing.tokens = normalizeAgentTokens(d.tokens) || existing.tokens || null;
      existing.conversation_id = d.conversation_id || existing.conversation_id;
      existing.summary_fr = stripLongDashes(d.summary_fr || existing.summary_fr || '');
      const recAttemptsPayload = Number(d.stall_recovery_attempts || 0);
      const priorStallCount = Number(existing.stalled_count || 0);
      existing.recovered_from_stall = Boolean(d.ok && (d.recovered_from_stall || priorStallCount > 0));
      existing.stalled = Boolean(!d.ok && (d.stalled || priorStallCount > 0));
      existing.stalled_count = Math.max(
        priorStallCount,
        Number.isFinite(recAttemptsPayload) && recAttemptsPayload > 0 ? recAttemptsPayload : 0,
        existing.recovered_from_stall || existing.stalled ? 1 : 0
      );
      if (d.detail_fr) {
        existing.detail_fr = stripLongDashes(d.detail_fr);
      } else if (
        !existing.detail_fr ||
        /^(Working|En cours de travail|Recovering after )/i.test(String(existing.detail_fr).trim())
      ) {
        existing.detail_fr =
          existing.summary_fr ||
          (d.ok ? 'Completed' : existing.stalled ? 'Stalled and timed out' : 'Isolated error');
      }
      existing.error = d.error ? stripLongDashes(d.error) : null;
      if (d.ok) {
        existing.needs_user = false;
        existing.needs_user_reason = '';
      } else if (d.needs_user === true) {
        existing.needs_user = true;
        existing.needs_user_reason = formatNeedsUserReason(d.needs_user_reason || d.error, 'Needs your intervention');
      } else {
        existing.needs_user = false;
        existing.needs_user_reason = '';
      }
      agentsMap.set(d.agent_key, existing);
    }
  }

  const telCalls = state?.telemetry?.agent_calls || [];
  if (agentsMap.size === 0 && telCalls.length > 0) {
    telCalls.forEach((c, idx) => {
      const key = `tel_${idx}`;
      agentsMap.set(key, {
        id: key,
        stage_id: mapStageBucket(c.phase, isLegacyV4),
        raw_stage: c.phase,
        role: stripLongDashes(c.role || c.phase),
        model: c.model || 'inherit',
        studio_id: '',
        status: c.ok ? 'done' : 'error',
        started_at: state.updated_at || '',
        finished_at: state.updated_at || '',
        duration_s: c.duration_s ?? null,
        tokens: normalizeAgentTokens(c.tokens),
        conversation_id: c.conversation_id || null,
        detail_fr: c.ok ? 'Completed successfully' : 'Isolated error',
        summary_fr: '',
        error: c.error || null,
        stalled_count: c.stalled || c.recovered_from_stall ? 1 : 0,
        last_stall_kind: c.stalled ? 'stall' : null,
        recovered_from_stall: Boolean(c.ok && c.recovered_from_stall),
        recovered_by_integrator: false,
        stalled: Boolean(!c.ok && c.stalled),
      });
    });
  } else if (agentsMap.size === 0 && isLegacyV4) {
    const sh = state.sharpened_pack || state.prompt_pack;
    if (sh) {
      agentsMap.set('v4_sharpen', {
        id: 'v4_sharpen',
        stage_id: 'v4_m1_sharpen',
        role: 'Brief Sharpener (Reframe + Sharpen)',
        model: 'Gemini 4 Flagship',
        studio_id: (state.active_studios || [])[0] || '',
        status: 'done',
        duration_s: null,
        conversation_id: null,
        detail_fr: `${(sh.expert_terms || []).length} expert terms and proof criteria defined`,
        summary_fr: stripLongDashes(String(sh.sharpened_task || '')).slice(0, 220),
      });
    }
    if (state.skills_pack) {
      const skCount = (state.skills_pack.selected_skills || []).length;
      const mcpCount = (state.skills_pack.selected_mcp_servers || []).length;
      agentsMap.set('v4_skills', {
        id: 'v4_skills',
        stage_id: 'v4_0_studios',
        role: 'Studio & Skills Router',
        model: 'Gemini 4 Flagship',
        studio_id: (state.active_studios || [])[0] || '',
        status: 'done',
        duration_s: null,
        conversation_id: null,
        detail_fr: `${(state.active_studios || []).map(studioLabel).join(' + ')} · ${skCount} skills · ${mcpCount} MCP`,
        summary_fr: stripLongDashes((state.skills_pack.compliance_checks || []).slice(0, 2).join('; ')).slice(0, 220),
      });
    }
    if (state.grounding_dossier) {
      const refCount = (state.grounding_dossier.verified_references || []).length;
      agentsMap.set('v4_ground', {
        id: 'v4_ground',
        stage_id: 'v4_05_refs',
        role: 'Studio Grounding & References',
        model: 'flash',
        studio_id: (state.active_studios || [])[0] || '',
        status: 'done',
        duration_s: null,
        conversation_id: null,
        detail_fr: `${refCount} reference${refCount === 1 ? '' : 's'} verified before generation`,
        summary_fr: stripLongDashes((state.grounding_dossier.verified_references || []).slice(0, 2).join('; ')).slice(0, 220),
      });
    }
    const plan = state.architect_plan || state.director_pack || state.plan_pack;
    if (plan) {
      agentsMap.set('v4_arch', {
        id: 'v4_arch',
        stage_id: 'v4_1_arch',
        role: 'Lead Architect & Plan',
        model: 'Gemini 4 Flagship',
        studio_id: (state.active_studios || [])[0] || '',
        status: 'done',
        duration_s: null,
        conversation_id: null,
        detail_fr: `${(plan.angles || []).length} competing tracks · ${(plan.must_haves || []).length} must-haves`,
        summary_fr: stripLongDashes((plan.must_haves || []).slice(0, 2).join('; ')).slice(0, 220),
      });
      const angles = plan.angles || [];
      angles.forEach((ang, i) => {
        agentsMap.set(`v4_comp_${i}`, {
          id: `v4_comp_${i}`,
          stage_id: 'v4_2_tournoi',
          role: stripLongDashes(ang.name || `Track ${i + 1}`).slice(0, 56),
          model: 'Gemini 4 Flagship',
          studio_id: (state.active_studios || [])[i % Math.max(1, (state.active_studios || []).length)] || '',
          status: state.total_succeeded_competitors > 0 || state.semifinalists?.length ? 'done' : 'pending',
          duration_s: null,
          conversation_id: null,
          detail_fr: stripLongDashes(ang.strategy || 'Parallel track exploration').slice(0, 140),
          summary_fr: stripLongDashes(ang.strategy || '').slice(0, 220),
        });
      });
    }
    if (Array.isArray(state.semifinalists) && state.semifinalists.length > 0) {
      state.semifinalists.forEach((sf, i) => {
        agentsMap.set(`v4_semi_${i}`, {
          id: `v4_semi_${i}`,
          stage_id: 'v4_3_finale',
          role: `Semifinalist · ${stripLongDashes(sf.wave_name || `Wave ${i + 1}`)}`,
          model: 'Gemini 4 Flagship',
          studio_id: (state.active_studios || [])[0] || '',
          status: 'done',
          duration_s: null,
          conversation_id: null,
          detail_fr: `${(sf.key_breakthroughs || []).length} breakthrough(s) merged`,
          summary_fr: stripLongDashes(sf.summary || '').slice(0, 220),
        });
      });
    }
    if (state.best_champion || state.champion_v1) {
      const ch = state.best_champion || state.champion_v1;
      agentsMap.set('v4_finale', {
        id: 'v4_finale',
        stage_id: 'v4_3_finale',
        role: 'Grand Finale (Champion)',
        model: 'Gemini 4 Flagship',
        studio_id: (state.active_studios || [])[0] || '',
        status: 'done',
        duration_s: null,
        conversation_id: null,
        detail_fr: `Merged ${(ch.merged_from || []).length} source(s) · ${(ch.files_touched || []).length} file(s)`,
        summary_fr: stripLongDashes(ch.summary || '').slice(0, 240),
      });
    }
    for (const [jIdx, v] of (state.best_verdicts || []).entries()) {
      const hasCap = Array.isArray(v.caps_applied) && v.caps_applied.length > 0;
      agentsMap.set(`v4_judge_${jIdx}`, {
        id: `v4_judge_${jIdx}`,
        stage_id: 'v4_4_jury',
        role: stripLongDashes(v.judge || `Judge ${jIdx + 1}`),
        model: 'Gemini 4 Flagship',
        studio_id: (state.active_studios || [])[0] || '',
        status: 'done',
        duration_s: null,
        conversation_id: null,
        detail_fr: `Score ${v.score}/100${hasCap ? ' · Cap applied' : ''} · ${(v.blocking_issues || []).length} blocker(s)`,
        summary_fr: stripLongDashes((v.blocking_issues || [])[0] || v.verdict_summary || v.verdict || '').slice(0, 220),
      });
    }
  }

  const roundEvents = events.filter((e) => isRoundJudgedEvent(e)).map((e) => e.data || {});
  const lastRoundIdx = events.reduce((acc, e, i) => (isRoundJudgedEvent(e) ? i : acc), -1);
  const livePartialVerdicts = events
    .slice(lastRoundIdx + 1)
    .filter((e) => e.type === 'agent_finished' && e.data?.judge_partial && typeof e.data.judge_partial === 'object')
    .map((e) => ({
      ...e.data.judge_partial,
      ts: e.ts || '',
      is_live_partial: true,
    }));
  const experimentLog = state.experiment_log?.length ? state.experiment_log : roundEvents;
  const latestRoundWithVerdicts = findLast(roundEvents, (r) => Array.isArray(r?.verdicts) && r.verdicts.length > 0);
  const latestVerdicts = (
    latestRoundWithVerdicts?.verdicts ||
    state.best_verdicts ||
    []
  ).map((v) => ({ ...v }));

  const rawTask = extractReadableTask(runId, startEv, state, null);
  const rawAgents = [...agentsMap.values()];
  attachBrainConversationIds(runId, rawTask, rawAgents, latestVerdicts, runDir);

  const agents = [];
  const trNeedsByAgentId = new Map();
  const childConvIds = [];
  const childTks = [];
  const seenChildCids = new Set();
  for (const ag of rawAgents) {
    if (ag.conversation_id) {
      if (isValidConvId(ag.conversation_id) && !seenChildCids.has(ag.conversation_id)) {
        seenChildCids.add(ag.conversation_id);
        const cPath = join(BRAIN_DIR, ag.conversation_id, '.system_generated', 'logs', 'transcript.jsonl');
        childConvIds.push(ag.conversation_id);
        childTks.push(isInsideDir(BRAIN_DIR, cPath) ? statKey(cPath) : '');
      }
      const tr = readAgentTranscript(ag.conversation_id, 12);
      ag.step_count = tr.stepCount;
      if (tr.exists) {
        trNeedsByAgentId.set(ag.id, {
          needs_user: Boolean(tr.needs_user),
          needs_user_reason: tr.needs_user ? formatNeedsUserReason(tr.needs_user_reason, 'Needs your input') : '',
        });
      }
      if (tr.currentActivity && ag.status === 'running') {
        ag.live_action_fr = tr.currentActivity.text;
        ag.live_action_icon = tr.currentActivity.icon;
      }
      if ((!ag.model || ag.model === 'inherit') && tr.model) {
        ag.model = tr.model;
      }
    } else {
      ag.step_count = ag.step_count || 1;
    }
    const isJuryOrChamp =
      String(ag.stage_id || '').includes('jury') ||
      String(ag.stage_id || '').includes('fusion') ||
      String(ag.stage_id || '').includes('finale');
    const roundBoost = isJuryOrChamp ? Math.max(0, (experimentLog?.length || 1) - 1) : 0;
    ag.exchange_count = (ag.status === 'done' ? 2 : 1) + roundBoost;
    ag.mascot_key = resolveAgentMascotKey(ag);
    ag.needs_user = Boolean(ag.needs_user);
    ag.needs_user_reason = ag.needs_user ? formatNeedsUserReason(ag.needs_user_reason, 'Needs your input') : '';
    agents.push(ag);
  }

  if (!isLegacyV4 && (events.length > 0 || state.active_studios)) {
    const studiosList = startEv.active_studios || state.active_studios || [];
    agents.unshift({
      id: 'stage_0_core',
      stage_id: 's0_init',
      raw_stage: 'stage_0',
      role: 'Studio & RAM Router',
      mascot_key: 'studios',
      model: 'Python (0 tokens)',
      studio_id: studiosList[0] || '',
      status: 'done',
      started_at: events[0]?.ts || state.updated_at || '',
      finished_at: events[0]?.ts || state.updated_at || '',
      duration_s: 0.1,
      conversation_id: null,
      detail_fr: `${studiosList.map(studioLabel).join(' + ') || 'General'}${startEv.free_ram_gb != null ? ` · Free RAM ${startEv.free_ram_gb} GB` : ''}`,
      summary_fr: `Mode ${startEv.profile || 'adaptive'} · Safe backup: ${startEv.git_enabled ? 'Git' : 'local'}`,
      step_count: 1,
      exchange_count: 2,
      needs_user: false,
      needs_user_reason: '',
    });
  }

  for (const v of latestVerdicts) {
    v.mascot_key = resolveJudgeMascotKey(v, agents);
  }
  for (const v of livePartialVerdicts) {
    v.mascot_key = resolveJudgeMascotKey(v, agents);
  }
  const canonicalExperimentLog = (experimentLog || []).map((r) => {
    if (!r || typeof r !== 'object' || !Array.isArray(r.verdicts)) return r;
    return {
      ...r,
      verdicts: r.verdicts.map((v) =>
        v && typeof v === 'object' ? { ...v, mascot_key: resolveJudgeMascotKey(v, agents) } : v
      ),
    };
  });

  const startedAtIso = events[0]?.ts || state.updated_at || new Date().toISOString();
  const runStartMs = (events[0]?.ts ? Date.parse(events[0].ts) : 0) || parseRunStartMs(runId) || 0;

  const artifactCancelled =
    events.some((e) => e && /^run_cancell?ed$/i.test(String(e.type || ''))) ||
    isCancelStatus(finishEv?.status) ||
    isCancelStatus(state.status) ||
    isCancelStatus(state.phase_completed);

  const quotaPauseRaw = artifactCancelled ? null : extractQuotaPauseInfo(state, events, runDir);

  const isFailed =
    !artifactCancelled &&
    (finishEv?.status === 'failed' || finishEv?.status === 'error' || finishEv?.ok === false ||
      state.status === 'failed' || state.status === 'error' || state.status === 'interrupted');

  const isDone = !artifactCancelled && (isFailed || Boolean(finishEv) || state.phase_completed === 'done');

  const parentCancel =
    !artifactCancelled && !isDone && parentConvId
      ? detectParentTranscriptCancellation(parentConvId, runId, runStartMs)
      : { cancelled: false, ts: '' };

  const isCancelled = artifactCancelled || parentCancel.cancelled;
  const quotaPause = !isCancelled && !isDone && !isFailed ? quotaPauseRaw : null;
  const isPausedQuota = Boolean(quotaPause);

  // A run killed mid-flight (app closed, server restart) never writes a final event.
  const mt = Math.max(statKeyMtime(stK), statKeyMtime(evK), statKeyMtime(cpK));
  const lastSignMs = Math.max(mt, ...childTks.map((k) => statKeyMtime(k)));
  const isAbandoned =
    !isCancelled && !isDone && !isPausedQuota && lastSignMs > 0 && Date.now() - lastSignMs >= RUN_ABANDONED_MS;

  if (isCancelled || isPausedQuota || isAbandoned) {
    for (const ag of agents) {
      if (ag.status === 'running') {
        ag.status = 'paused';
        ag.live_action_fr = '';
        if (isAbandoned) {
          ag.detail_fr = 'Interrupted before finishing';
        } else if (!ag.detail_fr || /^(Working|En cours)$/i.test(String(ag.detail_fr).trim())) {
          ag.detail_fr = isCancelled ? 'Stopped when run was cancelled' : 'Paused for quota reset';
        }
      }
    }
  }

  applyIntegratorRecovery(agents, { isDone, isFailed, isCancelled, isPausedQuota });

  const runningAgents = isCancelled || isPausedQuota ? [] : agents.filter((a) => a.status === 'running');
  const recentlyActive = !isCancelled && !isDone && !isPausedQuota && mt > 0 && Date.now() - mt < RUN_IDLE_MS;
  const status = isCancelled
    ? 'cancelled'
    : isPausedQuota
      ? 'paused_quota'
      : isFailed
        ? 'failed'
        : isDone
          ? 'done'
          : runningAgents.length > 0 || recentlyActive
            ? 'running'
            : 'paused';

  for (const ag of agents) {
    if (isCancelled || isPausedQuota || (isDone && !isFailed) || ag.status === 'done' || ag.status === 'pending') {
      ag.needs_user = false;
      ag.needs_user_reason = '';
      continue;
    }
    if (ag.needs_user === true) {
      ag.needs_user_reason = formatNeedsUserReason(ag.needs_user_reason, 'Needs your input');
      continue;
    }
    const trNeeds = trNeedsByAgentId.get(ag.id);
    if (trNeeds) {
      if (trNeeds.needs_user) {
        ag.needs_user = true;
        ag.needs_user_reason = trNeeds.needs_user_reason;
        continue;
      }
      if (ag.status === 'error') {
        const errNu = detectAgentNeedsUser([], ag.status, ag.error || ag.detail_fr || '');
        ag.needs_user = errNu.needs_user;
        ag.needs_user_reason = errNu.needs_user_reason;
      } else {
        ag.needs_user = false;
        ag.needs_user_reason = '';
      }
      continue;
    }
    const nu = detectAgentNeedsUser([], ag.status, ag.error || ag.live_action_fr || ag.detail_fr || '');
    ag.needs_user = nu.needs_user;
    ag.needs_user_reason = nu.needs_user_reason;
  }
  const needsUserCount = countNeedsUserAgents(agents);

  // Progressive Swarm-style roster: ONLY real started/completed agents enter snap.agents
  // (upcoming steps live cleanly in GOAL tasks; zero ghost Track 1..N placeholders).

  let liveHeadlineFr = 'Idle';
  if (isCancelled) {
    liveHeadlineFr = 'Run cancelled';
  } else if (isPausedQuota) {
    liveHeadlineFr = 'Paused for quota reset';
  } else if (isAbandoned) {
    liveHeadlineFr = 'Run interrupted';
  } else if (isFailed) {
    liveHeadlineFr = 'Run failed';
  } else if (isDone) {
    const scoreStr = finishEv?.best_min_score ?? state.best_min_score ?? (experimentLog.at(-1)?.min_score ?? null);
    liveHeadlineFr = scoreStr != null && scoreStr >= (startEv.target_score ?? 93) ? 'Approved by Jury' : 'Run completed';
  } else if (runningAgents.length > 0) {
    const focusAg = runningAgents[runningAgents.length - 1];
    liveHeadlineFr = String(focusAg.live_action_fr || focusAg.detail_fr || `${focusAg.role} active`).slice(0, 64);
  } else if (latestPhaseEv?.stage_label) {
    liveHeadlineFr = stripLongDashes(latestPhaseEv.stage_label).slice(0, 54);
  } else if (state.phase_completed) {
    liveHeadlineFr = translatePhaseCodeFr(state.phase_completed);
  }

  let progressPct = 0;
  if (isDone) {
    progressPct = 100;
  } else if (latestPhaseEv?.progress_pct != null) {
    progressPct = Math.min(98, Number(latestPhaseEv.progress_pct));
  } else if (experimentLog.length > 0 || state.best_verdicts?.length) {
    progressPct = 82;
  } else if (state.best_champion || state.champion_v1) {
    progressPct = 66;
  } else if (state.semifinalists?.length) {
    progressPct = 52;
  } else if (state.architect_plan || state.director_pack) {
    progressPct = 32;
  } else if (state.grounding_dossier) {
    progressPct = 20;
  }

  const wallSeconds =
    finishEv?.total_wall_s ??
    state?.final_summary?.total_wall_s ??
    state?.telemetry?.total_wall_s ??
    0;

  const artifacts = collectRunArtifacts(runId, state, events, runDir);
  const juryNotes = readJuryNotes(runDir);
  const inJuryReviewPhase = isInJuryReviewImproverPhase({
    status,
    isDone,
    isFailed,
    isCancelled,
    latestPhaseEv,
    latestFinalRenderEv,
    state,
    agents,
    experimentLog,
    livePartialVerdicts,
    latestVerdicts,
  });
  const finalRender = buildFinalRender(runId, artifacts, {
    latestFinalRenderEv,
    isDone,
    inJuryReviewPhase,
    roundCount: experimentLog.length,
  });
  const juryChatOpen = Boolean(
    status === 'running' &&
      !isDone &&
      !isFailed &&
      !isCancelled &&
      finalRender?.ready === true &&
      inJuryReviewPhase
  );
  const activeStudios = startEv.active_studios || state.active_studios || [];

  const skillsUsed =
    state.director_pack?.selected_skills ||
    state.skills_pack?.selected_skills ||
    [];
  const mcpUsed =
    state.director_pack?.selected_mcp_servers ||
    state.skills_pack?.selected_mcp_servers ||
    [];

  const targetScoreVal = startEv.target_score ?? 93;
  const directorPack = state?.director_pack && typeof state.director_pack === 'object' ? state.director_pack : null;
  const goalOverrides = {
    goal_title:
      sanitizeGoalOverride(latestGoalEv?.goal_title, 96) ||
      sanitizeGoalOverride(startEv?.goal_title, 96) ||
      sanitizeGoalOverride(directorPack?.goal_title, 96),
    goal_subtitle:
      sanitizeGoalOverride(latestGoalEv?.goal_subtitle, 88) ||
      sanitizeGoalOverride(startEv?.goal_subtitle, 88) ||
      sanitizeGoalOverride(directorPack?.goal_subtitle, 88),
  };
  const { goal_card, tasks } = buildTournamentGoalAndTasks(
    rawTask,
    agents,
    activeStudios,
    targetScoreVal,
    experimentLog,
    status,
    goalOverrides,
    isFailed
  );
  const board_posts = buildTournamentBoardPosts(
    events,
    agents,
    latestVerdicts,
    abDecision,
    startEv,
    finishEv,
    rawTask
  );

  const phase_timings = computePhaseTimings(agents);
  const currentRunJudges = agents.filter((a) => phaseBucketOfAgent(a) === 'jury');
  const currentRunJudgesDone = currentRunJudges.filter((a) => a.status === 'done');
  const allCurrentJudgesDone =
    currentRunJudges.length > 0 && currentRunJudgesDone.length === currentRunJudges.length;
  const judgeFinishByKey = new Map();
  for (const ev of events.slice(lastRoundIdx + 1)) {
    if (ev?.type !== 'agent_finished' || !ev.data || !ev.data.ok) continue;
    const d = ev.data;
    const ag = agentsMap.get(d.agent_key);
    if (!ag || phaseBucketOfAgent(ag) !== 'jury') continue;
    const rawSc = d.judge_partial?.score ?? d.score;
    if (rawSc !== null && rawSc !== undefined && rawSc !== '' && Number.isFinite(Number(rawSc))) {
      judgeFinishByKey.set(d.agent_key, Number(rawSc));
    }
  }
  const judgeFinishScores = [...judgeFinishByKey.values()];
  const livePartialScores = livePartialVerdicts
    .map((v) => v?.score)
    .filter((x) => x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x)))
    .map((x) => Number(x));
  const effectiveJudgeScores =
    judgeFinishScores.length >= livePartialScores.length ? judgeFinishScores : livePartialScores;
  const allCurrentJudgesScored =
    allCurrentJudgesDone && effectiveJudgeScores.length >= currentRunJudges.length;

  const verdictScores = latestVerdicts
    .map((v) => v?.score)
    .filter((x) => x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x)))
    .map((x) => Number(x));
  const fallbackAllJudgesMin = allCurrentJudgesScored ? Math.min(...effectiveJudgeScores) : null;
  const fallbackAllJudgesAvg = allCurrentJudgesScored
    ? Math.round((effectiveJudgeScores.reduce((sum, n) => sum + n, 0) / effectiveJudgeScores.length) * 10) / 10
    : null;
  const bestMinScore =
    finishEv?.best_min_score ??
    state.best_min_score ??
    experimentLog.at(-1)?.min_score ??
    (verdictScores.length > 0 ? Math.min(...verdictScores) : fallbackAllJudgesMin);
  const bestAvgScore =
    finishEv?.best_avg_score ??
    state.best_avg_score ??
    experimentLog.at(-1)?.avg_score ??
    (verdictScores.length > 0
      ? Math.round((verdictScores.reduce((sum, n) => sum + n, 0) / verdictScores.length) * 10) / 10
      : fallbackAllJudgesAvg);
  const hasNumericScore =
    bestMinScore !== null &&
    bestMinScore !== undefined &&
    bestMinScore !== '' &&
    Number.isFinite(Number(bestMinScore));
  const hasCompletedJuryRound =
    roundEvents.length > 0 ||
    (Array.isArray(state.experiment_log) && state.experiment_log.length > 0);
  const hasExplicitRunVerdict =
    verdictScores.length > 0 ||
    (isDone &&
      !isCancelled &&
      !isFailed &&
      ((finishEv?.best_min_score != null && Number.isFinite(Number(finishEv.best_min_score))) ||
        (state.best_min_score != null && Number.isFinite(Number(state.best_min_score)))));
  const currentRunJuryReady = Boolean(
    hasNumericScore &&
      !isFailed &&
      (hasCompletedJuryRound || allCurrentJudgesScored || hasExplicitRunVerdict)
  );
  const currentRunJuryDone = currentRunJuryReady;
  const hideOverviewScore = !currentRunJuryReady;
  const juryState = buildJuryState({
    currentRunReady: currentRunJuryReady,
    completedRounds: experimentLog.length > 0 ? experimentLog.length : currentRunJuryReady ? 1 : 0,
    latestRoundScore: bestMinScore,
    judgesTotal: currentRunJudges.length,
    judgesDone: currentRunJudgesDone.length,
  });
  const previousJuryRuns = [];

  const lastEvTs = events.at(-1)?.ts || '';
  const stateUpdMs = state.updated_at ? Date.parse(state.updated_at) : 0;
  const lastEvMs = lastEvTs ? Date.parse(lastEvTs) : 0;
  const latestRunUpdatedAt =
    parentCancel.ts ||
    (Number.isFinite(lastEvMs) && lastEvMs > (Number.isFinite(stateUpdMs) ? stateUpdMs : 0)
      ? lastEvTs
      : state.updated_at || lastEvTs) ||
    startedAtIso;

  const executionMode = resolveExecutionMode(startEv, state, events, finishEv);
  const snapshot = {
    run_id: runId,
    parent_conversation_id: parentConvId,
    is_demo: false,
    is_legacy_v4: isLegacyV4,
    engine_version: startEv.engine_version || state?.final_summary?.engine_version || (isLegacyV4 ? '4.x' : '5.7-studio-proof-live'),
    status,
    quota_pause: quotaPause,
    live_headline_fr: stripLongDashes(liveHeadlineFr),
    raw_task: rawTask,
    goal_card,
    tasks,
    board_posts,
    profile: startEv.profile || state?.final_summary?.profile || 'studio',
    execution_mode: executionMode,
    active_studios: activeStudios,
    active_studio_names: activeStudios.map(studioLabel),
    is_hybrid: Boolean(startEv.is_hybrid ?? activeStudios.length >= 2),
    free_ram_gb: startEv.free_ram_gb ?? null,
    git_enabled: Boolean(startEv.git_enabled ?? (experimentLog.some((r) => r.git_action && r.git_action !== 'none'))),
    require_visual_proof: Boolean(startEv.require_visual_proof),
    visual_ab_enabled: Boolean(startEv.visual_ab_enabled),
    target_score: targetScoreVal,
    max_rounds: startEv.max_rounds ?? 2,
    live_bar: {
      headline_fr: stripLongDashes(liveHeadlineFr),
      progress_pct: progressPct,
      active_agents_count: runningAgents.length,
      total_agents_count: agents.length,
      started_at: startedAtIso,
      updated_at: latestRunUpdatedAt,
      elapsed_s: wallSeconds,
      wave: latestWaveEv,
    },
    stages,
    agents,
    needs_user_count: needsUserCount,
    phase_timings,
    verdicts: latestVerdicts,
    live_partial_verdicts: livePartialVerdicts,
    experiment_log: canonicalExperimentLog,
    current_run_rounds: canonicalExperimentLog.length,
    preflight: latestPreflight,
    ab_decision: abDecision,
    artifacts,
    final_render: finalRender,
    jury_notes: juryNotes,
    jury_chat_open: juryChatOpen,
    skills_used: skillsUsed,
    mcp_servers_used: mcpUsed,
    best_min_score: bestMinScore,
    best_avg_score: bestAvgScore,
    jury: juryState,
    current_run_jury_done: currentRunJuryDone,
    hide_overview_score: hideOverviewScore,
    previous_jury_runs: previousJuryRuns,
    live_events_tail: events.slice(-25),
  };

  snapshot.etag = createHash('sha256')
    .update(
      JSON.stringify([
        snapshot.status,
        snapshot.live_bar.headline_fr,
        snapshot.live_bar.progress_pct,
        quotaPause
          ? `${quotaPause.paused_stage}|${quotaPause.quota_reason}|${quotaPause.resume_at_iso}|${quotaPause.resume_after_s ?? ''}|${quotaPause.quota_wait_attempts}|${quotaPause.completed_tracks_count}|${quotaPause.pending_tracks_count}|${quotaPause.auto_resume_enabled ? 1 : 0}|${quotaPause.paused_at_iso}`
          : '',
        goal_card.title,
        goal_card.subtitle,
        goal_card.is_pending ? 1 : 0,
        agents.map(
          (a) =>
            `${a.id}:${a.status}:${a.mascot_key || ''}:${a.conversation_id || ''}:${a.model || ''}:${a.live_action_fr || ''}:${a.detail_fr || ''}:${a.stalled_count || 0}:${a.recovered_from_stall ? 1 : 0}:${a.recovered_by_integrator ? 1 : 0}:${a.stalled ? 1 : 0}:${a.needs_user ? 1 : 0}:${a.needs_user_reason || ''}`
        ),
        tasks.map((t) => `${t.id}:${t.status}:${t.recovered_by_integrator ? 1 : 0}:${t.mascot_key || ''}`),
        needsUserCount,
        phase_timings.map((p) => `${p.id}:${p.duration_s}:${p.tokens?.fresh ?? ''}`),
        latestVerdicts.map(
          (v) =>
            `${v.judge}:${v.mascot_key || ''}:${v.score}:${v.score_engineering ?? ''}:${v.score_design ?? ''}:${v.score_polish ?? ''}:${v.conversation_id || ''}`
        ),
        livePartialVerdicts.map((v) => `${v.judge}:${v.mascot_key || ''}:${v.score}`),
        experimentLog.length,
        events.length,
        artifacts.map((a) => `${a.id}:${a.filename}:${a.size || 0}:${a.mtime_ms || 0}`),
        abDecision?.winner_label || '',
        latestPreflight ? 1 : 0,
        latestWaveEv?.completed ?? '',
        juryState.current_run_ready ? 1 : 0,
        juryState.completed_rounds,
        juryState.latest_round_score ?? '',
        juryState.judges_done,
        juryState.judges_total,
        currentRunJuryDone ? 1 : 0,
        hideOverviewScore ? 1 : 0,
        previousJuryRunsFingerprint(previousJuryRuns),
        boardPostsFingerprint(board_posts),
        finalRender?.revision || '',
        finalRender?.ready ? 1 : 0,
        juryChatOpen ? 1 : 0,
        juryNotesFingerprint(juryNotes),
        executionMode || '',
      ])
    )
    .digest('hex')
    .slice(0, 20);

  const hasUnmatchedAgents = status === 'running' && rawAgents.some((ag) => !ag.conversation_id);
  const brainDirKey = hasUnmatchedAgents ? statKey(BRAIN_DIR) : '';
  const artifactPaths =
    status === 'running'
      ? artifacts.map((a) => a?.path).filter((p) => typeof p === 'string' && p.length > 0)
      : [];
  const artifactTks = artifactPaths.map((p) => statKey(p));
  let expiresAt = 0;
  if (status === 'running') {
    if (mt > 0) {
      expiresAt = runningAgents.length > 0 ? lastSignMs + RUN_ABANDONED_MS : mt + RUN_IDLE_MS;
    }
    if (hasUnmatchedAgents) {
      const brainRefreshAt = Date.now() + 2000;
      expiresAt = expiresAt ? Math.min(expiresAt, brainRefreshAt) : brainRefreshAt;
    }
  }

  _snapshotCache.set(runId, {
    key: snapKey,
    evStKey,
    parentConvId,
    parentTk,
    dependsOnParentTk: Boolean(!artifactCancelled && !isDone),
    childConvIds,
    childTks,
    hasUnmatchedAgents,
    brainDirKey,
    artifactPaths,
    artifactTks,
    expiresAt,
    snap: snapshot,
  });
  return snapshot;
}

function mergeContinuousAgents(olderSnaps, latestSnap) {
  const latestAgents = (latestSnap.agents || []).map((ag) => ({
    ...ag,
    mascot_key: resolveAgentMascotKey(ag),
    stalled_count: Number(ag.stalled_count || 0),
    recovered_from_stall: Boolean(ag.recovered_from_stall),
    recovered_by_integrator: Boolean(ag.recovered_by_integrator),
    stalled: Boolean(ag.stalled),
    needs_user: Boolean(ag.needs_user),
    needs_user_reason: ag.needs_user ? formatNeedsUserReason(ag.needs_user_reason, 'Needs your input') : '',
    source_run_id: latestSnap.run_id,
    original_agent_id: ag.id,
  }));
  const seenConvIds = new Set(latestAgents.map((a) => a.conversation_id).filter(Boolean));
  const seenIds = new Set(latestAgents.map((a) => a.id));
  const hasLatestStage0 = latestAgents.some((a) => a.id === 'stage_0_core');
  const historical = [];

  for (let i = olderSnaps.length - 1; i >= 0; i--) {
    const oldSnap = olderSnaps[i];
    for (const ag of oldSnap.agents || []) {
      if (!ag || ag.is_planned || ag.status === 'pending') continue;
      if (ag.id === 'live_lead') continue;
      if (ag.id === 'stage_0_core' && hasLatestStage0) continue;
      if (ag.conversation_id && seenConvIds.has(ag.conversation_id)) continue;
      if (ag.conversation_id) seenConvIds.add(ag.conversation_id);

      let histId = seenIds.has(ag.id) ? `hist_${i + 1}_${ag.id}` : ag.id;
      let salt = 1;
      while (seenIds.has(histId)) {
        histId = `hist_${i + 1}_${salt++}_${ag.id}`;
      }
      seenIds.add(histId);

      historical.push({
        ...ag,
        mascot_key: resolveAgentMascotKey(ag),
        id: histId,
        original_agent_id: ag.id,
        source_run_id: oldSnap.run_id,
        is_historical: true,
        raw_stage: ag.raw_stage === 'coordinator' ? 'historical_coordinator' : ag.raw_stage,
        status: ag.status === 'error' ? 'error' : 'done',
        stalled_count: Number(ag.stalled_count || 0),
        recovered_from_stall: Boolean(ag.recovered_from_stall),
        recovered_by_integrator: Boolean(ag.recovered_by_integrator),
        stalled: Boolean(ag.stalled),
        needs_user: false,
        needs_user_reason: '',
      });
    }
  }
  return [...latestAgents, ...historical];
}

function mergeContinuousRounds(rawSnaps) {
  const mergedLog = [];
  let latestVerdicts = [];
  let latestPreflight = null;
  let latestAb = null;

  for (const s of rawSnaps) {
    if (Array.isArray(s.experiment_log) && s.experiment_log.length > 0) {
      let idxInRun = 0;
      for (const r of s.experiment_log) {
        idxInRun += 1;
        mergedLog.push({
          ...r,
          round: mergedLog.length + 1,
          run_round: Number(r.round) || idxInRun,
          source_run_id: s.run_id,
        });
      }
    } else if (Array.isArray(s.verdicts) && s.verdicts.length > 0) {
      const scores = s.verdicts.map((v) => Number(v.score)).filter(Number.isFinite);
      const minSc = scores.length ? Math.min(...scores) : null;
      const avgSc = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null;
      const blockers = s.verdicts.reduce((n, v) => n + (v.blocking_issues?.length || 0), 0);
      mergedLog.push({
        round: mergedLog.length + 1,
        run_round: 1,
        min_score: minSc,
        avg_score: avgSc,
        decision: 'KEEP',
        blocking_issues: blockers,
        ts: s.live_bar?.updated_at || '',
        source_run_id: s.run_id,
      });
    }
    if (Array.isArray(s.verdicts) && s.verdicts.length > 0) latestVerdicts = s.verdicts;
    if (s.preflight) latestPreflight = s.preflight;
    if (s.ab_decision) latestAb = s.ab_decision;
  }

  return { experiment_log: mergedLog, verdicts: latestVerdicts, preflight: latestPreflight, ab_decision: latestAb };
}

function mergeContinuousArtifacts(rawSnaps) {
  const seenPaths = new Set();
  const merged = [];
  for (let i = rawSnaps.length - 1; i >= 0; i--) {
    for (const art of rawSnaps[i].artifacts || []) {
      const key = normalizePathForCompare(art?.path || '');
      if (!key || seenPaths.has(key)) continue;
      seenPaths.add(key);
      merged.push({ ...art, id: `art_${merged.length}` });
    }
  }
  return merged;
}

export function buildContinuousChatSnapshot(rootConvId, preResolvedRuns = null) {
  if (!rootConvId || !isValidConvId(rootConvId)) return null;
  const runs = Array.isArray(preResolvedRuns)
    ? preResolvedRuns
    : findArenaRunsForConversation(rootConvId).runs;
  if (!runs.length) return buildLiveConversationSnapshot(rootConvId);

  const runSortMs = (r) => {
    const fromId = parseRunStartMs(r.run_id);
    if (fromId > 0) return fromId;
    const fromUpd = Date.parse(r.updated_at || '');
    return Number.isFinite(fromUpd) && fromUpd > 0 ? fromUpd : Number(r.mtimeMs || 0);
  };
  const orderedRuns = [...runs].sort((a, b) => {
    const diff = runSortMs(a) - runSortMs(b);
    return diff !== 0 ? diff : String(a.run_id).localeCompare(String(b.run_id));
  });

  const rawSnaps = orderedRuns.map((r) => buildRawRunSnapshot(r.run_id)).filter(Boolean);
  if (!rawSnaps.length) return buildLiveConversationSnapshot(rootConvId);

  const chatTitle = getConversationTitle(rootConvId) || '';
  const cacheSig = `${rawSnaps.map((s) => `${s.run_id}:${s.etag}`).join('|')}|${chatTitle}`;
  const cached = _continuousChatCache.get(rootConvId);
  if (cached && cached.key === cacheSig) {
    return overlayLiveParentChat(cached.snap);
  }

  const runOrderMap = Object.fromEntries(rawSnaps.map((s, idx) => [s.run_id, idx + 1]));
  const latestSnap = rawSnaps[rawSnaps.length - 1];
  const olderSnaps = rawSnaps.slice(0, -1);

  const mergedAgents = mergeContinuousAgents(olderSnaps, latestSnap);
  const { experiment_log, preflight, ab_decision } = mergeContinuousRounds(rawSnaps);
  const rawBoardPosts = [];
  for (const s of rawSnaps) {
    for (const p of s.board_posts || []) {
      rawBoardPosts.push({ ...p, _runScope: s.run_id });
    }
  }
  const mergedBoardPosts = finalizeBoardPosts(rawBoardPosts);
  const mergedArtifacts = mergeContinuousArtifacts(rawSnaps);

  // Only the latest run determines live status and current Jury state (never fall back to olderSnaps).
  // Archive all prior runs with real Jury results newest-first inside `previous_jury_runs`
  // while preserving cumulative rounds in `experiment_log`.
  const nextStatus = latestSnap.status;
  const previousJuryRuns = extractPreviousJuryRuns(rawSnaps, latestSnap.run_id);
  const previousJuryScore =
    previousJuryRuns.length > 0 && previousJuryRuns[0].min_score != null
      ? previousJuryRuns[0].min_score
      : null;

  const latestRunHasVerdicts = Array.isArray(latestSnap.verdicts) && latestSnap.verdicts.length > 0;
  const latestRunHasRounds =
    Array.isArray(latestSnap.experiment_log) && latestSnap.experiment_log.length > 0;
  const latestHasScore =
    latestSnap.best_min_score != null && Number.isFinite(Number(latestSnap.best_min_score));
  const juryPendingNewRun =
    (latestSnap.status === 'running' || latestSnap.status === 'paused_quota') && !latestRunHasVerdicts && !latestRunHasRounds && !latestHasScore;
  const currentRunRounds = juryPendingNewRun
    ? 0
    : latestRunHasRounds
      ? latestSnap.experiment_log.length
      : latestRunHasVerdicts || latestHasScore
        ? 1
        : 0;

  const displayedVerdicts = juryPendingNewRun
    ? []
    : latestRunHasVerdicts
      ? latestSnap.verdicts.map((v) => ({ ...v }))
      : [];
  const displayedPhaseTimings = juryPendingNewRun
    ? []
    : Array.isArray(latestSnap.phase_timings)
      ? latestSnap.phase_timings
      : computePhaseTimings(latestSnap.agents || []);
  const bestMinScore = juryPendingNewRun ? null : latestHasScore ? latestSnap.best_min_score : null;
  const bestAvgScore = juryPendingNewRun
    ? null
    : latestSnap.best_avg_score != null && Number.isFinite(Number(latestSnap.best_avg_score))
      ? latestSnap.best_avg_score
      : null;
  const latestJuryReady = Boolean(latestSnap.jury?.current_run_ready === true);
  const currentRunJuryReady = Boolean(
    !juryPendingNewRun &&
      latestJuryReady &&
      bestMinScore !== null &&
      bestMinScore !== undefined &&
      bestMinScore !== '' &&
      Number.isFinite(Number(bestMinScore))
  );
  const currentRunJuryDone = currentRunJuryReady;
  const hideOverviewScore = !currentRunJuryReady;
  const combinedJury = buildJuryState({
    currentRunReady: currentRunJuryReady,
    completedRounds: juryPendingNewRun
      ? 0
      : Number(latestSnap.jury?.completed_rounds || currentRunRounds || 0),
    latestRoundScore: bestMinScore,
    judgesTotal: Number(latestSnap.jury?.judges_total || 0),
    judgesDone: Number(latestSnap.jury?.judges_done || 0),
  });

  const combinedNeedsUserCount = countNeedsUserAgents(mergedAgents);
  const combinedFinalRender = remapFinalRenderForContinuous(
    latestSnap.final_render || null,
    mergedArtifacts,
    `chat_${rootConvId}`,
    latestSnap.artifacts || []
  );
  const combinedJuryNotes = Array.isArray(latestSnap.jury_notes) ? latestSnap.jury_notes : [];
  const combinedJuryChatOpen = Boolean(
    nextStatus === 'running' &&
      combinedFinalRender?.ready === true &&
      latestSnap.jury_chat_open === true
  );
  const combined = {
    ...latestSnap,
    run_id: `chat_${rootConvId}`,
    parent_conversation_id: rootConvId,
    chat_title: chatTitle || latestSnap.chat_title || null,
    is_continuous_chat: true,
    runs_count: rawSnaps.length,
    latest_run_id: latestSnap.run_id,
    run_order_map: runOrderMap,
    is_solo_turn: false,
    status: nextStatus,
    agents: mergedAgents,
    needs_user_count: combinedNeedsUserCount,
    phase_timings: displayedPhaseTimings,
    board_posts: mergedBoardPosts,
    experiment_log,
    current_run_rounds: currentRunRounds,
    verdicts: displayedVerdicts,
    jury_pending_new_run: juryPendingNewRun,
    jury: combinedJury,
    current_run_jury_done: currentRunJuryDone,
    hide_overview_score: hideOverviewScore,
    previous_jury_score: previousJuryScore,
    previous_jury_runs: previousJuryRuns,
    preflight,
    ab_decision,
    artifacts: mergedArtifacts,
    final_render: combinedFinalRender,
    jury_notes: combinedJuryNotes,
    jury_chat_open: combinedJuryChatOpen,
    best_min_score: bestMinScore,
    best_avg_score: bestAvgScore,
    live_bar: {
      ...latestSnap.live_bar,
      active_agents_count: mergedAgents.filter((a) => a.status === 'running').length,
      total_agents_count: mergedAgents.length,
    },
  };

  combined.etag = createHash('sha256')
    .update(
      JSON.stringify([
        rootConvId,
        rawSnaps.map((s) => `${s.run_id}:${s.etag}`),
        mergedAgents.length,
        combinedNeedsUserCount,
        needsUserFingerprint(mergedAgents),
        experiment_log.length,
        currentRunRounds,
        juryPendingNewRun ? 1 : 0,
        combinedJury.current_run_ready ? 1 : 0,
        combinedJury.completed_rounds,
        combinedJury.latest_round_score ?? '',
        combinedJury.judges_done,
        combinedJury.judges_total,
        currentRunJuryDone ? 1 : 0,
        hideOverviewScore ? 1 : 0,
        previousJuryRunsFingerprint(previousJuryRuns),
        displayedPhaseTimings.map((p) => `${p.id}:${p.duration_s}`),
        boardPostsFingerprint(mergedBoardPosts),
        combinedFinalRender?.revision || '',
        combinedFinalRender?.ready ? 1 : 0,
        combinedJuryChatOpen ? 1 : 0,
        juryNotesFingerprint(combinedJuryNotes),
        chatTitle,
      ])
    )
    .digest('hex')
    .slice(0, 20);

  _continuousChatCache.set(rootConvId, { key: cacheSig, snap: combined });
  return overlayLiveParentChat(combined);
}

export function getRunSnapshot(runId, opts = {}) {
  if (runId === 'demo_live_studio') {
    return buildDemoRunSnapshot(opts.demoStep ?? null);
  }
  if (typeof runId === 'string' && runId.startsWith('live_')) {
    return buildLiveConversationSnapshot(runId.slice(5));
  }
  if (typeof runId === 'string' && runId.startsWith('chat_')) {
    return buildContinuousChatSnapshot(runId.slice(5));
  }
  const raw = buildRawRunSnapshot(runId);
  return raw ? overlayLiveParentChat(raw) : null;
}
export const buildRunSnapshot = getRunSnapshot;

function readLatestUserTurn(parentCid) {
  if (!parentCid || !isValidConvId(parentCid)) return null;
  const trPath = join(BRAIN_DIR, parentCid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!isInsideDir(BRAIN_DIR, trPath)) return null;
  const tk = statKey(trPath);
  if (!tk) return null;
  const hit = _latestUserTurnCache.get(parentCid);
  if (hit && hit.k === tk) return hit.val;

  const parsed = readTranscriptStepsIncremental(trPath, { copySteps: false }).parsedSteps;
  if (!parsed.length) {
    _latestUserTurnCache.set(parentCid, { k: tk, val: null });
    return null;
  }
  let latestUserText = '';
  let latestUserMs = 0;
  let sawUser = false;
  for (const step of parsed) {
    if (!step || step.type !== 'USER_INPUT') continue;
    const ts = step.created_at ? Date.parse(step.created_at) : 0;
    const txt = String(step.content || '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
      .replace(/<\/?USER_REQUEST>/gi, ' ')
      .trim();
    if (!txt) continue;
    const safeTs = Number.isFinite(ts) ? ts : 0;
    if (!sawUser || safeTs >= latestUserMs) {
      sawUser = true;
      latestUserMs = safeTs;
      latestUserText = txt;
    }
  }
  const val = !sawUser || !latestUserText ? null : Object.freeze({ text: latestUserText, tsMs: latestUserMs });
  _latestUserTurnCache.set(parentCid, { k: tk, val });
  return val;
}

function hasNewUserTurnAfter(parentCid, afterMs) {
  const latest = readLatestUserTurn(parentCid);
  if (!latest) return false;
  if (afterMs > 0) return latest.tsMs > afterMs;
  return true;
}

function hasNewArenaLaunchAfter(parentCid, afterMs) {
  const latest = readLatestUserTurn(parentCid);
  if (!latest) return false;
  if (afterMs > 0 && latest.tsMs > 0 && latest.tsMs <= afterMs) return false;
  return /(?:^|\s)\/(?:foxswarm|max-quality-arena)\b/i.test(latest.text);
}

/**
 * Overlay real-time parent conversation activity onto a tournament snapshot.
 * - While a tournament is `running`: checks parent transcript for cancellation signals AND
 *   stacks any mid-turn overlaid USER_INPUT follow-up prompts into `goal_card.queued_requests`
 *   without clearing active tournament agents or steps.
 * - After a tournament finished: wakes Orchestrator, updates Live status + Dynamic Island +
 *   live `update_steps` tasks + stacked `queued_requests` + active sub-agents while preserving Jury & proofs.
 */
function overlayLiveParentChat(baseSnap) {
  if (!baseSnap || baseSnap.is_demo || baseSnap.is_live_chat) return baseSnap;
  const parentCid = baseSnap.parent_conversation_id;
  if (!parentCid || !isValidConvId(parentCid)) return baseSnap;

  if (baseSnap.status === 'running' || baseSnap.status === 'paused_quota') {
    const targetRunId = baseSnap.latest_run_id || baseSnap.run_id;
    const runStartMs =
      (baseSnap.live_bar?.started_at ? Date.parse(baseSnap.live_bar.started_at) : 0) ||
      parseRunStartMs(targetRunId) ||
      0;
    const cancelCheck = detectParentTranscriptCancellation(parentCid, targetRunId, runStartMs);
    if (cancelCheck.cancelled) {
      return applyCancelledStateToSnapshot(baseSnap, cancelCheck.ts);
    }
    const queued = extractParentQueuedFollowUps(parentCid, runStartMs, baseSnap.raw_task || baseSnap.goal_card?.title || '');
    if (queued.length === 0) return baseSnap;
    const nextGoalCard = {
      ...(baseSnap.goal_card || { title: simplifyGoalTitle(baseSnap.raw_task), subtitle: '' }),
      queued_requests: queued,
    };
    const nextEtag = createHash('sha256')
      .update(`${baseSnap.etag || ''}|q:${queued.join('|')}`)
      .digest('hex')
      .slice(0, 20);
    return {
      ...baseSnap,
      goal_card: nextGoalCard,
      etag: nextEtag,
    };
  }

  const parentLive = buildLiveConversationSnapshot(parentCid);
  if (!parentLive) return baseSnap;

  const parentTrPath = join(BRAIN_DIR, parentCid, '.system_generated', 'logs', 'transcript.jsonl');
  const hasParentTranscript = Boolean(isInsideDir(BRAIN_DIR, parentTrPath) && statKey(parentTrPath));
  const baseUpdatedMs = Date.parse(baseSnap.live_bar?.updated_at || '') || 0;
  const parentUpdatedMs = Date.parse(parentLive.live_bar?.updated_at || '') || 0;
  const parentActive = parentLive.status === 'running';
  const parentNeedsUser = Number(parentLive.needs_user_count || 0) > 0;
  const parentHasNewUserTurn =
    hasParentTranscript && baseSnap.status !== 'running' && hasNewUserTurnAfter(parentCid, baseUpdatedMs);
  if (!parentActive && !parentNeedsUser && !parentHasNewUserTurn && (!hasParentTranscript || parentUpdatedMs <= baseUpdatedMs + 2000)) return baseSnap;

  // Treat ANY new user turn or new /foxswarm launch after baseSnap finished as a new request epoch:
  // clear top current-run Jury state, archive baseSnap's judged result into previous_jury_runs,
  // mark superseded baseSnap agents is_historical, and promote any reactivated agent seamlessly back to active.
  const parentStartsNewJuryCycle =
    parentActive && baseSnap.status !== 'running' && hasNewArenaLaunchAfter(parentCid, baseUpdatedMs);
  const isNewRequestEpoch = Boolean(parentHasNewUserTurn || parentStartsNewJuryCycle);

  const baseByConvId = new Map();
  for (const a of baseSnap.agents || []) {
    if (a?.conversation_id && !baseByConvId.has(a.conversation_id)) {
      baseByConvId.set(a.conversation_id, a);
    }
  }

  const parentTurnStartMs = Date.parse(parentLive.live_bar?.started_at || '') || 0;
  const parentLead = (parentLive.agents || []).find((a) => a.id === 'live_lead');
  const newFollowUpSubs = [];
  const historicalFollowUpSubs = [];

  for (const a of parentLive.agents || []) {
    if (!a || a.id === 'live_lead') continue;
    if (a.status === 'running' || a.needs_user === true) {
      newFollowUpSubs.push(a);
      continue;
    }
    const aTs = Math.max(
      Date.parse(a.updated_at || a.started_at || '') || 0,
      Date.parse(a.last_messaged_at || '') || 0
    );
    if (aTs <= baseUpdatedMs) continue;
    const predatesLatestTurn =
      isNewRequestEpoch && parentTurnStartMs > baseUpdatedMs && aTs > 0 && aTs < parentTurnStartMs;
    if (predatesLatestTurn) {
      if (!a.conversation_id || !baseByConvId.has(a.conversation_id)) {
        historicalFollowUpSubs.push(a);
      }
      continue;
    }
    newFollowUpSubs.push(a);
  }

  const promotedConvIds = new Set(newFollowUpSubs.map((a) => a.conversation_id).filter(Boolean));
  const followUpSubIds = new Set(newFollowUpSubs.map((s) => s.id));

  const isSoloDirectTurn = Boolean(parentLead && newFollowUpSubs.length === 0 && isNewRequestEpoch);
  const baseRunId = baseSnap.latest_run_id || baseSnap.run_id || '';
  const leadEpochTag = isSoloDirectTurn
    ? { source_run_id: '__solo_live__', is_solo_turn: true, is_historical: false }
    : newFollowUpSubs.length > 0
      ? { source_run_id: '__live_followup__', is_solo_turn: false, is_historical: false }
      : { source_run_id: baseRunId, is_solo_turn: false, is_historical: false };
  const taggedLead = parentLead
    ? {
        ...parentLead,
        mascot_key: 'directeur',
        ...leadEpochTag,
        needs_user: Boolean(parentLead.needs_user),
        needs_user_reason: parentLead.needs_user
          ? formatNeedsUserReason(parentLead.needs_user_reason, 'Needs your input')
          : '',
      }
    : null;

  const usedPromotedIds = new Set(taggedLead ? [taggedLead.id] : []);
  const promotedByCid = new Map();
  const promotedByOrigId = new Map();
  const promotedByRoleLow = new Map();
  const taggedFollowUpSubs = newFollowUpSubs.map((a) => {
    const baseMatch = a.conversation_id ? baseByConvId.get(a.conversation_id) : null;
    let nextId = baseMatch?.id && !usedPromotedIds.has(baseMatch.id) ? baseMatch.id : a.id;
    if (usedPromotedIds.has(nextId)) nextId = a.id;
    usedPromotedIds.add(nextId);
    const nextRole =
      a.role && a.role !== 'Sub-agent'
        ? a.role
        : baseMatch?.role || a.role || 'Sub-agent';
    const baseRawStage =
      baseMatch?.raw_stage &&
      baseMatch.raw_stage !== 'coordinator' &&
      baseMatch.raw_stage !== 'historical_coordinator'
        ? baseMatch.raw_stage
        : null;
    const nextStageId = baseMatch?.stage_id || a.stage_id || 's2_tournoi';
    const nextRawStage = baseRawStage || a.raw_stage || 'subagent';
    const canonicalMascot = baseMatch
      ? resolveAgentMascotKey(baseMatch)
      : resolveAgentMascotKey({ ...a, id: nextId, role: nextRole, stage_id: nextStageId, raw_stage: nextRawStage });
    const out = {
      ...(baseMatch ? { studio_id: baseMatch.studio_id || '' } : {}),
      ...a,
      id: nextId,
      role: nextRole,
      mascot_key: canonicalMascot,
      stage_id: nextStageId,
      raw_stage: nextRawStage,
      source_run_id: '__live_followup__',
      is_solo_turn: false,
      is_historical: false,
      needs_user: Boolean(a.needs_user),
      needs_user_reason: a.needs_user ? formatNeedsUserReason(a.needs_user_reason, 'Needs your input') : '',
      ...(baseMatch?.original_agent_id ? { original_agent_id: baseMatch.original_agent_id } : {}),
    };
    if (out.conversation_id) promotedByCid.set(out.conversation_id, out);
    if (a.id) promotedByOrigId.set(a.id, out);
    const rKeyA = String(a.role || '').trim().toLowerCase();
    const rKeyNext = String(nextRole || '').trim().toLowerCase();
    const rKeyBase = String(baseMatch?.role || '').trim().toLowerCase();
    if (rKeyA) promotedByRoleLow.set(rKeyA, out);
    if (rKeyNext) promotedByRoleLow.set(rKeyNext, out);
    if (rKeyBase) promotedByRoleLow.set(rKeyBase, out);
    return out;
  });

  const archivedFollowUpSubs = historicalFollowUpSubs.map((a) => ({
    ...a,
    mascot_key: resolveAgentMascotKey(a),
    source_run_id: '__live_followup_prev__',
    is_solo_turn: false,
    is_historical: true,
    status: a.status === 'running' ? 'done' : a.status,
    needs_user: false,
    needs_user_reason: '',
  }));

  const baseAgentsNormalized =
    isNewRequestEpoch || parentLead || promotedConvIds.size > 0
      ? (baseSnap.agents || [])
          .filter((a) => {
            if (!a) return false;
            if (a.conversation_id && promotedConvIds.has(a.conversation_id)) return false;
            return true;
          })
          .map((a) => {
            const runTag = a.source_run_id || baseRunId;
            const canonKey = resolveAgentMascotKey(a);
            if (isNewRequestEpoch) {
              return {
                ...a,
                mascot_key: canonKey,
                ...(runTag ? { source_run_id: runTag } : {}),
                is_historical: true,
                raw_stage: a.raw_stage === 'coordinator' ? 'historical_coordinator' : a.raw_stage,
                status: a.status === 'running' ? 'done' : a.status,
                needs_user: false,
                needs_user_reason: '',
              };
            }
            const demoteCoord = a.raw_stage === 'coordinator' && a.id !== 'live_lead';
            const normNeeds = Boolean(a.needs_user);
            const normReason = normNeeds ? formatNeedsUserReason(a.needs_user_reason, 'Needs your input') : '';
            if (!demoteCoord && a.source_run_id && a.mascot_key === canonKey && a.needs_user === normNeeds && a.needs_user_reason === normReason) {
              return a;
            }
            return {
              ...a,
              mascot_key: canonKey,
              ...(runTag ? { source_run_id: runTag } : {}),
              ...(demoteCoord ? { raw_stage: 'historical_coordinator' } : {}),
              needs_user: normNeeds,
              needs_user_reason: normReason,
            };
          })
      : (baseSnap.agents || []).map((a) => (a && !a.mascot_key ? { ...a, mascot_key: resolveAgentMascotKey(a) } : a));

  const mergedAgents = [
    ...(taggedLead ? [taggedLead] : []),
    ...taggedFollowUpSubs,
    ...archivedFollowUpSubs,
    ...baseAgentsNormalized,
  ];

  const followUpPosts = (parentLive.board_posts || [])
    .filter((p) => {
      const pMs = Date.parse(p.ts || '') || 0;
      if (pMs > 0 && baseUpdatedMs > 0 && pMs <= baseUpdatedMs) return false;
      if (followUpSubIds.has(p.author_id)) return true;
      return pMs > baseUpdatedMs;
    })
    .map((p) => {
      const promoted =
        (p.author_conversation_id && promotedByCid.get(p.author_conversation_id)) ||
        promotedByOrigId.get(p.author_id) ||
        null;
      return promoted ? { ...p, mascot_key: promoted.mascot_key } : p;
    });
  const mergedBoardPosts = finalizeBoardPosts([
    ...(baseSnap.board_posts || []),
    ...followUpPosts,
  ]);

  const nextStatus = parentActive
    ? 'running'
    : parentLive.status === 'cancelled' && parentUpdatedMs > baseUpdatedMs
      ? 'cancelled'
      : isNewRequestEpoch
        ? 'done'
        : baseSnap.status;
  const nextHeadline = parentActive
    ? parentLive.live_bar?.headline_fr || 'Analyzing your follow-up request…'
    : nextStatus === 'cancelled'
      ? 'Run cancelled'
      : isNewRequestEpoch
        ? parentLive.live_bar?.headline_fr || 'Ready · waiting for your next request'
        : baseSnap.live_bar?.headline_fr;

  const existingPrevRuns = Array.isArray(baseSnap.previous_jury_runs) ? baseSnap.previous_jury_runs : [];
  const baseRunOrder =
    (baseSnap.run_order_map && baseRunId && Number(baseSnap.run_order_map[baseRunId])) ||
    Number(baseSnap.runs_count || 1) ||
    1;
  const archivedBaseJury =
    isNewRequestEpoch && !baseSnap.jury_pending_new_run
      ? buildPreviousJuryRunEntry(baseSnap, baseRunOrder)
      : null;
  const nextPreviousJuryRuns = isNewRequestEpoch
    ? prependPreviousJuryRun(existingPrevRuns, archivedBaseJury)
    : existingPrevRuns;

  const prevScoreBeforeFollowup = isNewRequestEpoch
    ? (archivedBaseJury?.min_score ??
        nextPreviousJuryRuns[0]?.min_score ??
        baseSnap.previous_jury_score ??
        null)
    : baseSnap.previous_jury_score ?? null;
  const nextCurrentRunRounds = isNewRequestEpoch
    ? 0
    : typeof baseSnap.current_run_rounds === 'number' && Number.isFinite(baseSnap.current_run_rounds)
      ? Math.max(0, Math.floor(baseSnap.current_run_rounds))
      : Array.isArray(baseSnap.experiment_log)
        ? baseSnap.experiment_log.length
        : 0;

  const nextJuryPendingNewRun = parentStartsNewJuryCycle
    ? true
    : Boolean(baseSnap.jury_pending_new_run);
  const nextBestMinScore = isNewRequestEpoch ? null : baseSnap.best_min_score;
  const nextHasScore =
    nextBestMinScore !== null &&
    nextBestMinScore !== undefined &&
    nextBestMinScore !== '' &&
    Number.isFinite(Number(nextBestMinScore));
  const baseJuryReady = Boolean(
    baseSnap.jury?.current_run_ready === true || baseSnap.current_run_jury_done === true
  );
  const currentRunJuryReady = Boolean(
    !isNewRequestEpoch &&
      !nextJuryPendingNewRun &&
      baseJuryReady &&
      nextHasScore
  );
  const currentRunJuryDone = currentRunJuryReady;
  const hideOverviewScore = !currentRunJuryReady;
  const nextJury =
    isNewRequestEpoch || nextJuryPendingNewRun
      ? buildJuryState({ currentRunReady: false })
      : buildJuryState({
          currentRunReady: currentRunJuryReady,
          completedRounds:
            Number(baseSnap.jury?.completed_rounds || 0) ||
            (currentRunJuryReady ? Math.max(1, nextCurrentRunRounds) : nextCurrentRunRounds),
          latestRoundScore: nextBestMinScore,
          judgesTotal: Number(baseSnap.jury?.judges_total || 0),
          judgesDone: Number(baseSnap.jury?.judges_done || 0),
        });

  const activeFollowUpRoles = new Set(
    taggedFollowUpSubs.map((a) => String(a.role || '').trim().toLowerCase()).filter(Boolean)
  );
  const nextTasks =
    parentActive || isNewRequestEpoch
      ? (parentLive.tasks || []).map((t) => {
          if (!t) return t;
          const rLow = String(t.agent_role || '').trim().toLowerCase();
          const matchedPromoted = promotedByOrigId.get(t.id) || (rLow ? promotedByRoleLow.get(rLow) : null) || null;
          const isOrchOrUnmatched =
            isSoloDirectTurn ||
            !rLow ||
            rLow === 'orchestrator' ||
            rLow === "chef d'orchestre" ||
            (!matchedPromoted && (activeFollowUpRoles.size === 0 ? true : !activeFollowUpRoles.has(rLow)));
          if (isOrchOrUnmatched) {
            return { ...t, agent_role: 'Orchestrator', mascot_key: 'directeur' };
          }
          if (matchedPromoted) {
            return { ...t, agent_role: matchedPromoted.role, mascot_key: matchedPromoted.mascot_key };
          }
          return t;
        })
      : baseSnap.tasks;

  const nextFinalRender = isNewRequestEpoch ? null : (baseSnap.final_render ?? null);
  const nextJuryNotes = isNewRequestEpoch ? [] : (Array.isArray(baseSnap.jury_notes) ? baseSnap.jury_notes : []);
  const nextJuryChatOpen = false;

  const mergedNeedsUserCount = countNeedsUserAgents(mergedAgents);
  const merged = {
    ...baseSnap,
    status: nextStatus,
    best_min_score: nextBestMinScore,
    best_avg_score: isNewRequestEpoch ? null : baseSnap.best_avg_score,
    verdicts: isNewRequestEpoch ? [] : baseSnap.verdicts,
    live_partial_verdicts: isNewRequestEpoch ? [] : baseSnap.live_partial_verdicts || [],
    phase_timings: isNewRequestEpoch
      ? []
      : Array.isArray(baseSnap.phase_timings)
        ? baseSnap.phase_timings
        : [],
    jury_pending_new_run: nextJuryPendingNewRun,
    jury: nextJury,
    current_run_jury_done: currentRunJuryDone,
    hide_overview_score: hideOverviewScore,
    is_solo_turn: isSoloDirectTurn,
    current_run_rounds: nextCurrentRunRounds,
    previous_jury_score:
      prevScoreBeforeFollowup != null && Number.isFinite(Number(prevScoreBeforeFollowup))
        ? Math.round(Number(prevScoreBeforeFollowup))
        : null,
    previous_jury_runs: nextPreviousJuryRuns,
    final_render: nextFinalRender,
    jury_notes: nextJuryNotes,
    jury_chat_open: nextJuryChatOpen,
    goal_card: (parentActive || isNewRequestEpoch) && parentLive.goal_card ? parentLive.goal_card : baseSnap.goal_card,
    tasks: nextTasks,
    board_posts: mergedBoardPosts,
    agents: mergedAgents,
    needs_user_count: mergedNeedsUserCount,
    live_bar: {
      ...baseSnap.live_bar,
      headline_fr: nextHeadline,
      progress_pct:
        parentActive || isNewRequestEpoch
          ? nextTasks.length > 0
            ? Math.round((nextTasks.filter((t) => t?.status === 'done').length / nextTasks.length) * 100)
            : parentActive ? 0 : 100
          : baseSnap.live_bar?.progress_pct,
      active_agents_count: mergedAgents.filter((a) => a.status === 'running').length,
      total_agents_count: mergedAgents.length,
      started_at: parentActive || isNewRequestEpoch ? parentLive.live_bar?.started_at || baseSnap.live_bar?.started_at : baseSnap.live_bar?.started_at,
      elapsed_s: parentActive || isNewRequestEpoch ? Number(parentLive.live_bar?.elapsed_s || 0) : baseSnap.live_bar?.elapsed_s,
      updated_at: parentLive.live_bar?.updated_at || baseSnap.live_bar?.updated_at,
      wave: isNewRequestEpoch ? null : baseSnap.live_bar?.wave,
    },
  };
  const promotedSig = taggedFollowUpSubs
    .map((a) => `${a.id}:${a.status}:${a.is_historical ? 1 : 0}:${a.needs_user ? 1 : 0}`)
    .join(',');
  const nextTasksSig = (nextTasks || []).map((t) => `${t?.title || ''}:${t?.status || ''}:${t?.mascot_key || ''}`).join(',');
  merged.etag = createHash('sha256')
    .update(
      `${baseSnap.etag}|${parentLive.etag}|${nextStatus}|${nextCurrentRunRounds}|${parentHasNewUserTurn ? 1 : 0}|${parentStartsNewJuryCycle ? 1 : 0}|${isNewRequestEpoch ? 1 : 0}|${nextJury.current_run_ready ? 1 : 0}|${nextJury.completed_rounds}|${nextJury.latest_round_score ?? ''}|${currentRunJuryDone ? 1 : 0}|${hideOverviewScore ? 1 : 0}|${isSoloDirectTurn ? 1 : 0}|${previousJuryRunsFingerprint(nextPreviousJuryRuns)}|${promotedConvIds.size}|${promotedSig}|${archivedFollowUpSubs.length}|${mergedNeedsUserCount}|${needsUserFingerprint(mergedAgents)}|${boardPostsFingerprint(mergedBoardPosts)}|${nextTasksSig}|${nextFinalRender?.revision || ''}|${nextJuryChatOpen ? 1 : 0}|${juryNotesFingerprint(nextJuryNotes)}`
    )
    .digest('hex')
    .slice(0, 20);
  return merged;
}

// ---------------------------------------------------------------------------
// UNIFIED CHAT LOADER (REAL transcript.jsonl -> STRUCTURED STATE FALLBACK -> DEMO)
// ---------------------------------------------------------------------------
export function getAgentChat(runId, agentId = '', convId = '') {
  const empty = { exists: false, events: [], finalAnswer: '' };
  if (runId === 'demo_live_studio') {
    return getDemoAgentChat(agentId);
  }
  if (typeof runId !== 'string' || !runId.trim()) {
    return empty;
  }
  const cleanRunId = runId.trim();
  const cleanAgentId = typeof agentId === 'string' ? agentId.trim() : '';
  const cleanConvId = typeof convId === 'string' ? convId.trim() : '';

  const isChatRun = cleanRunId.startsWith('chat_');
  const isLiveRun = cleanRunId.startsWith('live_');
  if (!isChatRun && !isLiveRun && !isValidRunId(cleanRunId)) {
    return empty;
  }

  // Resolve target run snapshot first and strictly allowlist only conversations belonging to this run
  const snap = getRunSnapshot(cleanRunId);
  if (!snap) {
    return empty;
  }
  const allowedConvIds = new Set();
  if (snap.parent_conversation_id && isValidConvId(snap.parent_conversation_id)) {
    allowedConvIds.add(snap.parent_conversation_id);
  }
  for (const ag of snap.agents || []) {
    if (ag?.conversation_id && isValidConvId(ag.conversation_id)) {
      allowedConvIds.add(ag.conversation_id);
    }
  }

  if (cleanConvId) {
    if (!isValidConvId(cleanConvId) || !allowedConvIds.has(cleanConvId)) {
      return empty;
    }
    const tr = readAgentTranscript(cleanConvId, 80);
    if (tr.exists) return tr;
  }

  if (isChatRun) {
    const ag = cleanAgentId ? (snap.agents || []).find((a) => a.id === cleanAgentId) : null;
    if (ag?.conversation_id && isValidConvId(ag.conversation_id)) {
      const tr = readAgentTranscript(ag.conversation_id, 80);
      if (tr.exists) return tr;
    }
    const targetRunId = ag?.source_run_id || snap?.latest_run_id || '';
    const targetAgentId = ag?.original_agent_id || cleanAgentId;
    if (targetRunId && targetRunId !== cleanRunId && !targetRunId.startsWith('__')) {
      return getAgentChat(targetRunId, targetAgentId, '');
    }
    return empty;
  }

  if (isLiveRun) {
    if (cleanAgentId) {
      const ag = (snap.agents || []).find((a) => a.id === cleanAgentId);
      if (ag?.conversation_id && isValidConvId(ag.conversation_id)) {
        const tr = readAgentTranscript(ag.conversation_id, 80);
        if (tr.exists) return tr;
      }
      return empty;
    }
    if (snap.parent_conversation_id && isValidConvId(snap.parent_conversation_id)) {
      const tr = readAgentTranscript(snap.parent_conversation_id, 80);
      if (tr.exists) return tr;
    }
    return empty;
  }

  // Disk run: check matched snapshot agent conversation_id before falling back to arena_state.json
  if (cleanAgentId) {
    const ag = (snap.agents || []).find((a) => a.id === cleanAgentId);
    if (ag?.conversation_id && isValidConvId(ag.conversation_id)) {
      const tr = readAgentTranscript(ag.conversation_id, 80);
      if (tr.exists) return tr;
    }
  }
  const runDir = findRunDir(cleanRunId);
  const state = runDir ? readArenaStateFile(runDir) : null;
  if (!state) {
    return empty;
  }

  const ts = state.updated_at ? String(state.updated_at).slice(11, 19) : '';
  const events = [];
  let finalAnswer = '';

  if (agentId === 'stage_0_core') {
    events.push({
      kind: 'tool',
      ts,
      category: 'audit',
      icon: 'cpu',
      title: 'Instant studio detection, skill filtering, and RAM check (0 tokens)',
      rawTool: 'arena_core.py',
      detail: `Studios: ${(state.active_studios || []).join(', ')}`,
    });
    finalAnswer = 'Stage 0 ran locally in Python with zero AI tokens.';
  } else if (agentId === 'v4_sharpen' && (state.sharpened_pack || state.prompt_pack)) {
    const sh = state.sharpened_pack || state.prompt_pack;
    events.push({
      kind: 'brief',
      ts,
      title: 'Request refined with domain terminology (Reframe + Sharpen)',
      text: stripLongDashes(String(sh.sharpened_task || '')).slice(0, 900),
    });
    for (const term of (sh.expert_terms || []).slice(0, 8)) {
      events.push({
        kind: 'tool',
        ts,
        category: 'skill',
        icon: 'book',
        title: `Domain term selected: ${stripLongDashes(String(term))}`,
        rawTool: 'reframe',
      });
    }
    finalAnswer = stripLongDashes((sh.external_proof_criteria || []).join('\n')).slice(0, 2000);
  } else if (agentId === 'v4_skills' && state.skills_pack) {
    const sp = state.skills_pack;
    for (const sk of (sp.selected_skills || []).slice(0, 12)) {
      events.push({
        kind: 'tool',
        ts,
        category: 'skill',
        icon: 'book',
        title: `Skill enabled: ${stripLongDashes(String(sk))}`,
        rawTool: 'skills_router',
      });
    }
    for (const m of (sp.selected_mcp_servers || []).slice(0, 8)) {
      events.push({
        kind: 'tool',
        ts,
        category: 'docs',
        icon: 'wrench',
        title: `MCP server enabled: ${stripLongDashes(String(m))}`,
        rawTool: 'mcp_router',
      });
    }
    finalAnswer = stripLongDashes((sp.compliance_checks || []).join('\n')).slice(0, 2000);
  } else if (agentId === 'v4_ground' && state.grounding_dossier) {
    const gd = state.grounding_dossier;
    for (const ref of (gd.verified_references || []).slice(0, 10)) {
      events.push({
        kind: 'tool',
        ts,
        category: 'design',
        icon: 'layout',
        title: 'Verified reference collected before implementation',
        rawTool: 'grounding',
        detail: stripLongDashes(String(ref)).slice(0, 260),
      });
    }
    finalAnswer = stripLongDashes((gd.extracted_tokens_and_specs || []).join('\n')).slice(0, 2000);
  } else if (agentId === 'v4_arch' && state.architect_plan) {
    const ap = state.architect_plan;
    events.push({
      kind: 'brief',
      ts,
      title: 'Lead architecture brief approved',
      text: stripLongDashes(String(ap.refined_brief || '')).slice(0, 900),
    });
    for (const chk of (ap.verification_checks || []).slice(0, 8)) {
      events.push({
        kind: 'tool',
        ts,
        category: 'test',
        icon: 'check',
        title: `Required check: ${stripLongDashes(String(chk)).slice(0, 120)}`,
        rawTool: 'rubric',
      });
    }
    finalAnswer = stripLongDashes((ap.must_haves || []).join('\n')).slice(0, 2000);
  } else if (agentId.startsWith('v4_comp_') && state.architect_plan?.angles) {
    const idx = Number(agentId.replace('v4_comp_', ''));
    const ang = state.architect_plan.angles[idx];
    if (ang) {
      events.push({
        kind: 'brief',
        ts,
        title: `Track explored: ${stripLongDashes(ang.name || '')}`,
        text: stripLongDashes(ang.strategy || ''),
      });
      finalAnswer = stripLongDashes(ang.strategy || '');
    }
  } else if (agentId.startsWith('v4_semi_') && Array.isArray(state.semifinalists)) {
    const idx = Number(agentId.replace('v4_semi_', ''));
    const sf = state.semifinalists[idx];
    if (sf) {
      events.push({
        kind: 'message',
        ts,
        title: `Synthesis ${stripLongDashes(sf.wave_name || `Wave ${idx + 1}`)}`,
        text: stripLongDashes(sf.summary || ''),
      });
      for (const b of (sf.key_breakthroughs || []).slice(0, 8)) {
        events.push({
          kind: 'tool',
          ts,
          category: 'done',
          icon: 'sparkles',
          title: `Breakthrough kept: ${stripLongDashes(String(b)).slice(0, 140)}`,
          rawTool: 'semi_final',
        });
      }
      finalAnswer = stripLongDashes(sf.solution || sf.summary || '').slice(0, 2500);
    }
  } else if (agentId === 'v4_finale' && (state.best_champion || state.champion_v1)) {
    const ch = state.best_champion || state.champion_v1;
    events.push({
      kind: 'message',
      ts,
      title: 'Champion synthesis summary',
      text: stripLongDashes(ch.summary || ''),
    });
    for (const chk of (ch.self_checks_run || []).slice(0, 8)) {
      events.push({
        kind: 'tool',
        ts,
        category: 'test',
        icon: 'check',
        title: `Verification run: ${stripLongDashes(String(chk)).slice(0, 150)}`,
        rawTool: 'self_check',
      });
    }
    finalAnswer = stripLongDashes(ch.deliverable || ch.summary || '').slice(0, 3000);
  } else if (agentId.startsWith('v4_judge_') && Array.isArray(state.best_verdicts)) {
    const idx = Number(agentId.replace('v4_judge_', ''));
    const v = state.best_verdicts[idx];
    if (v) {
      events.push({
        kind: 'message',
        ts,
        title: `Verdict: ${v.score}/100`,
        text: stripLongDashes(v.verdict_summary || v.verdict || v.evidence || ''),
      });
      for (const b of (v.blocking_issues || []).slice(0, 10)) {
        events.push({
          kind: 'tool_error',
          ts,
          title: 'Blocking issue raised by judge',
          text: stripLongDashes(String(b)),
        });
      }
      finalAnswer = stripLongDashes(v.evidence || v.verdict_summary || v.verdict || '').slice(0, 2500);
    }
  }

  return {
    exists: events.length > 0,
    source: 'arena_state_fallback',
    convId: agentId,
    stepCount: events.length,
    events,
    finalAnswer,
  };
}

// ---------------------------------------------------------------------------
// REAL-TIME INTERACTIVE DEMO SIMULATOR (PLAYABLE IN UI & PLAYWRIGHT QA)
// ---------------------------------------------------------------------------
export function buildDemoRunSnapshot(stepOverride = null) {
  const parsedStep =
    stepOverride !== null && stepOverride !== undefined && stepOverride !== '' ? Number(stepOverride) : NaN;
  const nowSec = Number.isFinite(parsedStep) ? Math.max(0, Math.floor(parsedStep)) : Math.floor(Date.now() / 1000) % 48;
  const phaseIdx = nowSec < 12 ? 1 : nowSec < 24 ? 2 : nowSec < 36 ? 3 : 4;
  const elapsed = 38 + nowSec * 3;
  const pct = phaseIdx === 1 ? 28 : phaseIdx === 2 ? 56 : phaseIdx === 3 ? 78 : 100;

  const stages = buildStageDefinitions(false);
  const agents = [
    {
      id: 'demo_s0',
      stage_id: 's0_init',
      role: 'Studio & RAM Router',
      model: 'Python (0 tokens)',
      studio_id: 'apps_web_ui',
      status: 'done',
      duration_s: 0.1,
      step_count: 1,
      detail_fr: 'Apps & UI + Code · Free RAM 7.4 GB',
      summary_fr: '44 relevant skills selected (-82% noise) · Git checkpoint ready',
    },
    {
      id: 'demo_dir',
      stage_id: 's1_director',
      role: 'Creative Director (Reframe + Sharpen)',
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: 'done',
      duration_s: 24.3,
      tokens: { fresh: 96000, cached: 540000 },
      step_count: 6,
      detail_fr: 'Sharpens brief and defines 3 competing tracks',
      summary_fr: 'Sharpened brief, 6 objective verification checks, 3 distinct tracks',
    },
    {
      id: 'demo_grd',
      stage_id: 's1_director',
      role: 'Grounding · Mobbin & 60fps',
      model: 'flash',
      studio_id: 'apps_web_ui',
      status: 'done',
      duration_s: 16.8,
      step_count: 5,
      detail_fr: 'Searching real UI references on Mobbin and 60fps spring curves',
      summary_fr: '3 Linear/Apple reference screens from Mobbin + 333 ms 60fps spring',
    },
    {
      id: 'demo_c1',
      stage_id: 's2_tournoi',
      role: 'V1 · Monochrome Linear Architecture',
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: 'done',
      duration_s: 39.2,
      tokens: { fresh: 412000, cached: 3600000 },
      step_count: 9,
      detail_fr: 'High-density 1px hairline grid and tabular numerals',
      summary_fr: 'Responsive 4-column layout + complete WCAG keyboard navigation',
    },
    {
      id: 'demo_c2',
      stage_id: 's2_tournoi',
      role: 'V1 · 60fps Motion & Springs',
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: phaseIdx === 1 ? 'running' : 'done',
      duration_s: phaseIdx === 1 ? null : 42.6,
      step_count: phaseIdx === 1 ? 4 : 8,
      live_action_fr: phaseIdx === 1 ? 'Fetching measured 60fps spring curves' : undefined,
      detail_fr: 'Composite-only W3C linear() spring transitions',
      summary_fr: '60fps sliding tab indicator + prefers-reduced-motion fallback',
    },
    {
      id: 'demo_c3',
      stage_id: 's2_tournoi',
      role: 'V1 · Clarity & Copy Craft',
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: 'done',
      duration_s: 35.1,
      step_count: 7,
      detail_fr: 'Crisp Apple/Swarm copy and contextual tooltips',
      summary_fr: 'Concise native labels and full hover tooltips on truncated items',
    },
    {
      id: 'demo_synth',
      stage_id: 's3_fusion_ab',
      role: 'Lead Synthesizer (Champion v1)',
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: phaseIdx === 1 ? 'pending' : phaseIdx === 2 ? 'running' : 'done',
      duration_s: phaseIdx >= 3 ? 51.4 : null,
      tokens: phaseIdx >= 3 ? { fresh: 268000, cached: 2900000 } : null,
      step_count: phaseIdx >= 3 ? 14 : phaseIdx === 2 ? 7 : 0,
      live_action_fr: phaseIdx === 2 ? 'Capturing silent screenshot for visual QA (420px and 1440px)' : undefined,
      detail_fr: 'Fuses top breakthroughs across tracks and renders A/B variants silently',
      summary_fr: 'Champion v1 assembled cleanly + 2 headless visual A/B captures rendered',
    },
    {
      id: 'demo_ab',
      stage_id: 's3_fusion_ab',
      role: 'Visual A/B Selector (Real Pixels)',
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: phaseIdx <= 2 ? 'pending' : 'done',
      duration_s: phaseIdx >= 3 ? 14.2 : null,
      step_count: phaseIdx >= 3 ? 3 : 0,
      detail_fr: 'Compares 2 rendered PNG visual variants on real pixels',
      summary_fr: 'Variant A (Apple & Swarm clarity) selected for 420px legibility and crisp contrast',
    },
    {
      id: 'demo_j1',
      stage_id: 's4_jury_vision',
      role: 'R2 · Technical & Proof Judge',
      model: 'Gemini 4 Flagship',
      studio_id: 'code_strategy',
      status: phaseIdx < 3 ? 'pending' : phaseIdx === 3 ? 'running' : 'done',
      duration_s: phaseIdx === 4 ? 22.1 : null,
      tokens: phaseIdx === 4 ? { fresh: 141000, cached: 1200000 } : null,
      step_count: phaseIdx === 4 ? 8 : phaseIdx === 3 ? 5 : 0,
      live_action_fr: phaseIdx === 3 ? 'Running automated test suite and verifying zero console errors' : undefined,
      detail_fr: 'Tests exit 0, zero leaked secrets, zero long dashes on disk',
      summary_fr: '96/100: all automated tests passing, 0 console errors, 0 long dashes',
    },
    {
      id: 'demo_j2',
      stage_id: 's4_jury_vision',
      role: "R2 · World Benchmark & Devil's Advocate",
      model: 'Gemini 4 Flagship',
      studio_id: 'apps_web_ui',
      status: phaseIdx < 3 ? 'pending' : phaseIdx === 3 ? 'running' : 'done',
      duration_s: phaseIdx === 4 ? 26.8 : null,
      tokens: phaseIdx === 4 ? { fresh: 156000, cached: 1400000 } : null,
      step_count: phaseIdx === 4 ? 6 : phaseIdx === 3 ? 3 : 0,
      live_action_fr: phaseIdx === 3 ? 'Inspecting 420px and 1440px captures against Apple / Linear bar' : undefined,
      detail_fr: 'Benchmarks against Apple / Linear and hunts down any visual defect',
      summary_fr: '94/100: studio-grade polish confirmed after Round 1 refinements',
    },
  ];

  const demoArtifacts = [];

  const verdictsR1 = [
    {
      judge: 'R1 · Technical & Proof Judge',
      score: 80,
      score_engineering: 90,
      score_design: 82,
      score_polish: 78,
      score_before_cap: 91,
      concrete_proof_verified: true,
      world_benchmark_passed: true,
      caps_applied: ['visual_proof_cap_80'],
      anti_patterns_triggered: [],
      blocking_issues: ['Automatic 80/100 cap applied: narrow 420px capture missing in Round 1.'],
      verdict_summary: 'Automated tests pass, but the 420px side-pane capture must be verified before approval.',
      strengths: ['Full unit test suite passing with exit 0', 'Zero hardcoded paths or long dashes'],
      verdict: 'REVISE: tests pass, provide 420px side-pane capture before approval.',
    },
    {
      judge: "R1 · World Benchmark & Devil's Advocate",
      score: 75,
      score_engineering: 86,
      score_design: 76,
      score_polish: 74,
      score_before_cap: 88,
      concrete_proof_verified: true,
      world_benchmark_passed: false,
      caps_applied: ['benchmark_cap_80', 'anti_pattern_cap_75'],
      anti_patterns_triggered: ['Secondary label contrast slightly below 4.5:1 at 420px.'],
      blocking_issues: ['Raise secondary label contrast to >= 4.5:1 and verify 420px capture.'],
      verdict_summary: '75/100 cap triggered to tighten secondary contrast and narrow-pane clarity.',
      strengths: ['Clean monochrome hierarchy', 'Zero horizontal overflow at 1440px'],
      verdict: 'REVISE: raise secondary contrast at 420px and supply proof capture.',
    },
  ];

  const verdictsR2 = [
    {
      judge: 'R2 · Technical & Proof Judge',
      score: 96,
      score_engineering: 97,
      score_design: 94,
      score_polish: 96,
      concrete_proof_verified: true,
      world_benchmark_passed: true,
      caps_applied: [],
      anti_patterns_triggered: [],
      blocking_issues: [],
      verdict_summary: 'All automated tests pass with zero console errors, zero long dashes, and verified captures at 420px and 1440px.',
      strengths: ['100% test pass with exit 0', 'Zero console or network errors across viewports', 'Portable zero-hardcoded paths verified'],
      verdict: 'APPROVE: all tests passing, 0 console errors, 0 long dashes, 420px and 1440px captures verified.',
    },
    {
      judge: "R2 · World Benchmark & Devil's Advocate",
      score: 94,
      score_engineering: 95,
      score_design: 95,
      score_polish: 93,
      concrete_proof_verified: true,
      world_benchmark_passed: true,
      caps_applied: [],
      anti_patterns_triggered: [],
      blocking_issues: [],
      verdict_summary: 'WCAG AA contrast verified, crisp 60fps spring motion, and native Apple and Swarm polish.',
      strengths: ['Native monochrome hierarchy across 300px, 420px, and 1440px', 'Zero horizontal overflow in light and dark themes', 'Real multi-pillar Jury telemetry'],
      verdict: 'APPROVE: WCAG AA contrast validated, 60fps springs smooth, native Apple / Linear craft.',
    },
  ];

  const headlines = {
    1: 'Parallel tracks: fetching measured 60fps spring curves',
    2: 'Synthesis: capturing silent 420px and 1440px visual A/B proofs',
    3: 'Jury active: running automated tests and inspecting rendered captures',
    4: 'World-class validation reached: 94/100 min (95/100 avg), 0 blockers, champion kept.',
  };

  const demoExpLog =
    phaseIdx === 4
      ? [
          { round: 1, decision: 'KEEP', git_action: 'checkpoint:a91c4e02', min_score: 75, avg_score: 77.5, blocking_issues: 2, visual_artifacts_verified: 1, disk_long_dashes: 0 },
          { round: 2, decision: 'KEEP', git_action: 'checkpoint:f48d2b19', min_score: 94, avg_score: 95.0, blocking_issues: 0, visual_artifacts_verified: 2, disk_long_dashes: 0 },
        ]
      : [
          { round: 1, decision: 'KEEP', git_action: 'checkpoint:a91c4e02', min_score: 75, avg_score: 77.5, blocking_issues: 2, visual_artifacts_verified: 1, disk_long_dashes: 0 },
        ];

  for (const ag of agents) {
    const isJuryOrSynth = ag.stage_id === 's4_jury_vision' || ag.stage_id === 's3_fusion_ab';
    ag.exchange_count = (ag.status === 'done' ? 2 : 1) + (isJuryOrSynth && demoExpLog.length >= 2 ? 1 : 0);
    ag.mascot_key = resolveAgentMascotKey(ag);
    ag.needs_user = false;
    ag.needs_user_reason = '';
  }
  for (const v of verdictsR1) {
    v.mascot_key = resolveJudgeMascotKey(v, agents);
  }
  for (const v of verdictsR2) {
    v.mascot_key = resolveJudgeMascotKey(v, agents);
  }
  const demoRawTask =
    '[LIVE DEMO] FoxSwarm live monitor with real-time progress, visual A/B comparison, and silent QA';
  const { goal_card: demoGoalCard, tasks: demoTasks } = buildTournamentGoalAndTasks(
    demoRawTask,
    agents,
    ['apps_web_ui', 'code_strategy'],
    93,
    demoExpLog
  );

  const demoBaseMs = Date.now() - elapsed * 1000;
  const demoTs = (offsetSec) => new Date(demoBaseMs + offsetSec * 1000).toISOString();
  const demoBoardRaw = [
    {
      ts: demoTs(2),
      author_id: 'demo_s0',
      author_role: 'Studio & RAM Router',
      author_conversation_id: null,
      author_status: 'done',
      kind: 'update',
      mentions: ['@orchestrator'],
      body_fr: 'Detected Apps & UI and Code studios, filtered 44 relevant skills, and prepared Git checkpoint.',
    },
    {
      ts: demoTs(12),
      author_id: 'demo_dir',
      author_role: 'Creative Director (Reframe + Sharpen)',
      author_conversation_id: null,
      author_status: 'done',
      kind: 'brief',
      mentions: ['@grounding', '@tracks'],
      body_fr: 'Sharpened brief: monochrome Apple and Swarm UI, 6 objective checks, and 3 parallel tracks.',
    },
    {
      ts: demoTs(24),
      author_id: 'demo_grd',
      author_role: 'Grounding · Mobbin & 60fps',
      author_conversation_id: null,
      author_status: 'done',
      kind: 'handoff',
      mentions: ['@tracks', '@champion'],
      body_fr: 'Extracted 3 Linear and Apple reference screens on Mobbin with a measured 333 ms 60fps spring.',
    },
    {
      ts: demoTs(36),
      author_id: 'demo_c1',
      author_role: 'V1 · Monochrome Linear Architecture',
      author_conversation_id: null,
      author_status: 'done',
      kind: 'handoff',
      mentions: ['@champion'],
      body_fr: 'Delivered 1px hairline monochrome layout and complete keyboard navigation for synthesis.',
    },
    {
      ts: demoTs(42),
      author_id: 'demo_c3',
      author_role: 'V1 · Clarity & Copy Craft',
      author_conversation_id: null,
      author_status: 'done',
      kind: 'handoff',
      mentions: ['@champion'],
      body_fr: 'Crisp native English copy and hover tooltips ready for integration into Champion.',
    },
    {
      ts: demoTs(48),
      author_id: 'demo_c2',
      author_role: 'V1 · 60fps Motion & Springs',
      author_conversation_id: null,
      author_status: phaseIdx === 1 ? 'running' : 'done',
      kind: phaseIdx === 1 ? 'update' : 'handoff',
      mentions: phaseIdx === 1 ? ['@orchestrator'] : ['@champion'],
      body_fr:
        phaseIdx === 1
          ? 'Tuning 60fps spring curves and verifying prefers-reduced-motion fallback.'
          : '60fps spring transitions finalized and handed off for Champion synthesis.',
    },
  ];
  if (phaseIdx >= 2) {
    demoBoardRaw.push({
      ts: demoTs(64),
      author_id: 'demo_synth',
      author_role: 'Lead Synthesizer (Champion v1)',
      author_conversation_id: null,
      author_status: phaseIdx === 2 ? 'running' : 'done',
      kind: phaseIdx === 2 ? 'update' : 'handoff',
      mentions: phaseIdx === 2 ? ['@orchestrator'] : ['@visual', '@jury'],
      body_fr:
        phaseIdx === 2
          ? 'Assembling Champion v1 and rendering silent 420px and 1440px captures.'
          : 'Champion v1 assembled with 2 visual A/B variants rendered headlessly.',
    });
  }
  if (phaseIdx >= 3) {
    demoBoardRaw.push(
      {
        ts: demoTs(82),
        author_id: 'demo_ab',
        author_role: 'Visual A/B Selector (Real Pixels)',
        author_conversation_id: null,
        author_status: 'done',
        kind: 'handoff',
        mentions: ['@champion', '@jury'],
        body_fr: 'Variant A (Apple & Swarm clarity) selected on real pixels for 420px legibility.',
      },
      {
        ts: demoTs(96),
        author_id: 'demo_j1',
        author_role: 'R1 · Technical & Proof Judge',
        author_conversation_id: null,
        author_status: phaseIdx === 3 ? 'running' : 'done',
        kind: phaseIdx === 3 ? 'update' : 'verdict',
        mentions: ['@champion', '@orchestrator'],
        body_fr:
          phaseIdx === 3
            ? 'Running automated tests and confirming zero console errors across captures.'
            : 'Round 1 · 80/100: tests pass, 420px side-pane capture requested before approval.',
      },
      {
        ts: demoTs(102),
        author_id: 'demo_j2',
        author_role: "R1 · World Benchmark & Devil's Advocate",
        author_conversation_id: null,
        author_status: phaseIdx === 3 ? 'running' : 'done',
        kind: phaseIdx === 3 ? 'update' : 'verdict',
        mentions: ['@champion', '@orchestrator'],
        body_fr:
          phaseIdx === 3
            ? 'Inspecting 420px and 1440px captures against the Apple / Linear standard.'
            : 'Round 1 · 75/100: raise secondary contrast at 420px before final approval.',
      }
    );
  }
  if (phaseIdx === 4) {
    demoBoardRaw.push(
      {
        ts: demoTs(128),
        author_id: 'demo_j1',
        author_role: 'R2 · Technical & Proof Judge',
        author_conversation_id: null,
        author_status: 'done',
        kind: 'verdict',
        mentions: ['@orchestrator'],
        body_fr: 'Round 2 · 96/100: all tests pass, 0 console errors, 0 long dashes, captures verified.',
      },
      {
        ts: demoTs(134),
        author_id: 'demo_j2',
        author_role: "R2 · World Benchmark & Devil's Advocate",
        author_conversation_id: null,
        author_status: 'done',
        kind: 'verdict',
        mentions: ['@all'],
        body_fr: 'Round 2 · 94/100: WCAG AA contrast verified, Apple / Linear polish confirmed, champion kept.',
      }
    );
  }
  const demoAgentById = new Map(agents.map((a) => [a.id, a]));
  const demoBoardPosts = finalizeBoardPosts(
    demoBoardRaw.map((p) => {
      const ag = demoAgentById.get(p.author_id);
      return ag ? { ...p, mascot_key: ag.mascot_key } : p;
    })
  );

  const demoJuryReady = phaseIdx >= 3;
  const demoBestMin = phaseIdx === 4 ? 94 : 75;
  const demoBestAvg = phaseIdx === 4 ? 95.0 : 77.5;
  const demoJury = buildJuryState({
    currentRunReady: demoJuryReady,
    completedRounds: demoJuryReady ? demoExpLog.length : 0,
    latestRoundScore: demoJuryReady ? demoBestMin : null,
    judgesTotal: 2,
    judgesDone: phaseIdx === 4 ? 2 : 0,
  });

  return {
    run_id: 'demo_live_studio',
    is_demo: true,
    is_legacy_v4: false,
    engine_version: '5.8-foxswarm-live',
    status: phaseIdx === 4 ? 'done' : 'running',
    raw_task: demoRawTask,
    goal_card: demoGoalCard,
    tasks: demoTasks,
    board_posts: demoBoardPosts,
    profile: 'studio',
    execution_mode: 'demo',
    active_studios: ['apps_web_ui', 'code_strategy'],
    active_studio_names: ['Apps & Web/Mobile UI', 'Code, Security & Strategy'],
    is_hybrid: true,
    free_ram_gb: 7.42,
    git_enabled: true,
    require_visual_proof: true,
    visual_ab_enabled: true,
    target_score: 93,
    max_rounds: 2,
    live_bar: {
      headline_fr: headlines[phaseIdx],
      progress_pct: pct,
      active_agents_count: agents.filter((a) => a.status === 'running').length,
      total_agents_count: agents.length,
      started_at: new Date(Date.now() - elapsed * 1000).toISOString(),
      elapsed_s: elapsed,
      wave: { wave_idx: 1, total_waves: 1, completed: phaseIdx === 1 ? 2 : 3, total: 3, succeeded: phaseIdx === 1 ? 2 : 3, failed: 0 },
    },
    stages,
    agents,
    needs_user_count: 0,
    phase_timings: computePhaseTimings(agents),
    verdicts: phaseIdx === 4 ? verdictsR2 : verdictsR1,
    experiment_log: demoExpLog,
    current_run_rounds: demoExpLog.length,
    preflight: {
      files_checked_count: 6,
      disk_long_dashes: { found: false, total_count: 0, files: [] },
      visual_artifacts: { required: true, verified: demoArtifacts.map((a) => a.path), missing: [] },
      static_checks: { json_errors: [], py_syntax_errors: [], ruff_issues: [], secret_hits: [] },
      git_diff_stat: ' 4 files changed, 184 insertions(+), 22 deletions(-)',
    },
    ab_decision:
      phaseIdx >= 3
        ? {
            winner_label: 'A (Apple & Swarm Clarity)',
            visual_rationale_fr: 'Crisp contrast and immediate legibility at both 420px side-pane and 1440px full-screen widths.',
            borrow_from_other_variant: ['Right-aligned pillar bars in the Jury quality card', 'Subtle live indicator transition on the status pill'],
          }
        : null,
    artifacts: demoArtifacts,
    final_render: null,
    jury_notes: [],
    jury_chat_open: false,
    skills_used: ['apple-design', 'better-ui', 'better-accessibility', 'hallmark', 'verification-before-completion'],
    mcp_servers_used: ['mobbin', 'library', 'playwright', 'context7'],
    best_min_score: demoBestMin,
    best_avg_score: demoBestAvg,
    jury: demoJury,
    current_run_jury_done: demoJury.current_run_ready,
    hide_overview_score: !demoJury.current_run_ready,
    previous_jury_runs: [],
    live_events_tail: [],
    etag: `demo_${phaseIdx}_${Math.floor(nowSec / 3)}_${demoBoardPosts.length}_${demoJury.current_run_ready ? 1 : 0}_0`,
  };
}

export function getDemoAgentChat(agentId) {
  const chats = {
    demo_dir: [
      { kind: 'thinking', ts: '16:28:01', title: 'Internal reasoning', text: 'Analyzing the raw brief, applying Sharpen questions, and defining 3 complementary tracks without scope bloat.' },
      { kind: 'tool', ts: '16:28:04', category: 'skill', icon: 'book', title: 'Reading apple-design skill playbook', rawTool: 'read_file', detail: 'skills/apple-design/SKILL.md' },
      { kind: 'tool', ts: '16:28:09', category: 'skill', icon: 'book', title: 'Reading better-ui skill playbook', rawTool: 'read_file', detail: 'skills/better-ui/SKILL.md' },
      { kind: 'tool', ts: '16:28:18', category: 'done', icon: 'check-circle', title: 'Submitting final structured deliverable', rawTool: 'finish', detail: '3 tracks + 6 objective verification checks' },
    ],
    demo_grd: [
      { kind: 'tool', ts: '16:28:02', category: 'design', icon: 'layout', title: 'Searching real UI references on Mobbin', rawTool: 'search_screens', detail: 'Linear, Raycast, Apple dark dashboards' },
      { kind: 'tool', ts: '16:28:08', category: 'motion', icon: 'activity', title: 'Fetching measured 60fps spring curves', rawTool: '60fps_get_motion_code', detail: 'dropset-subscription-tabs (333 ms linear() spring)' },
      { kind: 'tool', ts: '16:28:15', category: 'done', icon: 'check-circle', title: 'Submitting final structured deliverable', rawTool: 'finish', detail: '3 reference screens + spring tokens' },
    ],
    demo_synth: [
      { kind: 'tool', ts: '16:29:10', category: 'code', icon: 'edit', title: 'Updating foxswarm.html', rawTool: 'write_file', detail: 'Monochrome shell + 4 tabs' },
      { kind: 'tool', ts: '16:29:28', category: 'visual', icon: 'globe', title: 'Opening page in headless browser', rawTool: 'browser_navigate', detail: 'Playwright --headless --isolated' },
      { kind: 'tool', ts: '16:29:35', category: 'visual', icon: 'camera', title: 'Capturing silent screenshot for visual QA', rawTool: 'browser_take_screenshot', detail: '420x900 and 1440x900' },
      { kind: 'tool', ts: '16:29:40', category: 'visual', icon: 'eye', title: 'Inspecting screenshot (420px and 1440px)', rawTool: 'read_file', detail: 'Checking alignment and contrast' },
    ],
    demo_j1: [
      { kind: 'tool', ts: '16:30:02', category: 'test', icon: 'check', title: 'Running automated test suite', rawTool: 'run_command', detail: 'All tests passed (exit 0)' },
      { kind: 'tool', ts: '16:30:10', category: 'audit', icon: 'shield', title: 'Checking console and network logs for errors', rawTool: 'browser_console_messages', detail: '0 errors, 0 warnings' },
      { kind: 'message', ts: '16:30:18', title: 'Technical & Proof Judge Verdict', text: 'Score 96/100: all automated proofs verified with exit 0, 0 long dashes, and 0 secret leaks.' },
    ],
    demo_j2: [
      { kind: 'tool', ts: '16:30:04', category: 'visual', icon: 'eye', title: 'Inspecting screenshot (1440px)', rawTool: 'read_file', detail: 'overview_1440_dark.png' },
      { kind: 'tool', ts: '16:30:11', category: 'visual', icon: 'eye', title: 'Inspecting screenshot (420px)', rawTool: 'read_file', detail: 'overview_420_dark.png' },
      { kind: 'message', ts: '16:30:22', title: "World Benchmark & Devil's Advocate Verdict", text: 'Score 94/100: clean typography, native Apple / Linear craft, WCAG AA contrast verified in Round 2.' },
    ],
  };
  return {
    exists: true,
    source: 'demo_simulator',
    convId: agentId,
    stepCount: (chats[agentId] || chats.demo_synth).length,
    events: chats[agentId] || chats.demo_synth,
    finalAnswer: 'Sample agent log translated cleanly from transcript.jsonl.',
  };
}

function resolveAllowedArtifactDirsForSnapshot(runId, snap) {
  const dirs = [];
  const seen = new Set();
  const addDirsForRun = (rid) => {
    for (const d of resolveRunArtifactAllowedDirs(rid)) {
      const k = normalizePathForCompare(d);
      if (!seen.has(k)) {
        seen.add(k);
        dirs.push(d);
      }
    }
  };

  if (isValidRunId(runId) && findRunDir(runId)) {
    addDirsForRun(runId);
    return dirs;
  }

  if (typeof runId === 'string' && runId.startsWith('chat_')) {
    const orderKeys = snap?.run_order_map && typeof snap.run_order_map === 'object'
      ? Object.keys(snap.run_order_map)
      : [];
    for (const rid of orderKeys) {
      if (isValidRunId(rid)) addDirsForRun(rid);
    }
    if (snap?.latest_run_id && isValidRunId(snap.latest_run_id)) {
      addDirsForRun(snap.latest_run_id);
    }
  }

  return dirs;
}

export function resolveSafeArtifactFile(runId, artifactId) {
  if (!artifactId || typeof artifactId !== 'string') return null;
  const cleanArtId = artifactId.trim();
  if (!cleanArtId || cleanArtId.includes('\0')) return null;

  // Path A: Jury note visual attachment preview (`jatt_<att_id>`) strictly contained in <run_dir>/jury_attachments/
  if (cleanArtId.startsWith('jatt_')) {
    const resolvedRun = resolveWritableRunDir(runId);
    if (!resolvedRun) return null;
    const attDir = join(resolvedRun.runDir, 'jury_attachments');
    if (!existsSync(attDir) || !isInsideDir(resolvedRun.runDir, attDir)) return null;
    const rawNotes = readJuryNotesRaw(resolvedRun.runDir);
    let matchedAtt = null;
    for (const note of rawNotes) {
      for (const att of note.attachments || []) {
        const aid = typeof att?.artifact_id === 'string' && att.artifact_id.trim()
          ? att.artifact_id.trim()
          : att?.id
            ? `jatt_${att.id}`
            : '';
        if (aid === cleanArtId) {
          matchedAtt = att;
          break;
        }
      }
      if (matchedAtt) break;
    }
    if (!matchedAtt) return null;
    const diskFname = typeof matchedAtt.filename === 'string' ? basename(matchedAtt.filename) : '';
    if (!diskFname || diskFname.includes('\0') || hasWindowsAdsColon(diskFname)) return null;
    const candPath = join(attDir, diskFname);
    if (!existsSync(candPath) || !isInsideDir(attDir, candPath)) return null;
    try {
      const realTarget = realpathSync(candPath);
      if (hasWindowsAdsColon(realTarget) || !isInsideDir(attDir, realTarget)) return null;
      const realExt = extname(realTarget).toLowerCase();
      if (!SAFE_ARTIFACT_EXTS.has(realExt)) return null;
      const mime = MIME_BY_EXT[realExt];
      if (!mime) return null;
      const st = statSync(realTarget);
      if (!st.isFile()) return null;
      const isVideo = SAFE_VIDEO_EXTS.has(realExt);
      const sizeCap = isVideo ? MAX_SAFE_VIDEO_BYTES : MAX_SAFE_ARTIFACT_BYTES;
      if (st.size > sizeCap) return null;
      return {
        id: cleanArtId,
        label: stripLongDashes(matchedAtt.name || diskFname),
        filename: stripLongDashes(matchedAtt.name || diskFname),
        ext: realExt,
        kind: isVideo ? 'video' : 'image',
        isVideo,
        mime,
        size: st.size,
        mtimeMs: st.mtimeMs,
        realPath: realTarget,
      };
    } catch {
      return null;
    }
  }

  // Path B: Run deliverable visual artifacts (images & .mp4/.webm videos, zero SVG execution)
  const snap = getRunSnapshot(runId);
  if (!snap) return null;
  const art = (snap.artifacts || []).find((a) => a.id === cleanArtId);
  if (
    !art ||
    !art.path ||
    typeof art.path !== 'string' ||
    art.path.includes('\0') ||
    isWindowsUncPath(art.path) ||
    hasWindowsAdsColon(art.path)
  ) {
    return null;
  }
  if (!existsSync(art.path)) return null;

  const ext = extname(art.path).toLowerCase();
  if (!SAFE_ARTIFACT_EXTS.has(ext)) return null;

  const allowedDirs = resolveAllowedArtifactDirsForSnapshot(runId, snap);
  if (allowedDirs.length === 0) return null;

  try {
    const realTarget = realpathSync(art.path);
    if (hasWindowsAdsColon(realTarget) || !allowedDirs.some((baseDir) => isInsideDir(baseDir, realTarget))) {
      return null;
    }
    const realExt = extname(realTarget).toLowerCase();
    if (!SAFE_ARTIFACT_EXTS.has(realExt)) return null;
    const mime = MIME_BY_EXT[realExt];
    if (!mime) return null;
    const st = statSync(realTarget);
    if (!st.isFile()) return null;
    const isVideo = SAFE_VIDEO_EXTS.has(realExt);
    const sizeCap = isVideo ? MAX_SAFE_VIDEO_BYTES : MAX_SAFE_ARTIFACT_BYTES;
    if (st.size > sizeCap) return null;
    return {
      id: art.id,
      label: art.label || basename(realTarget),
      filename: art.filename || basename(realTarget),
      ext: realExt,
      kind: isVideo ? 'video' : 'image',
      isVideo,
      mime,
      size: st.size,
      mtimeMs: st.mtimeMs,
      realPath: realTarget,
    };
  } catch {
    return null;
  }
}

export function readArtifactByteRange(realPath, start, end) {
  if (!realPath || typeof realPath !== 'string') return null;
  const safeStart = Math.max(0, Math.floor(Number(start) || 0));
  const safeEnd = Math.floor(Number(end));
  if (!Number.isFinite(safeEnd) || safeEnd < safeStart) return null;
  const length = safeEnd - safeStart + 1;
  if (length <= 0 || length > MAX_SAFE_ARTIFACT_BYTES) return null;
  let fd = -1;
  try {
    fd = openSync(realPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || safeStart >= st.size) return null;
    const actualLen = Math.min(length, st.size - safeStart);
    const buf = Buffer.allocUnsafe(actualLen);
    let offset = 0;
    while (offset < actualLen) {
      const n = readSync(fd, buf, offset, actualLen - offset, safeStart + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === buf.length ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function readSafeArtifact(runId, artifactId, opts = {}) {
  const meta = opts?.resolvedMeta || resolveSafeArtifactFile(runId, artifactId);
  if (!meta) return null;

  const rawCap = Number(opts?.maxBytes);
  const maxBytes =
    Number.isFinite(rawCap) && rawCap > 0
      ? Math.min(Math.floor(rawCap), MAX_SAFE_ARTIFACT_BYTES)
      : MAX_SAFE_ARTIFACT_BYTES;
  const includeDataUri = opts?.includeDataUri !== false;
  const returnTooLarge = opts?.returnTooLarge === true;

  let fd = -1;
  try {
    fd = openSync(meta.realPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) {
      if (!returnTooLarge) return null;
      if (meta.isVideo) {
        return {
          stream_only: true,
          id: meta.id,
          name: meta.filename,
          filename: meta.filename,
          mime: meta.mime,
          size: st.size,
          maxBytes,
        };
      }
      return {
        error: 'artifact_too_large',
        id: meta.id,
        name: meta.filename,
        filename: meta.filename,
        mime: meta.mime,
        size: st.size,
        maxBytes,
      };
    }

    const readCap = Math.min(st.size + 1, maxBytes + 1);
    const chunkBuf = Buffer.allocUnsafe(Math.max(1, readCap));
    let totalRead = 0;
    while (totalRead < readCap) {
      const n = readSync(fd, chunkBuf, totalRead, readCap - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > maxBytes) {
      if (!returnTooLarge) return null;
      if (meta.isVideo) {
        return {
          stream_only: true,
          id: meta.id,
          name: meta.filename,
          filename: meta.filename,
          mime: meta.mime,
          size: totalRead,
          maxBytes,
        };
      }
      return {
        error: 'artifact_too_large',
        id: meta.id,
        name: meta.filename,
        filename: meta.filename,
        mime: meta.mime,
        size: totalRead,
        maxBytes,
      };
    }
    const buf = totalRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, totalRead);
    const result = {
      id: meta.id,
      label: meta.label,
      name: meta.filename,
      filename: meta.filename,
      mime: meta.mime,
      kind: meta.kind,
      buffer: buf,
    };
    if (includeDataUri) {
      result.dataUri = `data:${meta.mime};base64,${buf.toString('base64')}`;
    }
    return result;
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// LOSSLESS INCREMENTAL SNAPSHOT DELTA SYNC
// ---------------------------------------------------------------------------
const SNAPSHOT_DELTA_MAJOR_KEYS = Object.freeze([
  'run_id',
  'is_demo',
  'is_legacy_v4',
  'is_live_chat',
  'is_continuous_chat',
  'engine_version',
  'latest_run_id',
  'parent_conversation_id',
]);
const UNSAFE_PATCH_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function cloneJsonValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => (item === undefined ? null : cloneJsonValue(item)));
  }
  const out = {};
  for (const k of Object.keys(val)) {
    if (UNSAFE_PATCH_KEYS.has(k)) continue;
    const v = val[k];
    if (v !== undefined) out[k] = cloneJsonValue(v);
  }
  return out;
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i] === undefined ? null : a[i], b[i] === undefined ? null : b[i])) {
        return false;
      }
    }
    return true;
  }
  const aKeys = Object.keys(a).filter((k) => a[k] !== undefined);
  const bKeys = Object.keys(b).filter((k) => b[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || b[k] === undefined) return false;
    if (!deepEqualJson(a[k], b[k])) return false;
  }
  return true;
}

function hasUniqueAgentIds(list) {
  if (!Array.isArray(list)) return false;
  const seen = new Set();
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id || seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
  }
  return true;
}

export function computeSnapshotDelta(prevSnap, nextSnap) {
  if (!isPlainObject(prevSnap) || !isPlainObject(nextSnap)) return null;
  const baseEtag = typeof prevSnap.etag === 'string' && prevSnap.etag ? prevSnap.etag : '';
  const nextEtag = typeof nextSnap.etag === 'string' && nextSnap.etag ? nextSnap.etag : '';
  if (!baseEtag || !nextEtag) return null;

  for (const majorKey of SNAPSHOT_DELTA_MAJOR_KEYS) {
    if (!deepEqualJson(prevSnap[majorKey], nextSnap[majorKey])) return null;
  }

  const prevKeys = new Set(Object.keys(prevSnap).filter((k) => prevSnap[k] !== undefined));
  const nextKeys = new Set(Object.keys(nextSnap).filter((k) => nextSnap[k] !== undefined));
  const canDiffAgents = hasUniqueAgentIds(prevSnap.agents) && hasUniqueAgentIds(nextSnap.agents);

  const setMap = {};
  const unsetKeys = [];
  let agentsPatch = null;

  if (canDiffAgents) {
    const prevById = new Map();
    const prevOrder = [];
    for (const ag of prevSnap.agents) {
      prevById.set(ag.id, ag);
      prevOrder.push(ag.id);
    }
    const nextIds = new Set();
    const nextOrder = [];
    const upsert = [];
    for (const ag of nextSnap.agents) {
      nextIds.add(ag.id);
      nextOrder.push(ag.id);
      const oldAg = prevById.get(ag.id);
      if (!oldAg || !deepEqualJson(oldAg, ag)) upsert.push(cloneJsonValue(ag));
    }
    const remove = prevOrder.filter((id) => !nextIds.has(id));
    const orderChanged =
      prevOrder.length !== nextOrder.length || prevOrder.some((id, i) => id !== nextOrder[i]);
    if (upsert.length > 0 || remove.length > 0 || orderChanged) {
      agentsPatch = {};
      if (upsert.length > 0) agentsPatch.upsert = upsert;
      if (remove.length > 0) agentsPatch.remove = remove;
      if (orderChanged) agentsPatch.order = nextOrder;
    }
  }

  for (const k of nextKeys) {
    if (k === 'etag' || (k === 'agents' && canDiffAgents)) continue;
    if (UNSAFE_PATCH_KEYS.has(k)) return null;
    if (!prevKeys.has(k) || !deepEqualJson(prevSnap[k], nextSnap[k])) {
      setMap[k] = cloneJsonValue(nextSnap[k]);
    }
  }
  for (const k of prevKeys) {
    if (k === 'etag' || (k === 'agents' && canDiffAgents)) continue;
    if (UNSAFE_PATCH_KEYS.has(k)) return null;
    if (!nextKeys.has(k)) unsetKeys.push(k);
  }

  const patch = {};
  if (Object.keys(setMap).length > 0) patch.set = setMap;
  if (unsetKeys.length > 0) patch.unset = unsetKeys;
  if (agentsPatch) patch.agents = agentsPatch;

  const deltaPayload = { delta: true, base_etag: baseEtag, etag: nextEtag, patch };
  const deltaBytes = Buffer.byteLength(JSON.stringify(deltaPayload), 'utf8');
  const fullBytes = Buffer.byteLength(JSON.stringify(nextSnap), 'utf8');
  return deltaBytes < fullBytes ? deltaPayload : null;
}

export function applySnapshotDelta(baseSnap, deltaPayload) {
  if (!isPlainObject(baseSnap) || !isPlainObject(deltaPayload)) return null;
  if (deltaPayload.delta !== true) return null;
  if (typeof deltaPayload.base_etag !== 'string' || !deltaPayload.base_etag) return null;
  if (typeof deltaPayload.etag !== 'string' || !deltaPayload.etag) return null;
  if (typeof baseSnap.etag !== 'string' || baseSnap.etag !== deltaPayload.base_etag) return null;
  const patch = deltaPayload.patch;
  if (!isPlainObject(patch)) return null;

  const out = cloneJsonValue(baseSnap);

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
      else out[k] = cloneJsonValue(v);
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
        byId.set(row.id, cloneJsonValue(row));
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
