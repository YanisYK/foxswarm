/**
 * FoxSwarm - Native Antigravity MCP App Server.
 *
 * Provides:
 * - Full-screen left sidebar global entrypoint (`com.google.antigravity/ui` -> `global`)
 * - Self-contained offline HTML resource `ui://foxswarm/app.html` (`text/html;profile=mcp-app`)
 * - App-only tools (`foxswarm_list_runs`, `foxswarm_get_run`, `foxswarm_get_chat`, `foxswarm_get_artifact`, `foxswarm_prefs`, `foxswarm_send_jury_note`, `foxswarm_delete_jury_note`)
 *
 * NOTE: Does NOT declare an `aux_pane` entrypoint here so it never duplicates
 * the Sidecar's `+` Right Side Pane entry (`sidecars/foxswarm/sidecar.json`).
 */

import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  addJuryNote,
  closeSummariesDb,
  computeSnapshotDelta,
  deleteJuryNote,
  ensureSqliteReady,
  getAgentChat,
  getConversationTitle,
  getRunSnapshot,
  getUiPrefs,
  isValidConvId,
  isValidRunId,
  listRuns,
  LruCache,
  readSafeArtifact,
  resolveRootConversationId,
  resolveRunsForConversation,
  setUiPrefs,
} from '../shared/backend_core.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(__dirname, '..');
const uiHtmlPath = join(pluginRoot, 'ui', 'foxswarm.html');

const APP_URI = 'ui://foxswarm/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const RESOURCE_NOT_FOUND_CODE = -32002;
const MAX_MCP_ARTIFACT_BYTES = 600 * 1024; // 600 KiB raw -> <= 800 KiB base64 (< 1 MiB MCP CallToolResult cap)
const MCP_RUN_DELTA_MAX_RUNS = 16;
const MCP_RUN_DELTA_HISTORY_PER_RUN = 4;
const _mcpRunSnapshotHistory = new LruCache(MCP_RUN_DELTA_MAX_RUNS);

function normalizeMcpEtag(raw) {
  return String(raw || '').trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

function sanitizeOneLineLabel(raw, fallback = '(empty)', maxLen = 80) {
  const clean = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return fallback;
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}...` : clean;
}

function getCachedMcpSnapshot(runKey, etag) {
  if (!runKey || !etag) return null;
  const perRun = _mcpRunSnapshotHistory.get(runKey);
  return perRun ? perRun.get(etag) || null : null;
}

function recordMcpSnapshotHistory(runKey, etag, fullSnap) {
  if (!runKey || !etag || !fullSnap) return;
  let perRun = _mcpRunSnapshotHistory.get(runKey);
  if (!perRun) {
    perRun = new LruCache(MCP_RUN_DELTA_HISTORY_PER_RUN);
    _mcpRunSnapshotHistory.set(runKey, perRun);
  }
  perRun.set(etag, fullSnap);
}

function isSafeRequestedRunId(rawId) {
  if (typeof rawId !== 'string') return false;
  const id = rawId.trim();
  if (!id) return false;
  if (id === 'demo_live_studio') return true;
  if (id.startsWith('live_')) return isValidConvId(id.slice(5));
  if (id.startsWith('chat_')) return isValidConvId(id.slice(5));
  return isValidRunId(id);
}
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const MUTABLE_PREFS_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const MUTABLE_NOTE_CREATE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const MUTABLE_NOTE_DELETE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const server = new Server(
  { name: 'foxswarm', version: '1.3.0' },
  { capabilities: { tools: {}, resources: {} } }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'FoxSwarm',
      description: 'Live multi-agent visual monitor for FoxSwarm runs with direct chat links, graph topology, and Jury verdicts.',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
          csp: {},
        },
      },
    },
  ],
}));

let _cachedHtml = { key: '', text: '' };
function readUiHtmlCached() {
  try {
    const st = statSync(uiHtmlPath);
    const key = `${st.mtimeMs}:${st.size}`;
    if (_cachedHtml.key !== key || !_cachedHtml.text) {
      const text = readFileSync(uiHtmlPath, 'utf8');
      if (!text) {
        throw new Error('empty_bundle');
      }
      _cachedHtml = { key, text };
    }
    return _cachedHtml.text;
  } catch (err) {
    if (_cachedHtml.text) {
      return _cachedHtml.text;
    }
    const code = err?.code || 'ERR_UI_BUNDLE';
    throw new Error(`FoxSwarm UI bundle unavailable (${code}). Rebuild ui/foxswarm.html via node ui/build_ui.mjs.`);
  }
}

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params?.uri !== APP_URI) {
    throw new McpError(
      RESOURCE_NOT_FOUND_CODE,
      `Resource not found: ${sanitizeOneLineLabel(req.params?.uri, '(empty)', 120)}`
    );
  }
  const html = readUiHtmlCached();
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
            csp: {},
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_foxswarm',
      title: 'FoxSwarm',
      description:
        'Opens the live FoxSwarm dashboard to monitor active runs (agent roster, direct chat links, interactive graph, and Jury sub-scores).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: {
            type: 'string',
            description: 'Optional run identifier to open (defaults to the latest active run).',
          },
        },
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'global',
              title: 'FoxSwarm',
            },
          ],
        },
      },
    },
    {
      name: 'foxswarm_list_runs',
      description: 'Lists local FoxSwarm runs (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          convId: { type: 'string' },
          strict: { type: 'boolean' },
        },
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'foxswarm_get_run',
      description: 'Returns the full live snapshot for a FoxSwarm run (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          etag: { type: 'string' },
          sinceEtag: { type: 'string' },
          demoStep: { type: 'number' },
        },
        required: ['runId'],
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'foxswarm_get_chat',
      description: 'Reads and translates an agent transcript.jsonl log into plain English (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          agentId: { type: 'string' },
          convId: { type: 'string' },
        },
        required: ['runId'],
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'foxswarm_get_artifact',
      description: 'Returns a verified visual proof artifact as a safe data URI (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          artifactId: { type: 'string' },
        },
        required: ['runId', 'artifactId'],
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'foxswarm_prefs',
      description: 'Reads or updates synced FoxSwarm UI preferences across conversations (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          showSubagents: { type: 'boolean' },
          focusMode: { type: 'boolean' },
          hideInactive: { type: 'boolean' },
          graphView: { type: 'string', enum: ['steps', 'network'] },
        },
      },
      annotations: MUTABLE_PREFS_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'foxswarm_send_jury_note',
      description: 'Appends a queued Jury review note with optional timecode and attachments for an active run (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          text: { type: 'string' },
          timecode: { type: ['string', 'null'] },
          attachments: {
            type: 'array',
            maxItems: 5,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                mime: { type: 'string' },
                dataBase64: { type: 'string' },
              },
              required: ['name', 'dataBase64'],
            },
          },
        },
        required: ['runId'],
      },
      annotations: MUTABLE_NOTE_CREATE_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'foxswarm_delete_jury_note',
      description: 'Deletes a queued Jury review note by ID if not yet picked up by the Jury (app-only).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          noteId: { type: 'string' },
        },
        required: ['runId', 'noteId'],
      },
      annotations: MUTABLE_NOTE_DELETE_ANNOTATIONS,
      _meta: { ui: { visibility: ['app'] } },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params?.name;
  const args =
    req.params?.arguments && typeof req.params.arguments === 'object' && !Array.isArray(req.params.arguments)
      ? req.params.arguments
      : {};

  try {
    if (name === 'open_foxswarm') {
      const runs = listRuns();
      const rawRunId = typeof args.runId === 'string' ? args.runId.trim() : '';
      const explicitRunId = rawRunId && isSafeRequestedRunId(rawRunId) ? rawRunId : null;
      const targetId = explicitRunId || runs[0]?.run_id || null;
      const summary = {
        run_id: targetId,
        explicit: Boolean(explicitRunId),
        runs_count: runs.length,
        latest_status: runs[0]?.status || 'idle',
      };
      return {
        content: [
          {
            type: 'text',
            text: `FoxSwarm ready (${runs.length} run${runs.length === 1 ? '' : 's'} detected).`,
          },
        ],
        structuredContent: summary,
      };
    }

    if (name === 'foxswarm_list_runs') {
      const hasExplicitConv =
        Object.prototype.hasOwnProperty.call(args, 'convId') ||
        Object.prototype.hasOwnProperty.call(args, 'conversationId');
      const rawConvId = String(args.convId || args.conversationId || '').trim();
      const convId = isValidConvId(rawConvId) ? rawConvId : '';
      const rootConvId = convId ? resolveRootConversationId(convId) : '';
      const strict =
        args.strict === false
          ? false
          : Boolean(
              args.strict === true ||
                args.strict === '1' ||
                args.strict === 'true' ||
                hasExplicitConv
            );
      const runs = strict
        ? convId
          ? resolveRunsForConversation(convId)
          : []
        : listRuns(rootConvId || convId);
      const chatTitle =
        (rootConvId ? getConversationTitle(rootConvId) : '') ||
        (runs[0]?.chat_title || '') ||
        (convId ? getConversationTitle(convId) : '');
      const payload = {
        runs,
        conversationId: convId || null,
        rootConversationId: rootConvId || null,
        chatTitle: chatTitle || null,
        scoped: Boolean(strict),
        uiPrefs: getUiPrefs(),
      };
      return {
        content: [
          {
            type: 'text',
            text: `Listed ${runs.length} FoxSwarm run${runs.length === 1 ? '' : 's'}${strict ? ' (scoped)' : ''}.`,
          },
        ],
        structuredContent: payload,
      };
    }

    if (name === 'foxswarm_get_run') {
      const runId = String(args.runId || '').trim();
      const safeRunLabel = sanitizeOneLineLabel(runId, '(empty)');
      const clientEtag = normalizeMcpEtag(args.etag);
      const sinceEtag = normalizeMcpEtag(args.sinceEtag);
      const rawStep = args.demoStep;
      const demoStep =
        rawStep !== undefined && rawStep !== null && rawStep !== '' && Number.isFinite(Number(rawStep))
          ? Number(rawStep)
          : null;
      const snap = isSafeRequestedRunId(runId) ? getRunSnapshot(runId, { demoStep }) : null;
      if (!snap) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Run not found: ${safeRunLabel}.` }],
          structuredContent: { error: 'run_not_found' },
        };
      }
      const uiPrefs = getUiPrefs();
      const compositeEtag = `${snap.etag || ''}|p${uiPrefs.updatedAt || 0}`;
      if (clientEtag && snap.etag && clientEtag === compositeEtag) {
        const unchangedPayload = { unchanged: true };
        return {
          content: [{ type: 'text', text: `Run ${safeRunLabel} unchanged.` }],
          structuredContent: unchangedPayload,
        };
      }
      const historyKey = String(runId || snap.run_id || '');
      const prevFull = sinceEtag ? getCachedMcpSnapshot(historyKey, sinceEtag) : null;
      const out = { ...snap, etag: compositeEtag, ui_prefs: uiPrefs };
      recordMcpSnapshotHistory(historyKey, compositeEtag, out);
      if (sinceEtag && prevFull && prevFull.etag === sinceEtag) {
        const delta = computeSnapshotDelta(prevFull, out);
        if (delta) {
          return {
            content: [
              {
                type: 'text',
                text: `Loaded delta for run ${sanitizeOneLineLabel(out.run_id || runId, safeRunLabel)}.`,
              },
            ],
            structuredContent: delta,
          };
        }
      }
      return {
        content: [
          {
            type: 'text',
            text: `Loaded run ${sanitizeOneLineLabel(out.run_id || runId, safeRunLabel)} (${out.status || 'unknown'}, ${(out.agents || []).length} agents).`,
          },
        ],
        structuredContent: out,
      };
    }

    if (name === 'foxswarm_prefs') {
      const patch = {};
      if (typeof args.showSubagents === 'boolean') patch.showSubagents = args.showSubagents;
      if (typeof args.focusMode === 'boolean') patch.focusMode = args.focusMode;
      if (typeof args.hideInactive === 'boolean') patch.hideInactive = args.hideInactive;
      if (args.graphView === 'steps' || args.graphView === 'network') patch.graphView = args.graphView;
      const isUpdate = Object.keys(patch).length > 0;
      const prefs = isUpdate ? setUiPrefs(patch) : getUiPrefs();
      return {
        content: [
          {
            type: 'text',
            text: `${isUpdate ? 'Updated' : 'Loaded'} FoxSwarm UI preferences (graphView=${prefs.graphView}).`,
          },
        ],
        structuredContent: { prefs },
      };
    }

    if (name === 'foxswarm_get_chat') {
      const chat = getAgentChat(
        String(args.runId || '').trim(),
        String(args.agentId || '').trim(),
        String(args.convId || '').trim()
      );
      const evCount = Array.isArray(chat?.events) ? chat.events.length : 0;
      const stepCount = Number(chat?.stepCount || 0);
      return {
        content: [
          {
            type: 'text',
            text: `Loaded agent transcript (${evCount} events, ${stepCount} steps).`,
          },
        ],
        structuredContent: chat,
      };
    }

    if (name === 'foxswarm_get_artifact') {
      const art = readSafeArtifact(String(args.runId || '').trim(), String(args.artifactId || '').trim(), {
        maxBytes: MAX_MCP_ARTIFACT_BYTES,
        returnTooLarge: true,
      });
      if (!art) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Artifact not found or blocked by security policy.' }],
          structuredContent: { error: 'artifact_not_found' },
        };
      }
      if (art.stream_only) {
        const payload = {
          stream_only: true,
          id: art.id,
          name: art.name || art.filename,
          filename: art.filename,
          mime: art.mime,
          size: Number(art.size || 0),
        };
        return {
          content: [
            {
              type: 'text',
              text: `Video artifact ${sanitizeOneLineLabel(payload.name, 'video')} (${payload.mime}) is stream-only over HTTP 206 Range.`,
            },
          ],
          structuredContent: payload,
        };
      }
      if (art.error === 'artifact_too_large' || !art.buffer || art.buffer.length > MAX_MCP_ARTIFACT_BYTES) {
        const sizeBytes = Number(art.size ?? art.buffer?.length ?? 0);
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Artifact exceeds 600 KiB MCP payload cap (${sizeBytes} bytes).`,
            },
          ],
          structuredContent: {
            error: 'artifact_too_large',
            size: sizeBytes,
            maxBytes: MAX_MCP_ARTIFACT_BYTES,
          },
        };
      }
      const payload = {
        id: art.id,
        label: art.label,
        name: art.name || art.filename,
        filename: art.filename,
        mime: art.mime,
        dataUri: art.dataUri,
      };
      return {
        content: [
          {
            type: 'text',
            text: `Loaded artifact ${sanitizeOneLineLabel(art.filename, 'artifact')} (${art.mime}, ${art.buffer.length} bytes).`,
          },
        ],
        structuredContent: payload,
      };
    }

    if (name === 'foxswarm_send_jury_note') {
      const res = addJuryNote(String(args.runId || '').trim(), {
        text: args.text,
        timecode: args.timecode,
        attachments: args.attachments,
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: sanitizeOneLineLabel(res.message || `Failed to save Jury note (${res.error}).`, 'Failed to save Jury note.', 240) }],
          structuredContent: { ok: false, error: res.error, ...(res.message ? { message: res.message } : {}) },
        };
      }
      const payload = {
        ok: true,
        run_id: res.run_id,
        note: res.note,
        jury_notes: res.jury_notes,
      };
      return {
        content: [{ type: 'text', text: `Queued Jury note ${res.note.id}.` }],
        structuredContent: payload,
      };
    }

    if (name === 'foxswarm_delete_jury_note') {
      const res = deleteJuryNote(String(args.runId || '').trim(), String(args.noteId || args.id || '').trim());
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: sanitizeOneLineLabel(res.message || `Failed to delete Jury note (${res.error}).`, 'Failed to delete Jury note.', 240) }],
          structuredContent: {
            ok: false,
            error: res.error,
            ...(res.message ? { message: res.message } : {}),
            ...(res.note_status ? { note_status: res.note_status } : {}),
          },
        };
      }
      const payload = {
        ok: true,
        deleted: true,
        id: res.id,
        run_id: res.run_id,
        jury_notes: res.jury_notes,
      };
      return {
        content: [{ type: 'text', text: `Deleted queued Jury note ${res.id}.` }],
        structuredContent: payload,
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${sanitizeOneLineLabel(name, '(empty)')}` }],
      structuredContent: { error: 'unknown_tool' },
    };
  } catch (err) {
    const code = err?.code ? ` (${err.code})` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `FoxSwarm tool error${code}.` }],
      structuredContent: { error: 'internal_error' },
    };
  }
});

async function main() {
  await ensureSqliteReady();
  const transport = new StdioServerTransport();
  server.onclose = () => { closeSummariesDb(); };
  await server.connect(transport);
  setImmediate(() => {
    try {
      listRuns();
    } catch {
      // non-fatal background warmup
    }
  });
  const shutdown = () => {
    closeSummariesDb();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[foxswarm] MCP server fatal error:', err);
  process.exit(1);
});
