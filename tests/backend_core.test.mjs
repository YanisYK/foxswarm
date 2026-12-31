/**
 * Automated unit tests for FoxSwarm shared backend engine (`shared/backend_core.mjs`).
 * Runs 100% isolated in os.tmpdir() with zero side effects on live Antigravity data.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const __testDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(__testDir, '..');

function resolveSidecarDir(rootDir) {
  const root = join(rootDir, 'sidecars');
  const pref = join(root, 'foxswarm');
  if (existsSync(join(pref, 'main.mjs')) && existsSync(join(pref, 'sidecar.json'))) return pref;
  const hit = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'main.mjs')) && existsSync(join(root, d.name, 'sidecar.json')))
    .map((d) => d.name)
    .sort()[0];
  if (!hit) throw new Error(`No sidecar directory under ${root}`);
  return join(root, hit);
}

const sidecarDir = resolveSidecarDir(pluginRoot);
const sidecarName = basename(sidecarDir);
const sidecarMainPath = join(sidecarDir, 'main.mjs');
const sidecarJsonPath = join(sidecarDir, 'sidecar.json');
const mcpServerPath = join(pluginRoot, 'mcp', 'foxswarm_app_server.mjs');
const bundleHtmlPath = join(pluginRoot, 'ui', 'foxswarm.html');
const hasMcpSdk = () => {
  try {
    createRequire(mcpServerPath).resolve('@modelcontextprotocol/sdk/package.json');
    return true;
  } catch {
    return false;
  }
};

const tmpRoot = mkdtempSync(join(tmpdir(), 'foxswarm-ui-test-'));
const fakeBrainDir = join(tmpRoot, 'brain');
const fakeRunsDir = join(tmpRoot, 'runs');
const fakePrefsFile = join(tmpRoot, 'cache', 'ui_prefs.json');

mkdirSync(fakeBrainDir, { recursive: true });
mkdirSync(fakeRunsDir, { recursive: true });

process.env.FOXSWARM_BRAIN_DIR = fakeBrainDir;
process.env.FOXSWARM_RUNS_DIR = fakeRunsDir;
process.env.FOXSWARM_PREFS_FILE = fakePrefsFile;

const core = await import('../shared/backend_core.mjs');

after(() => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup error on Windows
  }
});

function writeTranscript(convId, lines) {
  const dir = join(fakeBrainDir, convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const content = lines.map((obj) => JSON.stringify(obj)).join('\n') + '\n';
  writeFileSync(join(dir, 'transcript.jsonl'), content, 'utf8');
}

describe('FoxSwarm - ui_prefs & graphView persistence', () => {
  it('returns clean defaults including graphView = steps', () => {
    const prefs = core.getUiPrefs();
    assert.equal(prefs.showSubagents, false);
    assert.equal(prefs.hideInactive, false);
    assert.equal(prefs.graphView, 'steps');
  });

  it('persists showSubagents, hideInactive, graphView and rejects invalid graphView', () => {
    const updated = core.setUiPrefs({
      showSubagents: true,
      hideInactive: true,
      graphView: 'network',
    });
    assert.equal(updated.showSubagents, true);
    assert.equal(updated.hideInactive, true);
    assert.equal(updated.graphView, 'network');
    assert.ok(updated.updatedAt > 0);

    const invalidAttempt = core.setUiPrefs({ graphView: 'invalid_mode' });
    assert.equal(invalidAttempt.graphView, 'network');

    const back = core.setUiPrefs({
      showSubagents: false,
      hideInactive: false,
      graphView: 'steps',
    });
    assert.equal(back.showSubagents, false);
    assert.equal(back.hideInactive, false);
    assert.equal(back.graphView, 'steps');
  });
});

describe('FoxSwarm - live transcript parsing, update_steps & subagent lookahead', () => {
  it('extracts goal_card and tasks from JSON-stringified update_steps and detects in-flight invoke_subagent immediately', () => {
    const convId = '11111111-2222-3333-4444-555555555555';
    const nowIso = new Date().toISOString();
    const stepsPayload = JSON.stringify([
      { title: 'Analyser le CSS Live', status: 'done' },
      { title: 'Construire la vue Réseau SVG', status: 'in_progress' },
      { title: 'Vérifier avec Playwright silencieux', status: 'pending' },
    ]);

    writeTranscript(convId, [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: nowIso,
        content: '<USER_REQUEST>Refonte complète de la barre Live et du Graphe Réseau</USER_REQUEST>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'Gemini 4',
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: '"Construction du graphe radial"' },
          },
          {
            name: 'update_steps',
            args: { steps: stepsPayload },
          },
          {
            name: 'invoke_subagent',
            args: {
              Role: '"Codebase Researcher"',
              TypeName: '"research"',
              Prompt: '"Inspecter shared/backend_core.mjs et ui/graph.js"',
            },
          },
        ],
      },
    ]);

    const snap = core.buildLiveConversationSnapshot(convId);
    assert.ok(snap, 'snapshot must be built');
    assert.equal(snap.status, 'running');
    assert.ok(snap.goal_card.title.includes('Refonte complète'));
    assert.equal(snap.goal_card.subtitle, 'Construction du graphe radial');

    // Tasks extracted from update_steps
    assert.equal(snap.tasks.length, 3);
    assert.equal(snap.tasks[0].title, 'Analyser le CSS Live');
    assert.equal(snap.tasks[0].status, 'done');
    assert.equal(snap.tasks[1].status, 'in_progress');
    assert.equal(snap.tasks[1].mascot_key, 'ancrage'); // matched to active Codebase Researcher!
    assert.equal(snap.tasks[2].status, 'pending');

    // Immediate lookahead subagent materialized BEFORE GENERIC confirmation arrives
    const pendingSub = snap.agents.find((a) => a.is_pending_launch);
    assert.ok(pendingSub, 'in-flight invoke_subagent must appear immediately');
    assert.equal(pendingSub.role, 'Codebase Researcher');
    assert.equal(pendingSub.status, 'running');
    assert.equal(pendingSub.exchange_count, 1);
  });

  it('evaluates child subagent live status via transcriptTurnEnded() and invalidates ETag immediately when child finishes', () => {
    const parentId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const childId = '99999999-8888-7777-6666-555555555555';
    const nowIso = new Date().toISOString();

    // Child is actively running a tool call
    writeTranscript(childId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Audit UI' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [{ name: 'read_file', args: { Path: 'C:\\proj\\very_long_filename_without_spaces.css' } }],
      },
    ]);

    // Parent invokes subagent, receives conversationId in GENERIC, sends a follow-up message, then finishes turn
    writeTranscript(parentId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Lancer audit UI' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'UI Auditor', Prompt: 'Check overflow at 320px' } },
        ],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: nowIso,
        content: `Created the following subagent: {"conversationId": "${childId}"}`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'send_message', args: { Recipient: childId, Message: 'Vérifie aussi 420px' } },
        ],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        created_at: nowIso,
        content: 'Message delivered.',
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        content: 'Sous-agent lancé en arrière-plan.',
      },
    ]);

    const snapRunning = core.buildLiveConversationSnapshot(parentId);
    const subRunning = snapRunning.agents.find((a) => a.conversation_id === childId);
    assert.ok(subRunning, 'child subagent must be attached');
    assert.equal(subRunning.status, 'running', 'child with unended tool call must be running');
    assert.equal(snapRunning.status, 'running', 'parent snapshot must stay running while child runs');
    assert.equal(subRunning.exchange_count, 2); // 1 invoke + 1 send_message

    // Now child completes its turn (PLANNER_RESPONSE with 0 tool_calls) immediately (0 ms ago!)
    writeTranscript(childId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Audit UI' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        content: 'Audit terminé : 0 débordement.',
      },
    ]);

    const snapDone = core.buildLiveConversationSnapshot(parentId);
    const subDone = snapDone.agents.find((a) => a.conversation_id === childId);
    assert.ok(subDone);
    assert.equal(subDone.status, 'done', 'child must switch to done immediately upon turn end (no 45s delay)');
    assert.equal(snapDone.status, 'paused', 'parent snapshot switches to paused when all turns ended');
    assert.notEqual(snapDone.etag, snapRunning.etag, 'composite ETag must change immediately on child update');
    assert.equal(subDone.exchange_count, 3); // 1 invoke + 1 send_message + 1 return
  });
});

describe('FoxSwarm - tournament & demo goal_card, tasks and exchange counts', () => {
  it('populates goal_card, tasks and exchange_count for real tournament runs', () => {
    const runId = '20261216_210000_test_tournament_run';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const ts = new Date().toISOString();
    const events = [
      {
        ts,
        type: 'run_started',
        data: {
          raw_task: `Refonte complète Swarm ${String.fromCharCode(8212)} test`,
          active_studios: ['apps_web_ui', 'code_strategy'],
          target_score: 93,
          engine_version: '5.8-studio-proof-live',
        },
      },
      {
        ts,
        type: 'agent_started',
        data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Directeur Création', detail_fr: 'Cadrage' },
      },
      {
        ts,
        type: 'agent_finished',
        data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Directeur Création', ok: true, duration_s: 12 },
      },
      {
        ts,
        type: 'agent_started',
        data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'V1 · Architecture UI', detail_fr: 'En cours' },
      },
    ];
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const snap = core.getRunSnapshot(runId);
    assert.ok(snap);
    assert.ok(snap.goal_card);
    assert.ok(!/[\u2013\u2014]/.test(snap.goal_card.title), 'goal_card title must contain zero long dashes');
    assert.equal(snap.target_score, 93, 'target_score must remain 93 in backend');
    assert.ok(!/seuil/i.test(snap.goal_card.subtitle), 'goal_card subtitle must never expose Seuil 93');
    assert.ok(snap.goal_card.subtitle.includes('Apps & UI'), 'subtitle should show short studio names');
    assert.ok(Array.isArray(snap.tasks) && snap.tasks.length === snap.agents.length);
    assert.ok(snap.tasks.some((t) => t.status === 'in_progress'));
    assert.ok(snap.tasks.every((t) => typeof t.mascot_key === 'string' && t.mascot_key.length > 0));
    assert.ok(snap.agents.every((a) => Number(a.exchange_count) >= 1));
  });

  it('populates goal_card, tasks and exchange_count in demo_live_studio', () => {
    const demo = core.buildDemoRunSnapshot(15);
    assert.ok(demo.goal_card && demo.goal_card.title.length > 5);
    assert.equal(demo.target_score, 93);
    assert.ok(!/seuil/i.test(demo.goal_card.subtitle), 'demo subtitle must never mention Seuil');
    assert.ok(!/^\[DÉMO/i.test(demo.goal_card.title), 'demo title must strip heavy demo prefix');
    assert.ok(demo.goal_card.title.length <= 64, 'demo title must be compact <= 64 chars');
    assert.equal(demo.tasks.length, demo.agents.length);
    assert.ok(demo.agents.every((a) => Number(a.exchange_count) >= 1));
  });
});

describe('FoxSwarm - simplifyGoalTitle cleanup and word-boundary truncation', () => {
  it('strips Windows/Unix file paths, heavy prefixes, trailing colons and long dashes', () => {
    const raw = `Targeted upgrade in FoxSwarm plugin (folder C:\\Users\\dev\\.gemini\\config\\plugins\\foxswarm) ${String.fromCharCode(8212)} part 2 :`;
    const clean = core.simplifyGoalTitle(raw);
    assert.ok(!clean.includes('C:\\Users'), 'Windows path must be stripped');
    assert.ok(!clean.includes('folder'), 'Parenthesized path label must be stripped');
    assert.ok(!/:\s*$/.test(clean), 'trailing colon must be stripped');
    assert.ok(!/[\u2013\u2014]/.test(clean), 'long dashes must be stripped');
    assert.ok(clean.length <= 64);

    const unixRaw = '[ARENA_TAG run=abc agent=s1] /foxswarm Full UI audit /Users/dev/project/app.js :';
    const unixClean = core.simplifyGoalTitle(unixRaw);
    assert.equal(unixClean, 'Full UI audit');
  });

  it('cuts cleanly on word boundary <= 64 chars without dangling function words', () => {
    const longPrompt =
      'Targeted redesign and implementation of the Swarm-style Board tab inside the Antigravity FoxSwarm plugin for all agents:';
    const out = core.simplifyGoalTitle(longPrompt, 64);
    assert.ok(out.length <= 64, `expected <= 64 chars, got ${out.length}: ${out}`);
    assert.ok(out.endsWith('…'), 'long title should end with single ellipsis');
    const lastWord = out.slice(0, -1).trim().split(/\s+/).pop().toLowerCase();
    assert.ok(
      !['de', 'du', 'des', 'et', 'dans', 'pour', 'avec', 'sur', 'le', 'la', 'les', 'of', 'the', 'and', 'for', 'in', 'with'].includes(lastWord),
      `last word before ellipsis must not be dangling: ${lastWord}`
    );
  });

  it('keeps clean short titles intact and falls back on empty or path-only input', () => {
    assert.equal(core.simplifyGoalTitle('Live header redesign'), 'Live header redesign');
    assert.equal(core.simplifyGoalTitle('(folder C:\\Users\\dev\\test) :'), 'FoxSwarm Session');
    assert.equal(core.simplifyGoalTitle(''), 'FoxSwarm Session');
  });
});

describe('FoxSwarm - board_posts (@mentions, seq, 4 sources & ETag)', () => {
  it('builds chronological board_posts with @mentions for real tournament runs and updates ETag on new event', () => {
    const runId = '20261216_211500_board_tournament_test';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const t0 = Date.now() - 120000;
    const iso = (sec) => new Date(t0 + sec * 1000).toISOString();
    const events = [
      {
        ts: iso(0),
        type: 'run_started',
        data: {
          raw_task: 'Board tab redesign (folder C:\\Users\\dev\\repo) :',
          active_studios: ['apps_web_ui', 'code_strategy'],
          target_score: 93,
          visual_ab_enabled: true,
        },
      },
      {
        ts: iso(10),
        type: 'agent_finished',
        data: {
          agent_key: 's1_dir',
          stage_id: 'stage_1_director',
          role: 'Creative Director',
          ok: true,
          summary_fr: 'Brief sharpened with 3 complementary tracks.',
        },
      },
      {
        ts: iso(25),
        type: 'agent_finished',
        data: {
          agent_key: 's2_c1',
          stage_id: 'stage_2_compete_1',
          role: 'V1 · Monochrome Architecture',
          ok: true,
          summary_fr: '320px grid ready for synthesis.',
        },
      },
      {
        ts: iso(40),
        type: 'ab_decision',
        data: {
          winner_label: 'A (Swarm Clarity)',
          visual_rationale_fr: 'Crisp contrast at 420px and 1440px.',
        },
      },
      {
        ts: iso(55),
        type: 'round_judged',
        data: {
          round: 1,
          min_score: 88,
          verdicts: [
            {
              judge: 'R1 · Technical Judge',
              score: 88,
              blocking_issues: ['Tighten secondary contrast'],
              verdict: 'REVISE: tighten secondary contrast before approval.',
            },
          ],
        },
      },
    ];
    const evFile = join(runDir, 'live_events.jsonl');
    writeFileSync(evFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const snap1 = core.getRunSnapshot(runId);
    assert.ok(Array.isArray(snap1.board_posts) && snap1.board_posts.length >= 5);
    snap1.board_posts.forEach((p, idx) => {
      assert.equal(p.seq, idx + 1, 'seq must be strictly 1..N');
      assert.ok(['brief', 'handoff', 'verdict', 'update'].includes(p.kind));
      assert.ok(Array.isArray(p.mentions) && p.mentions.length > 0);
      assert.ok(p.mentions.every((m) => /^@[a-z0-9][a-z0-9_-]*$/.test(m)), `invalid mention: ${p.mentions}`);
      assert.ok(!/[\u2013\u2014]/.test(p.body_fr), 'board body must contain zero long dashes');
      assert.ok(!/seuil\s*93/i.test(p.body_fr), 'board body must never mention Seuil 93');
      assert.ok(!p.body_fr.includes('C:\\Users'), 'board body must never leak file paths');
    });
    assert.ok(snap1.board_posts.some((p) => p.kind === 'brief' && p.mentions.includes('@tracks')));
    assert.ok(snap1.board_posts.some((p) => p.kind === 'handoff' && p.mentions.includes('@champion')));
    assert.ok(snap1.board_posts.some((p) => p.kind === 'verdict' && p.mentions.includes('@champion')));

    // Append final event and verify board_posts grows and ETag invalidates
    events.push({
      ts: iso(80),
      type: 'run_finished',
      data: { best_min_score: 95 },
    });
    writeFileSync(evFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const snap2 = core.getRunSnapshot(runId);
    assert.ok(snap2.board_posts.length > snap1.board_posts.length);
    assert.ok(snap2.board_posts.at(-1).mentions.includes('@all'));
    assert.notEqual(snap2.etag, snap1.etag, 'snapshot.etag must change when a new board post arrives');
  });

  it('builds live chat board_posts from invoke_subagent, send_message and child replies, and overlays onto finished tournament', () => {
    const parentId = '12345678-aaaa-bbbb-cccc-1234567890ab';
    const childId = '87654321-aaaa-bbbb-cccc-1234567890ab';
    const baseMs = Date.now() - 60000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    writeTranscript(childId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(25), content: 'Verify 320px layout' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(35),
        content: 'Audit complete: symmetrical alignment and 0 overflow at 320px.',
      },
    ]);

    writeTranscript(parentId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(20), content: 'Inspect the 320px side pane' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(22),
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'UI Auditor', Prompt: 'Inspect 320px' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: iso(24),
        content: `Created the following subagent: {"conversationId": "${childId}"}`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: iso(28),
        tool_calls: [{ name: 'send_message', args: { Recipient: childId, Message: 'Also verify light theme.' } }],
      },
      { step_index: 5, type: 'GENERIC', created_at: iso(29), content: 'Message delivered.' },
      { step_index: 6, type: 'PLANNER_RESPONSE', created_at: iso(40), content: 'All checks verified.' },
    ]);

    const liveSnap = core.buildLiveConversationSnapshot(parentId);
    assert.ok(Array.isArray(liveSnap.board_posts) && liveSnap.board_posts.length === 3);
    assert.equal(liveSnap.board_posts[0].kind, 'brief');
    assert.deepEqual(liveSnap.board_posts[0].mentions, ['@ui-auditor']);
    assert.equal(liveSnap.board_posts[1].kind, 'handoff');
    assert.deepEqual(liveSnap.board_posts[1].mentions, ['@ui-auditor']);
    assert.equal(liveSnap.board_posts[2].kind, 'handoff');
    assert.deepEqual(liveSnap.board_posts[2].mentions, ['@orchestrator']);
    assert.equal(liveSnap.board_posts[2].author_conversation_id, childId);

    // Overlay onto an older finished tournament belonging to the same parent conversation
    const runId = '20261216_210500_overlay_board_test';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: parentId, raw_task: 'Session parent' } },
        { ts: iso(5), type: 'run_finished', data: { best_min_score: 94 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const overlaid = core.getRunSnapshot(runId);
    assert.ok(overlaid.board_posts.length >= 5, 'overlayLiveParentChat must merge tournament + follow-up board posts');
    assert.ok(overlaid.board_posts.some((p) => p.author_conversation_id === childId));
    assert.deepEqual(
      overlaid.board_posts.map((p) => p.seq),
      overlaid.board_posts.map((_, i) => i + 1)
    );
  });

  it('builds progressive board_posts in demo_live_studio without Seuil 93 or long dashes', () => {
    const p1 = core.buildDemoRunSnapshot(4);
    const p4 = core.buildDemoRunSnapshot(40);
    assert.ok(p1.board_posts.length >= 6);
    assert.ok(p4.board_posts.length > p1.board_posts.length);
    assert.ok(p1.board_posts.some((p) => p.author_status === 'running'));
    assert.ok(p4.board_posts.every((p) => !/seuil\s*93/i.test(p.body_fr) && !/[\u2013\u2014]/.test(p.body_fr)));
    assert.notEqual(p1.etag, p4.etag);
  });
});

describe('FoxSwarm - v18 memory bounds, parity, reset & static invariants', () => {
  it('reads only the tail of transcripts > 4 MB via readTailBytes() without cutting final JSONL lines', () => {
    const convId = 'f1f2f3f4-1111-2222-3333-444455556666';
    const dir = join(fakeBrainDir, convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const nowIso = new Date().toISOString();
    const padChunk = 'x'.repeat(4000);
    const lines = [];
    // > 4.2 MB synthetic transcript
    for (let i = 0; i < 1100; i++) {
      lines.push(
        JSON.stringify({
          step_index: i + 1,
          type: 'PLANNER_RESPONSE',
          created_at: nowIso,
          thinking: `Etape ${i} ${padChunk}`,
        })
      );
    }
    lines.push(
      JSON.stringify({
        step_index: 1101,
        type: 'USER_INPUT',
        created_at: nowIso,
        content: '<USER_REQUEST>Derniere consigne finale apres 4 Mo</USER_REQUEST>',
      })
    );
    lines.push(
      JSON.stringify({
        step_index: 1102,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        content: 'Synthese finale validee apres lecture bornee.',
      })
    );
    const full = lines.join('\n') + '\n';
    assert.ok(Buffer.byteLength(full, 'utf8') > 4.2 * 1024 * 1024, 'synthetic transcript must exceed 4.2 MB');
    writeFileSync(join(dir, 'transcript.jsonl'), full, 'utf8');

    const res = core.readAgentTranscript(convId, 20);
    assert.equal(res.exists, true);
    assert.ok(res.events.length > 0, 'tail events must be parsed cleanly');
    assert.ok(
      res.events.some((e) => String(e.text || '').includes('Derniere consigne finale apres 4 Mo')),
      'must preserve final USER_INPUT line at the tail'
    );
    assert.ok(
      res.events.some((e) => String(e.text || '').includes('Synthese finale validee')),
      'must preserve final PLANNER_RESPONSE line at the tail'
    );
  });

  it('resets stale score to null on follow-up request and resolves root conversation title consistently', () => {
    const rootId = '22223333-4444-5555-6666-777788889999';
    const childId = '99998888-7777-6666-5555-444433332222';
    const baseMs = Date.now() - 40000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    writeTranscript(childId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(15), content: 'Verifier contraste' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(20),
        tool_calls: [{ name: 'read_file', args: { Path: 'styles.css' } }],
      },
    ]);
    writeTranscript(rootId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(12), content: '/foxswarm Nouvelle demande de finition' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(14),
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Verificateur', Prompt: 'Check' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: iso(15),
        content: `Created the following subagent: {"conversationId": "${childId}"}`,
      },
    ]);

    const runId = '20261216_220500_followup_reset_test';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: rootId, raw_task: 'Tournoi precedent' } },
        { ts: iso(5), type: 'run_finished', data: { best_min_score: 94 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    // Ensure root lookup works for both root and child conversation IDs
    assert.equal(core.resolveRootConversationId(rootId), rootId);
    const snap = core.getRunSnapshot(runId);
    assert.equal(snap.status, 'running');
    assert.equal(snap.best_min_score, null, 'stale previous-turn score must reset to null when follow-up runs');
    assert.equal(snap.target_score, 93, 'backend target_score remains 93');
    assert.equal(typeof core.getConversationTitle(rootId), 'string');
  });

  it('enforces v18 static UI & bundle invariants (native colors, zero hover jump, --/100, 34 mascots, zero long dashes)', () => {
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const bridgeMjs = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const mcpMjs = readFileSync(join(pluginRoot, 'mcp', 'foxswarm_app_server.mjs'), 'utf8');
    const sidecarMjs = readFileSync(sidecarMainPath, 'utf8');
    const backendMjs = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');

    // 1. Native Antigravity colors (zero hardcoded blue-gray hexes, zero transition: all)
    assert.ok(!/#1F2229/i.test(stylesCss), 'styles.css must not contain hardcoded #1F2229');
    assert.ok(!/#1B1D23/i.test(stylesCss), 'styles.css must not contain hardcoded #1B1D23');
    assert.ok(!/#1F2229/i.test(bundleHtml), 'bundle must not contain hardcoded #1F2229');
    assert.ok(!/#1B1D23/i.test(bundleHtml), 'bundle must not contain hardcoded #1B1D23');
    assert.ok(/--g-node-bg:\s*var\(--ar-card\)/.test(stylesCss), '--g-node-bg must alias var(--ar-card)');
    assert.ok(!/transition\s*:\s*all\b/i.test(stylesCss), 'zero transition: all allowed');

    // 2. Static Swarm title #sessionTitle (zero interactive dropdown button or hover padding jump)
    assert.ok(
      shellHtml.includes('<h1 id="sessionTitle" class="session-title">'),
      'shell.html must render static <h1 id="sessionTitle" class="session-title">'
    );
    assert.ok(
      !/\.session-btn\b/i.test(stylesCss),
      'styles.css must not keep obsolete .session-btn rules'
    );

    // 3. Clean --/100 pre-score and zero Seuil 93 / ?/100 in UI
    assert.ok(shellHtml.includes('id="heroScoreVal" class="score-badge-val">--</span>'));
    assert.ok(!appJs.includes("'?/100'"), 'app.js must not display ?/100');
    assert.ok(!shellHtml.includes('>?</span>'), 'shell.html must not display literal ? score');
    assert.ok(!/seuil\s*93/i.test(shellHtml), 'shell.html must never show Seuil 93');
    assert.ok(!/seuil\s*93/i.test(appJs), 'app.js must never show Seuil 93');

    // 4. Smart Hide inactive Graph controls, replay bypass & MCP parity present
    for (const id of ['gHideInactive', 'graphEmptyNote', 'gShowAll']) {
      assert.ok(shellHtml.includes(`id="${id}"`), `shell.html missing #${id}`);
      assert.ok(graphJs.includes(id), `graph.js missing #${id}`);
      assert.ok(bundleHtml.includes(`id="${id}"`), `bundle missing #${id}`);
    }
    assert.ok(/isLive\s*&&\s*gState\.hideInactive/.test(graphJs), 'graph.js missing replay bypass');
    assert.ok(/isLive\s*&&\s*gState\.hideInactive/.test(bundleHtml), 'bundle missing replay bypass');
    assert.ok(graphJs.includes('jury_pending_new_run') && graphJs.includes('!a.is_historical'), 'graph.js missing historical scope');
    assert.ok(/\.player-row\.sub\s*\{[^}]*flex-wrap\s*:\s*nowrap/s.test(stylesCss), '.player-row.sub must be nowrap');
    assert.ok(mcpMjs.includes('resolveRootConversationId'), 'MCP server must resolve root conversation');
    assert.ok(mcpMjs.includes('getConversationTitle'), 'MCP server must return chatTitle parity');
    assert.ok(bridgeMjs.includes('__ARENA_CHAT_TITLE__'), 'bridge_entry must propagate chatTitle in MCP App mode');

    // 5. Exactly 34 files preserved in assets/mascots/
    const mascotFiles = readdirSync(join(pluginRoot, 'assets', 'mascots'));
    assert.equal(mascotFiles.length, 34, `expected 34 mascot assets, found ${mascotFiles.length}`);

    // 6. Strictly ZERO em-dashes or en-dashes in all source files and compiled bundle
    const allSources = [
      ['styles.css', stylesCss],
      ['shell.html', shellHtml],
      ['app.js', appJs],
      ['graph.js', graphJs],
      ['bridge_entry.mjs', bridgeMjs],
      ['foxswarm_app_server.mjs', mcpMjs],
      ['main.mjs', sidecarMjs],
      ['backend_core.mjs', backendMjs],
      ['foxswarm.html', bundleHtml],
    ];
    for (const [label, txt] of allSources) {
      assert.ok(!/[\u2013\u2014]/.test(txt), `${label} must contain zero em-dash or en-dash characters`);
    }
  });
});

describe('FoxSwarm - v19 continuous chat mode, Swarm typography & Jury Option A invariants', () => {
  it('translates run_command toolSummary cleanly without "Exécute : " prefix and caps at 78 chars', () => {
    const shortRes = core.translateToolCallFr('run_command', {
      CommandLine: 'node inspect.mjs',
      toolSummary: 'Locate snapshot and conversation builders',
    });
    assert.equal(shortRes.text, 'Locate snapshot and conversation builders');
    assert.ok(!shortRes.text.startsWith('Exécute : '), 'must never prepend Exécute : ');

    const longSummary = 'Analyse complete des fichiers du tableau de bord et verification de la compatibilite multi-lancements';
    const longRes = core.translateToolCallFr('run_command', {
      CommandLine: 'node inspect.mjs',
      toolSummary: longSummary,
    });
    assert.equal(longRes.text.length, 78);
    assert.equal(longRes.text, longSummary.slice(0, 78));

    const emptyRes = core.translateToolCallFr('run_command', { CommandLine: 'echo ok' });
    assert.ok(!emptyRes.text.startsWith('Exécute : '));
  });

  it('returns continuous chat_<rootConvId> first in resolveRunsForConversation while returning [] for non-FoxSwarm chats', () => {
    const emptyConv = '33334444-5555-6666-7777-888899990001';
    const emptyRes = core.resolveRunsForConversation(emptyConv);
    assert.equal(emptyRes.length, 0, 'brand-new chat without /foxswarm must return [] for Swarm-style empty state');

    const chatConv = '33334444-5555-6666-7777-888899990002';
    const otherConv = '33334444-5555-6666-7777-888899990003';
    const triggeredConv = '33334444-5555-6666-7777-888899990004';
    const baseMs = Date.now() - 180000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    const run1 = '20261216_221000_cont_launch_one';
    const run1Dir = join(fakeRunsDir, run1);
    mkdirSync(run1Dir, { recursive: true });
    writeFileSync(
      join(run1Dir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Premier lancement continu' } },
        { ts: iso(20), type: 'round_judged', data: { round: 1, min_score: 88, avg_score: 89, verdicts: [{ judge: 'R1 · Juge Technique', score: 88, blocking_issues: ['Detail A'], verdict: 'REVISE : detail A' }] } },
        { ts: iso(25), type: 'run_finished', data: { best_min_score: 88 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const afterOne = core.resolveRunsForConversation(chatConv);
    assert.equal(afterOne.length, 2);
    assert.equal(afterOne[0].run_id, `chat_${chatConv}`);
    assert.equal(afterOne[0].is_continuous_chat, true);
    assert.equal(afterOne[0].runs_count, 1);
    assert.equal(afterOne[1].run_id, run1);

    // Regular conversation without /foxswarm stays completely isolated and returns []
    writeTranscript(otherConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(10), content: '<USER_REQUEST>Explain JavaScript closures</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(12), content: 'A closure captures its lexical scope.' },
    ]);
    const isolated = core.resolveRunsForConversation(otherConv);
    assert.equal(isolated.length, 0, 'normal chat without /foxswarm must return []');

    // Fresh chat where /foxswarm WAS invoked immediately returns live_<convId> at t=0s before live_events.jsonl exists
    writeTranscript(triggeredConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(15), content: '<USER_REQUEST>/foxswarm Build a responsive navbar</USER_REQUEST>' },
    ]);
    const liveBoot = core.resolveRunsForConversation(triggeredConv);
    assert.equal(liveBoot.length, 1);
    assert.equal(liveBoot[0].run_id, `live_${triggeredConv}`);
  });

  it('merges multi-run agents, board_posts, experiment_log, artifacts and getAgentChat inside buildContinuousChatSnapshot', () => {
    const chatConv = '44445555-6666-7777-8888-999900001111';
    const oldAgentConv = '44445555-6666-7777-8888-999900002222';
    const newAgentConv = '44445555-6666-7777-8888-999900003333';
    const baseMs = Date.now() - 240000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    writeTranscript(oldAgentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(5), content: 'Explorer piste ancienne' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(12), content: 'Piste 1 terminee proprement.' },
    ]);
    writeTranscript(newAgentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(95), content: 'Construire finition v2' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(105),
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node check.mjs', toolSummary: 'Inspect continuous stream rendering' } }],
      },
    ]);

    const fakePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );

    const run1 = '20261216_222000_merge_run_alpha';
    const run1Dir = join(fakeRunsDir, run1);
    mkdirSync(run1Dir, { recursive: true });
    writeFileSync(
      join(run1Dir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Etape 1 : maquette initiale', active_studios: ['apps_web_ui'], target_score: 93 } },
        { ts: iso(4), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Directeur v1', detail_fr: 'Cadrage v1' } },
        { ts: iso(15), type: 'agent_finished', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Directeur v1', ok: true, conversation_id: oldAgentConv, summary_fr: 'Brief v1 livre.' } },
        { ts: iso(30), type: 'round_judged', data: { round: 1, min_score: 88, avg_score: 89, verdicts: [{ judge: 'R1 · Juge Technique', score: 88, blocking_issues: ['Ajuster police'], verdict: 'REVISE : ajuster la police.' }] } },
        { ts: iso(35), type: 'run_finished', data: { best_min_score: 88 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const run2 = '20261216_222500_merge_run_beta';
    const run2Dir = join(fakeRunsDir, run2);
    mkdirSync(run2Dir, { recursive: true });
    const artPath = join(run2Dir, 'proof_cont_v2.png');
    writeFileSync(artPath, fakePng);
    writeFileSync(
      join(run2Dir, 'live_events.jsonl'),
      [
        { ts: iso(90), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Etape 2 : finition Swarm continue', active_studios: ['apps_web_ui', 'code_strategy'], target_score: 93 } },
        { ts: iso(94), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Directeur v2', detail_fr: 'Cadrage v2' } },
        { ts: iso(110), type: 'agent_finished', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Directeur v2', ok: true, conversation_id: newAgentConv, summary_fr: 'Finition v2 livree.' } },
        {
          ts: iso(120),
          type: 'round_judged',
          data: {
            round: 1,
            min_score: 94,
            avg_score: 95,
            rendered_artifacts: [artPath],
            verdicts: [
              { judge: 'R2 · Juge Technique & Preuves', score: 96, blocking_issues: [], verdict: 'APPROVE : 100% tests verts.' },
              { judge: 'R2 · Juge Benchmark Mondial', score: 94, blocking_issues: [], verdict: 'APPROVE : finition Apple/Linear.' },
            ],
          },
        },
        { ts: iso(125), type: 'run_finished', data: { best_min_score: 94 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const listed = core.resolveRunsForConversation(chatConv);
    assert.equal(listed.length, 3);
    assert.equal(listed[0].run_id, `chat_${chatConv}`);
    assert.equal(listed[0].is_continuous_chat, true);
    assert.equal(listed[0].runs_count, 2);

    const snap = core.getRunSnapshot(`chat_${chatConv}`);
    assert.ok(snap);
    assert.equal(snap.is_continuous_chat, true);
    assert.equal(snap.runs_count, 2);
    assert.equal(snap.best_min_score, 94);
    assert.ok(snap.goal_card.title.includes('finition Swarm continue'), 'goal_card must sync to latest run');

    // Continuous Jury evolution across launches (Ronde 1 = 88 -> Ronde 2 = 94)
    assert.equal(snap.experiment_log.length, 2);
    assert.deepEqual(
      snap.experiment_log.map((r) => [r.round, r.min_score]),
      [
        [1, 88],
        [2, 94],
      ]
    );
    assert.equal(snap.verdicts.length, 2);

    // Continuous board_posts across both launches with strictly sequential 1..N numbering
    assert.ok(snap.board_posts.some((p) => p.body_fr.includes('Brief v1')));
    assert.ok(snap.board_posts.some((p) => p.body_fr.includes('Finition v2')));
    assert.deepEqual(
      snap.board_posts.map((p) => p.seq),
      snap.board_posts.map((_, i) => i + 1)
    );

    // Older agents archived as historical/done without duplicate coordinators or duplicate conversation_ids
    const liveCoords = snap.agents.filter((a) => !a.is_historical && a.raw_stage === 'coordinator');
    assert.equal(liveCoords.length, 1);
    const histOld = snap.agents.find((a) => a.conversation_id === oldAgentConv);
    assert.ok(histOld, 'old run agent must remain accessible in INACTIFS');
    assert.equal(histOld.is_historical, true);
    assert.equal(histOld.status, 'done');
    assert.notEqual(histOld.raw_stage, 'coordinator');

    // getAgentChat & readSafeArtifact work seamlessly on chat_<rootConvId>
    const oldChat = core.getAgentChat(`chat_${chatConv}`, histOld.id, '');
    assert.equal(oldChat.exists, true);
    assert.ok(oldChat.events.some((e) => String(e.text || '').includes('Piste 1 terminee')));

    assert.ok(snap.artifacts.length >= 1);
    const safeArt = core.readSafeArtifact(`chat_${chatConv}`, snap.artifacts[0].id);
    assert.ok(safeArt && safeArt.mime === 'image/png' && safeArt.dataUri.startsWith('data:image/png;base64,'));
  });

  it('enforces v19 static CSS/JS/asset invariants (ClearType, fixed 13.5px tabs, Jury Option A, zero ResizeObserver)', () => {
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const backendMjs = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');
    const logoSvg = readFileSync(join(pluginRoot, 'assets', 'logo.svg'), 'utf8');

    assert.ok(!/background-clip\s*:\s*text/i.test(stylesCss), 'styles.css must never use background-clip: text');
    assert.ok(!/background-clip\s*:\s*text/i.test(bundleHtml), 'bundle must never use background-clip: text');
    assert.ok(!/renderJurySparkline|updateJuryCurveLive/.test(appJs), 'app.js must remove obsolete sparkline');
    assert.ok(appJs.includes('renderJuryQualityCard'), 'app.js must implement Option A renderJuryQualityCard');
    assert.ok(appJs.includes('activeTab.offsetLeft') && appJs.includes('activeTab.offsetWidth'), 'tab indicator must anchor via offsetLeft/offsetWidth');
    assert.ok(!backendMjs.includes('Exécute : '), 'backend_core.mjs must not prepend Exécute : ');
    assert.ok(/\.tabs\s*\{[^}]*overflow-x\s*:\s*auto/s.test(stylesCss), '.tabs must scroll horizontally');
    assert.ok(/\.tab\s*\{[^}]*font-size\s*:\s*13\.5px/s.test(stylesCss), '.tab must use fixed 13.5px font');
    assert.ok(!/@media\s*\(max-width:\s*380px\)[\s\S]*\.tab\s*\{[^}]*font-size\s*:\s*11\.5px/.test(stylesCss), 'must never shrink .tab font at <=380px');
    assert.ok(logoSvg.includes('<svg'), 'assets/logo.svg must remain intact');
  });
});

describe('FoxSwarm - v20 static Swarm header & dropdown purge invariants', () => {
  it('removes all thread-switcher dropdown markup, styles, and dead JS across sources and bundle while keeping continuous chat & drawer motion intact', () => {
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const bridgeMjs = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const mcpMjs = readFileSync(join(pluginRoot, 'mcp', 'foxswarm_app_server.mjs'), 'utf8');
    const sidecarMjs = readFileSync(sidecarMainPath, 'utf8');
    const backendMjs = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');
    const testSelf = readFileSync(join(pluginRoot, 'tests', 'backend_core.test.mjs'), 'utf8');
    const logoSvg = readFileSync(join(pluginRoot, 'assets', 'logo.svg'), 'utf8');

    // 1. Static semantic <h1 id="sessionTitle" class="session-title"> directly in .header-row
    assert.ok(
      shellHtml.includes('<h1 id="sessionTitle" class="session-title">'),
      'shell.html must expose static <h1 id="sessionTitle" class="session-title">'
    );
    assert.ok(
      bundleHtml.includes('<h1 id="sessionTitle" class="session-title">'),
      'compiled bundle must expose static <h1 id="sessionTitle" class="session-title">'
    );

    // 2. Optical Swarm typography & 300px Flex truncation contract on .session-title
    const titleRule = stylesCss.match(/\.session-title\s*\{([^}]*)\}/s);
    assert.ok(titleRule, 'styles.css must define .session-title');
    const titleBody = titleRule[1];
    for (const prop of [
      /margin\s*:\s*0\b/,
      /flex\s*:\s*1\s+1\s+auto\b/,
      /min-width\s*:\s*0\b/,
      /font-size\s*:\s*14\.5px\b/,
      /font-weight\s*:\s*600\b/,
      /letter-spacing\s*:\s*-0\.02em\b/,
      /line-height\s*:\s*1\.35\b/,
      /color\s*:\s*var\(--ar-fg\)/,
      /overflow\s*:\s*hidden\b/,
      /text-overflow\s*:\s*ellipsis\b/,
      /white-space\s*:\s*nowrap\b/,
      /cursor\s*:\s*default\b/,
    ]) {
      assert.ok(prop.test(titleBody), `.session-title must satisfy ${prop}`);
    }

    // 3. Chesterton's Fence: --menu-spring MUST remain for .row-drawer / .tl-drawer animation
    assert.ok(stylesCss.includes('--menu-spring:'), '--menu-spring token must stay defined for drawers');
    assert.ok(
      /drawer-reveal\s+200ms\s+var\(--menu-spring\)/.test(stylesCss),
      '.row-drawer/.tl-drawer must keep using --menu-spring'
    );

    // 4. Single-stream monotonic convergence helper present in app.js
    assert.ok(appJs.includes('function pickCanonicalRunId('), 'app.js must define pickCanonicalRunId');

    // 5. Zero dead dropdown tokens across all production sources and compiled bundle
    const forbiddenTokens = [
      'sessionBtn',
      'sessionChev',
      'sessionMenu',
      'session-picker',
      'session-btn',
      'session-chev',
      'session-menu',
      'session-opt',
      'menu-pop',
      'closeSessionMenu',
      'manualRunPick',
      'menuOpen',
      'data-switch-run',
      'aria-haspopup',
    ];
    const prodFiles = [
      ['ui/shell.html', shellHtml],
      ['ui/styles.css', stylesCss],
      ['ui/app.js', appJs],
      ['ui/graph.js', graphJs],
      ['ui/bridge_entry.mjs', bridgeMjs],
      ['mcp/foxswarm_app_server.mjs', mcpMjs],
      [`sidecars/${sidecarName}/main.mjs`, sidecarMjs],
      ['shared/backend_core.mjs', backendMjs],
      ['ui/foxswarm.html', bundleHtml],
    ];
    for (const [label, content] of prodFiles) {
      for (const tok of forbiddenTokens) {
        assert.ok(!content.includes(tok), `${label} must not contain obsolete dropdown token "${tok}"`);
      }
      assert.ok(!/[\u2013\u2014]/.test(content), `${label} must contain zero em-dash or en-dash`);
    }
    assert.ok(!/[\u2013\u2014]/.test(testSelf), 'tests/backend_core.test.mjs must contain zero em-dash or en-dash');

    // 6. Exact 34 mascot assets (23 WebP + 11 WebM) & assets/logo.svg preserved
    const mascotFiles = readdirSync(join(pluginRoot, 'assets', 'mascots'));
    const webpCount = mascotFiles.filter((f) => f.endsWith('.webp')).length;
    const webmCount = mascotFiles.filter((f) => f.endsWith('.webm')).length;
    assert.equal(mascotFiles.length, 34, `expected 34 mascot files, found ${mascotFiles.length}`);
    assert.equal(webpCount, 23, `expected 23 WebP sprites, found ${webpCount}`);
    assert.equal(webmCount, 11, `expected 11 WebM videos, found ${webmCount}`);
    assert.ok(logoSvg.includes('<svg') && logoSvg.includes('</svg>'), 'assets/logo.svg must remain valid SVG');
  });
});

describe('FoxSwarm v1.0 - rebrand, portability, overlaid requests, cancellation & real Jury sub-scores', () => {
  it('(a) enforces 100% English FoxSwarm UI invariants, zero personal paths/names, portable node/bun, and zero long dashes', () => {
    const pluginJson = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    const sidecarJson = JSON.parse(readFileSync(sidecarJsonPath, 'utf8'));
    const mcpConfig = JSON.parse(readFileSync(join(pluginRoot, 'mcp_config.json'), 'utf8'));
    const mcpMjs = readFileSync(join(pluginRoot, 'mcp', 'foxswarm_app_server.mjs'), 'utf8');
    const backendMjs = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const buildMjs = readFileSync(join(pluginRoot, 'ui', 'build_ui.mjs'), 'utf8');
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const bridgeMjs = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const sidecarMjs = readFileSync(sidecarMainPath, 'utf8');
    const bundleRaw = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');
    const bundleCode = bundleRaw.replace(/data:(?:image|video)\/[^"']+;base64,[A-Za-z0-9+/=]+/g, 'data:MEDIA_STRIPPED');

    // Coherent FoxSwarm plugin, MCP, and display branding
    assert.equal(pluginJson.name, 'foxswarm');
    assert.equal(pluginJson.displayName, 'FoxSwarm');
    assert.equal(pluginJson.logo, 'assets/logo.svg');
    assert.equal(sidecarJson.command, 'node');
    assert.equal(sidecarJson.display_name, 'FoxSwarm');
    assert.equal(sidecarJson.ui_config.display_name, 'FoxSwarm');
    assert.equal(sidecarJson.ui_config.views[0].title, 'FoxSwarm');
    assert.equal(mcpConfig.mcpServers.foxswarm.command, 'node');
    assert.ok(mcpMjs.includes("name: 'open_foxswarm'") && mcpMjs.includes("title: 'FoxSwarm'"));
    assert.ok(mcpMjs.includes("name: 'foxswarm_list_runs'") && mcpMjs.includes("name: 'foxswarm_get_run'"));

    // 100% crisp English FoxSwarm UI markers (without redundant Automatic backups or Team directory cards)
    assert.ok(shellHtml.includes('<html lang="en">'));
    assert.ok(shellHtml.includes('<title>FoxSwarm</title>'));
    for (const label of ['Overview', 'Members', 'Graph', 'Jury', 'Steps', 'Network', 'Handoff', 'Revision loop', 'Active', 'Live']) {
      assert.ok(shellHtml.includes(label), `shell.html must contain "${label}"`);
    }
    for (const label of ['Output quality', 'Engineering', 'Design', 'Polish', 'Open chat', 'Cancelled']) {
      assert.ok(appJs.includes(label), `app.js must contain "${label}"`);
    }
    assert.equal(appJs.includes('+ Follow-up:'), false, 'GOAL card must not render noisy + Follow-up: chat lines');
    assert.equal(appJs.includes('goal-queue'), false, 'GOAL card must not emit .goal-queue markup');
    assert.equal(shellHtml.includes('id="backupCard"'), false, 'Automatic backups card must stay backend-only');
    assert.equal(appJs.includes('Automatic backups'), false, 'Automatic backups list must not render in Jury UI');
    assert.equal(appJs.includes('Team directory'), false, 'Redundant Team directory button must not render in Overview');
    assert.ok(!appJs.includes('>Validated<') && !appJs.includes("'Validated'"), 'Jury Option A must have ZERO Validated pill');
    for (const lane of ["label: 'Prep'", "label: 'Tracks'", "label: 'Champion'", "label: 'Jury'"]) {
      assert.ok(graphJs.includes(lane), `graph.js must define ${lane}`);
    }

    // Zero hardcoded user path / personal name / long dash / Run: prefix anywhere in plugin
    const filesToScan = [
      ['plugin.json', readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')],
      ['sidecar.json', readFileSync(sidecarJsonPath, 'utf8')],
      ['mcp_config.json', readFileSync(join(pluginRoot, 'mcp_config.json'), 'utf8')],
      ['mcp/foxswarm_app_server.mjs', mcpMjs],
      ['shared/backend_core.mjs', backendMjs],
      ['ui/build_ui.mjs', buildMjs],
      ['ui/shell.html', shellHtml],
      ['ui/styles.css', stylesCss],
      ['ui/app.js', appJs],
      ['ui/graph.js', graphJs],
      ['ui/bridge_entry.mjs', bridgeMjs],
      [`sidecars/${sidecarName}/main.mjs`, sidecarMjs],
      ['ui/foxswarm.html (stripped)', bundleCode],
    ];
    const forbiddenUserToken = ['f', 'y', 'a', 'n', 'i'].join('');
    const forbiddenPersonName = ['Y', 'a', 'n', 'i', 's'].join('');
    const forbiddenPrefixFr = ['Ex', '\u00e9', 'cute : '].join('');
    for (const [label, txt] of filesToScan) {
      assert.ok(!new RegExp(forbiddenUserToken, 'i').test(txt), `${label} must contain zero hardcoded user paths`);
      assert.ok(!new RegExp(`\\b${forbiddenPersonName}\\b`, 'i').test(txt), `${label} must contain zero personal name`);
      assert.ok(!txt.includes('79a5f96e-7e2d-4e4e-a6a8-30e4021c2510'), `${label} must contain zero hardcoded brain UUID`);
      assert.ok(!/[\u2013\u2014]/.test(txt), `${label} must contain zero em-dash or en-dash`);
      assert.ok(!txt.includes(forbiddenPrefixFr), `${label} must not contain French Run prefix`);
      assert.ok(!txt.includes("'Run : '") && !txt.includes('"Run : "'), `${label} must not prepend "Run : "`);
    }

    // run_command toolSummary stays clean English without "Run : " prefix
    const cmdRes = core.translateToolCall('run_command', {
      CommandLine: 'node build.mjs',
      toolSummary: 'Build offline FoxSwarm bundle',
    });
    assert.equal(cmdRes.text, 'Build offline FoxSwarm bundle');
  });

  it('(b) preserves active incomplete update_steps on overlaid/queued USER_INPUT and stacks queued_requests live', () => {
    const convId = 'bbbb1111-2222-3333-4444-555566667777';
    const baseMs = Date.now() - 25000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();
    const initialSteps = JSON.stringify([
      { title: 'Audit current layout', status: 'done' },
      { title: 'Implement Goal queue', status: 'in_progress' },
      { title: 'Run headless Playwright QA', status: 'pending' },
    ]);

    // Turn 1 with active incomplete steps + overlaid mid-turn USER_INPUT
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Upgrade FoxSwarm UI</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(3),
        tool_calls: [
          { name: 'update_focus', args: { focus: '"Wiring queued request preservation"' } },
          { name: 'update_steps', args: { steps: initialSteps } },
        ],
      },
      { step_index: 3, type: 'GENERIC', created_at: iso(4), content: 'OK' },
      {
        step_index: 4,
        type: 'USER_INPUT',
        created_at: iso(8),
        content: '<USER_REQUEST>Also keep light theme contrast razor sharp</USER_REQUEST>',
      },
      {
        step_index: 5,
        type: 'USER_INPUT',
        created_at: iso(11),
        content: '<USER_REQUEST>And verify 300px pane width</USER_REQUEST>',
      },
    ]);

    const snapOverlaid = core.buildLiveConversationSnapshot(convId);
    assert.equal(snapOverlaid.status, 'running');
    assert.equal(snapOverlaid.goal_card.title, 'Upgrade FoxSwarm UI', 'primary goal title must stay intact');
    assert.equal(snapOverlaid.tasks.length, 3, 'active incomplete update_steps must NOT be wiped on mid-turn USER_INPUT');
    assert.equal(snapOverlaid.tasks[0].status, 'done');
    assert.equal(snapOverlaid.tasks[1].status, 'in_progress');
    assert.equal(snapOverlaid.tasks[2].status, 'pending');
    assert.deepEqual(snapOverlaid.goal_card.queued_requests, [
      'Also keep light theme contrast razor sharp',
      'And verify 300px pane width',
    ]);

    // New update_steps replaces the checklist cleanly while retaining queued_requests during the turn
    const updatedSteps = JSON.stringify([
      { title: 'Audit current layout', status: 'done' },
      { title: 'Implement Goal queue', status: 'done' },
      { title: 'Verify light theme & 300px pane', status: 'in_progress' },
    ]);
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Upgrade FoxSwarm UI</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(3), tool_calls: [{ name: 'update_steps', args: { steps: initialSteps } }] },
      { step_index: 3, type: 'GENERIC', created_at: iso(4), content: 'OK' },
      { step_index: 4, type: 'USER_INPUT', created_at: iso(8), content: '<USER_REQUEST>Also keep light theme contrast razor sharp</USER_REQUEST>' },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: iso(12), tool_calls: [{ name: 'update_steps', args: { steps: updatedSteps } }] },
    ]);
    const snapReplaced = core.buildLiveConversationSnapshot(convId);
    assert.equal(snapReplaced.tasks.length, 3);
    assert.equal(snapReplaced.tasks[2].title, 'Verify light theme & 300px pane');
    assert.equal(snapReplaced.tasks[2].status, 'in_progress');
    assert.deepEqual(snapReplaced.goal_card.queued_requests, ['Also keep light theme contrast razor sharp']);
    assert.notEqual(snapReplaced.etag, snapOverlaid.etag);

    // Once ALL previous steps are done and a brand-new turn begins, stale tasks & queue clear cleanly
    const allDoneSteps = JSON.stringify([
      { title: 'Audit current layout', status: 'done' },
      { title: 'Implement Goal queue', status: 'done' },
    ]);
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Upgrade FoxSwarm UI</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(3), tool_calls: [{ name: 'update_steps', args: { steps: allDoneSteps } }] },
      { step_index: 3, type: 'GENERIC', created_at: iso(4), content: 'OK' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(6), content: 'All done.' },
      { step_index: 5, type: 'USER_INPUT', created_at: iso(15), content: '<USER_REQUEST>Start a brand new task</USER_REQUEST>' },
    ]);
    const snapNewTurn = core.buildLiveConversationSnapshot(convId);
    assert.equal(snapNewTurn.goal_card.title, 'Start a brand new task');
    assert.equal(snapNewTurn.tasks.length, 0, 'completed tasks must clear when a brand-new turn begins');
    assert.deepEqual(snapNewTurn.goal_card.queued_requests, []);

    // Running tournament also surfaces overlaid parent USER_INPUT in goal_card.queued_requests via overlayLiveParentChat
    const tourConvId = 'bbbb2222-3333-4444-5555-666677778888';
    const tourRunId = '20261217_001000_running_overlay_queue_test';
    const tourDir = join(fakeRunsDir, tourRunId);
    mkdirSync(tourDir, { recursive: true });
    writeFileSync(
      join(tourDir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: tourConvId, raw_task: 'Build dashboard', active_studios: ['apps_web_ui'] } },
        { ts: iso(2), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'V1 · Architecture' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    writeTranscript(tourConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'Build dashboard' },
      { step_index: 2, type: 'USER_INPUT', created_at: iso(10), content: 'Add keyboard shortcuts too' },
    ]);
    const tourSnap = core.getRunSnapshot(tourRunId);
    assert.equal(tourSnap.status, 'running');
    assert.deepEqual(tourSnap.goal_card.queued_requests, ['Add keyboard shortcuts too']);
    assert.ok(tourSnap.agents.some((a) => a.id === 's2_c1' && a.status === 'running'), 'running tournament agent must remain intact');
  });

  it('(b2) resets stale unclosed update_steps/workflowGoalTitle after clean turn end, tracks active background tasks, ignores single-task cancels, and keeps git toolSummary', () => {
    const convId = 'bbbb3333-4444-5555-6666-777788889999';
    const baseMs = Date.now() - 40000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();
    const unclosedSteps = JSON.stringify([
      { title: 'Audit switches', status: 'done' },
      { title: 'Open PR and sync', status: 'in_progress' },
      { title: 'Share summary', status: 'pending' },
    ]);

    // (1) Unclosed update_steps + workflowGoalTitle after turn ended cleanly with zero background tasks MUST reset on next USER_INPUT
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Make auto mode default</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(2),
        tool_calls: [
          { name: 'update_steps', args: { steps: unclosedSteps } },
          { name: 'update_focus', args: { focus: '"Opening PR for auto mode"' } },
          { name: 'run_workflow', args: { Description: '"FoxSwarm: Stale auto mode audit"' } },
        ],
      },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: iso(3), content: `Created At: ${iso(3)}\nTool is running as a background task with task id: ${convId}/task-3\nTask Description: FoxSwarm: Stale auto mode audit` },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(10), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(10)} sender=${convId}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-3" finished with result:\nOK\n</SYSTEM_MESSAGE>` },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: iso(12), content: 'All merged and done.', tool_calls: [] },
      { step_index: 6, type: 'USER_INPUT', created_at: iso(18), content: '<USER_REQUEST>Merge the PR and check status</USER_REQUEST>' },
    ]);
    const resetSnap = core.buildLiveConversationSnapshot(convId);
    assert.equal(resetSnap.goal_card.title, 'Merge the PR and check status', 'stale workflowGoalTitle must clear once prior turn ended with zero active tasks');
    assert.equal(resetSnap.tasks.length, 0, 'unclosed update_steps from completed turn must clear on next USER_INPUT');
    assert.deepEqual(resetSnap.goal_card.queued_requests, []);
    assert.equal(resetSnap.status, 'running');

    // (2) Unclosed update_steps WITH an active background task stays preserved even after a zero-tool_calls PLANNER_RESPONSE
    const bgSteps = [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Run full audit</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(2),
        tool_calls: [
          { name: 'update_steps', args: { steps: unclosedSteps } },
          { name: 'run_workflow', args: { Description: '"FoxSwarm: Active background audit"' } },
        ],
      },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: iso(3), content: `Created At: ${iso(3)}\nTool is running as a background task with task id: ${convId}/task-30\nTask Description: FoxSwarm: Active background audit` },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(5), content: 'Working in background.', tool_calls: [] },
      { step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(8), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(8)} sender=${convId}/task-30 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 30s: audit\n</SYSTEM_MESSAGE>` },
      { step_index: 6, type: 'USER_INPUT', created_at: iso(10), content: '<USER_REQUEST>Also check narrow panes</USER_REQUEST>' },
    ];
    const bgTel = core.extractLiveTranscriptTelemetry(bgSteps, { convId, isRunning: true });
    assert.equal(bgTel.workflowGoalTitle, 'Active background audit', 'active background task must preserve workflowGoalTitle');
    assert.equal(bgTel.rawUpdateSteps.length, 3, 'active background task must preserve unclosed update_steps');
    assert.deepEqual(bgTel.queuedRequests, ['Also check narrow panes']);

    // Once matching finished / failed / terminated / manage_task cancel arrives and turn ended, next USER_INPUT resets cleanly
    for (const endStep of [
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(15), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(15)} sender=${convId}/task-30 content=Task id "${convId}/task-30" finished with result:\nOK\n</SYSTEM_MESSAGE>` },
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(15), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(15)} sender=${convId}/task-30 content=Task id "${convId}/task-30" failed with result:\nErr\n</SYSTEM_MESSAGE>` },
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(15), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(15)} sender=${convId}/task-30 content=Task id "${convId}/task-30" terminated\n</SYSTEM_MESSAGE>` },
      { step_index: 7, type: 'GENERIC', status: 'DONE', created_at: iso(15), content: `Created At: ${iso(15)}\nCompleted At: ${iso(15)}\nTask "${convId}/task-30" cancelled.` },
      { step_index: 7, type: 'GENERIC', status: 'DONE', created_at: iso(15), content: `Created At: ${iso(15)}\nCompleted At: ${iso(15)}\nTask "${convId}/task-30" is not running (status: DONE)` },
    ]) {
      const afterEnd = core.extractLiveTranscriptTelemetry(
        [
          ...bgSteps,
          endStep,
          { step_index: 8, type: 'PLANNER_RESPONSE', created_at: iso(16), content: 'Task ended.', tool_calls: [] },
          { step_index: 9, type: 'USER_INPUT', created_at: iso(20), content: '<USER_REQUEST>Fresh unrelated follow-up</USER_REQUEST>' },
        ],
        { convId, isRunning: false }
      );
      assert.equal(afterEnd.workflowGoalTitle, '', `workflowGoalTitle must reset after ${endStep.type}`);
      assert.equal(afterEnd.rawUpdateSteps, null, `rawUpdateSteps must reset after ${endStep.type}`);
      assert.deepEqual(afterEnd.queuedRequests, []);
      assert.equal(afterEnd.primaryUserTitle, 'Fresh unrelated follow-up');
      assert.equal(afterEnd.isCancelled, false);
    }

    // One-shot schedule Timer task clears on sender notification instead of pinning stale steps
    const timerTel = core.extractLiveTranscriptTelemetry([
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Watch CI timer</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), tool_calls: [{ name: 'update_steps', args: { steps: unclosedSteps } }] },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: iso(2), content: `Created At: ${iso(2)}\nTool is running as a background task with task id: ${convId}/task-41\nTask Description: Timer: 30s, Prompt: Check CI` },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(5), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(5)} sender=${convId}/task-41 priority=MESSAGE_PRIORITY_HIGH content=Check CI\n</SYSTEM_MESSAGE>` },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: iso(6), content: 'CI is green.', tool_calls: [] },
      { step_index: 6, type: 'USER_INPUT', created_at: iso(9), content: '<USER_REQUEST>Next task after timer</USER_REQUEST>' },
    ], { convId, isRunning: false });
    assert.equal(timerTel.rawUpdateSteps, null, 'fired one-shot timer must not pin stale update_steps');
    assert.equal(timerTel.primaryUserTitle, 'Next task after timer');

    // (3) Single-task cancel SYSTEM_MESSAGE must NOT flip whole-conversation isCancelled, while DONE echo text must NOT add phantom tasks or cancel
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Inspect live freeze</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node inspect.mjs', toolSummary: 'Inspect logs' } }] },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: iso(2), content: `Created At: ${iso(2)}\nTool is running as a background task with task id: ${convId}/task-55\nTask Description: node inspect.mjs` },
      { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: iso(4), content: `Created At: ${iso(4)}\nCompleted At: ${iso(4)}\nTask "${convId}/task-55" cancelled.` },
      { step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(4), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(4)} sender=${convId}/task-55 priority=MESSAGE_PRIORITY_LOW content=Task id "${convId}/task-55" was canceled with result:\nTool execution was canceled\nLog: file:///tmp/task-55.log\n</SYSTEM_MESSAGE>` },
      { step_index: 6, type: 'GENERIC', status: 'DONE', created_at: iso(5), content: `Created At: ${iso(5)}\nCompleted At: ${iso(5)}\nShowing lines 1-10 of 10\n1: // GOAL_CANCELLED comment\n2: Tool is running as a background task with task id: ${convId}/task-phantom` },
      { step_index: 7, type: 'PLANNER_RESPONSE', created_at: iso(6), content: 'Diagnostic task stopped cleanly.', tool_calls: [] },
    ]);
    const singleCancelSnap = core.buildLiveConversationSnapshot(convId);
    assert.notEqual(singleCancelSnap.status, 'cancelled', 'killing one background task or reading GOAL_CANCELLED comment must not cancel the conversation');
    const afterSingleCancel = core.extractLiveTranscriptTelemetry([
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Inspect live freeze</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), tool_calls: [{ name: 'update_steps', args: { steps: unclosedSteps } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: iso(5), content: `Created At: ${iso(5)}\nCompleted At: ${iso(5)}\nCommand exited with code 0.\nCommand output:\nTool is running as a background task with task id: ${convId}/task-echo` },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(6), content: 'Done.', tool_calls: [] },
      { step_index: 5, type: 'USER_INPUT', created_at: iso(9), content: '<USER_REQUEST>Start fresh after echo</USER_REQUEST>' },
    ], { convId, isRunning: false });
    assert.equal(afterSingleCancel.rawUpdateSteps, null, 'DONE command output echo must not register a phantom active background task');

    // detectParentTranscriptCancellation ignores unrelated single-task kill while still cancelling when the tracked workflow task is killed
    const parConv = 'bbbb4444-5555-6666-7777-888899990000';
    const parRunId = '20261219_120000_single_task_cancel_guard';
    writeTranscript(parConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'Run FoxSwarm' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), tool_calls: [{ name: 'run_workflow', args: { ScriptPath: 'foxswarm/run.py', Description: 'FoxSwarm' } }] },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: iso(2), content: `Tool is running as a background task with task id: ${parConv}/task-10` },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(5), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(5)} sender=${parConv}/task-99 content=Task id "${parConv}/task-99" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>` },
    ]);
    assert.equal(core.detectParentTranscriptCancellation(parConv, parRunId, baseMs).cancelled, false, 'unrelated killed helper task must not cancel running tournament');
    // Distinct conversation id: the stat-key cache (mtime+size) could collide on Windows after two same-size rewrites of one file.
    const parConvKill = 'bbbb4444-5555-6666-7777-888899990001';
    writeTranscript(parConvKill, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'Run FoxSwarm' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), tool_calls: [{ name: 'run_workflow', args: { ScriptPath: 'foxswarm/run.py', Description: 'FoxSwarm' } }] },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', created_at: iso(2), content: `Tool is running as a background task with task id: ${parConvKill}/task-10` },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(5), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(5)} sender=${parConvKill}/task-10 content=Task id "${parConvKill}/task-10" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>` },
    ]);
    assert.equal(core.detectParentTranscriptCancellation(parConvKill, parRunId, baseMs).cancelled, true, 'killing the tracked workflow task must still cancel the tournament');

    // (4) run_command git toolSummary precedence without breaking fallback or test detection
    const gitSummary = core.translateToolCall('run_command', {
      CommandLine: 'gh pr merge 33 --squash && git checkout main && git pull',
      toolSummary: 'Merge PR #33, delete branch, and pull main',
    });
    assert.equal(gitSummary.category, 'git');
    assert.equal(gitSummary.icon, 'git-branch');
    assert.equal(gitSummary.text, 'Merge PR #33, delete branch, and pull main');

    const gitFallback = core.translateToolCall('run_command', {
      CommandLine: 'git status',
    });
    assert.equal(gitFallback.category, 'git');
    assert.equal(gitFallback.text, 'Checking Git status and checkpoint');

    const gitLong = core.translateToolCall('run_command', {
      CommandLine: 'git diff --stat',
      toolSummary: `Inspect ${String.fromCharCode(8212)} very long git diff summary that definitely exceeds seventy eight characters in length`,
    });
    assert.equal(gitLong.category, 'git');
    assert.equal(gitLong.text.length, 78);
    assert.ok(!/[\u2013\u2014]/.test(gitLong.text));

    const testCmd = core.translateToolCall('run_command', {
      CommandLine: 'node --test tests/backend_core.test.mjs && git status',
      toolSummary: 'Run suite',
    });
    assert.equal(testCmd.category, 'test');
    assert.equal(testCmd.text, 'Running automated test suite');
  });

  it('(c) detects cancellation from both run artifacts and parent transcript, sleeping running agents while preserving completed chats', () => {
    const baseMs = Date.now() - 30000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();
    const doneConv = 'cccc1111-2222-3333-4444-555566667771';
    writeTranscript(doneConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(1), content: 'Analyze architecture' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(5), content: 'Architecture spec complete.' },
    ]);

    // Source 1: live_events.jsonl run_finished { status: 'cancelled' }
    const artRunId = '20261217_001100_cancel_artifact_test';
    const artDir = join(fakeRunsDir, artRunId);
    mkdirSync(artDir, { recursive: true });
    writeFileSync(
      join(artDir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { raw_task: 'Artifact cancel test', active_studios: ['code_strategy'] } },
        { ts: iso(2), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Creative Director' } },
        { ts: iso(5), type: 'agent_finished', data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Creative Director', ok: true, conversation_id: doneConv, summary_fr: 'Director finished cleanly.' } },
        { ts: iso(6), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'V1 · Backend Track' } },
        { ts: iso(9), type: 'run_finished', data: { status: 'cancelled' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const artSnap = core.getRunSnapshot(artRunId);
    assert.equal(artSnap.status, 'cancelled');
    assert.equal(artSnap.live_bar.active_agents_count, 0);
    assert.ok(!artSnap.agents.some((a) => a.status === 'running'), 'no agent may stay running after cancel');
    assert.ok(!artSnap.agents.some((a) => a.is_planned), 'planned placeholders must be omitted on cancel');
    const parked1 = artSnap.agents.find((a) => a.id === 's2_c1');
    assert.equal(parked1.status, 'paused');
    assert.equal(parked1.live_action_fr, '');
    const kept1 = artSnap.agents.find((a) => a.id === 's1_dir');
    assert.equal(kept1.status, 'done');
    assert.equal(kept1.conversation_id, doneConv);

    // Source 2: parent transcript Tool execution was canceled on matching run_workflow
    const parentConv = 'cccc2222-3333-4444-5555-666677778882';
    const parRunId = '20261217_001200_cancel_parent_test';
    const parDir = join(fakeRunsDir, parRunId);
    mkdirSync(parDir, { recursive: true });
    writeFileSync(
      join(parDir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: parentConv, raw_task: 'Parent transcript cancel test', active_studios: ['apps_web_ui'] } },
        { ts: iso(2), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Creative Director' } },
        { ts: iso(4), type: 'agent_finished', data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Creative Director', ok: true, conversation_id: doneConv } },
        { ts: iso(5), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'V1 · Design Track' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    // First verify conversational mention of "Tool execution was canceled" in USER_INPUT / PLANNER_RESPONSE does NOT false-trigger!
    writeTranscript(parentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'Handle Tool execution was canceled cleanly' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), content: 'Checking GOAL_CANCELLED logic', tool_calls: [{ name: 'run_workflow', args: { ScriptPath: 'foxswarm/run.py', Description: 'FoxSwarm' } }] },
    ]);
    assert.equal(core.getRunSnapshot(parRunId).status, 'running', 'prose mention must not false-trigger cancellation');

    // Now write actual GENERIC cancellation response
    writeTranscript(parentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'Run FoxSwarm' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1), tool_calls: [{ name: 'run_workflow', args: { ScriptPath: 'foxswarm/run.py', Description: 'FoxSwarm' } }] },
      { step_index: 3, type: 'GENERIC', created_at: iso(10), status: 'ERROR', content: 'Tool execution was canceled' },
    ]);
    const parSnap = core.getRunSnapshot(parRunId);
    assert.equal(parSnap.status, 'cancelled');
    assert.equal(parSnap.live_bar.active_agents_count, 0);
    assert.equal(parSnap.agents.find((a) => a.id === 's2_c1').status, 'paused');
    assert.equal(parSnap.agents.find((a) => a.id === 's1_dir').conversation_id, doneConv);

    const listed = core.listRuns();
    assert.equal(listed.find((r) => r.run_id === artRunId)?.status, 'cancelled');
    assert.equal(listed.find((r) => r.run_id === parRunId)?.status, 'cancelled');
  });

  it('(d) averages real score_engineering, score_design, score_polish Jury sub-scores and degrades gracefully on legacy verdicts', () => {
    const multiJudge = [
      { judge: 'R2 · Technical & Proof Judge', score: 96, score_engineering: 98, score_design: 92, score_polish: 94, blocking_issues: [] },
      { judge: "R2 · World Benchmark & Devil's Advocate", score: 92, score_engineering: 92, score_design: 96, score_polish: 90, blocking_issues: [] },
    ];
    const realPillars = core.computeJuryPillars(multiJudge, null, 92);
    assert.deepEqual(realPillars, [
      { key: 'engineering', label: 'Engineering', score: 95 },
      { key: 'design', label: 'Design', score: 94 },
      { key: 'polish', label: 'Polish', score: 92 },
    ]);

    // Partial sub-scores: real Engineering + Design, deterministic heuristic fallback for missing Polish
    const partial = [
      { judge: 'R1 · Technical Judge', score: 90, score_engineering: 93, score_design: 87, blocking_issues: ['One blocker'] },
    ];
    const partialPillars = core.computeJuryPillars(partial, null, 90);
    assert.equal(partialPillars[0].score, 93);
    assert.equal(partialPillars[1].score, 87);
    assert.equal(partialPillars[2].score, 86); // 90 - 4 for 1 blocker

    // Legacy run without any sub-score fields still produces deterministic non-null pillars
    const legacy = [
      { judge: 'R1 · Juge Technique & Preuves', score: 94, blocking_issues: [], verdict_fr: 'Tests verts.', points_forts_fr: ['Zero bug'] },
      { judge: 'R1 · Benchmark Mondial', score: 90, blocking_issues: [], verdict_fr: 'Contraste propre.' },
    ];
    const legacyPillars = core.computeJuryPillars(legacy, null, 90);
    assert.equal(legacyPillars[0].label, 'Engineering');
    assert.equal(legacyPillars[0].score, 94);
    assert.equal(legacyPillars[1].label, 'Design');
    assert.equal(legacyPillars[1].score, 90);
    assert.equal(legacyPillars[2].label, 'Polish');
    assert.equal(legacyPillars[2].score, 92);

    // Demo snapshot exposes real sub-scores + English verdict_summary + strengths
    const demo = core.buildDemoRunSnapshot(40);
    assert.ok(demo.verdicts.every((v) => typeof v.score_engineering === 'number' && typeof v.score_design === 'number' && typeof v.score_polish === 'number'));
    assert.ok(demo.verdicts.every((v) => typeof v.verdict_summary === 'string' && v.verdict_summary.length > 10));
    assert.ok(demo.verdicts.every((v) => Array.isArray(v.strengths) && v.strengths.length > 0));
  });
});

describe('FoxSwarm Lot P0 - followup_injected steering, Jury parity & large-swarm invariants', () => {
  it('surfaces followup_injected as User Steering board posts without breaking + Follow-up: GOAL stacking', () => {
    const parentConv = 'dddd1111-2222-3333-4444-555566667777';
    const runId = '20261217_005800_p0_steering_board_test';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const baseMs = Date.now() - 20000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    writeTranscript(parentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: '<USER_REQUEST>Build FoxSwarm P0</USER_REQUEST>' },
      { step_index: 2, type: 'USER_INPUT', created_at: iso(9), content: '<USER_REQUEST>Keep small runs identical</USER_REQUEST>' },
    ]);

    const evFile = join(runDir, 'live_events.jsonl');
    const events = [
      {
        ts: iso(0),
        type: 'run_started',
        data: { parent_conversation_id: parentConv, raw_task: 'Build FoxSwarm P0', active_studios: ['apps_web_ui'] },
      },
      {
        ts: iso(3),
        type: 'agent_started',
        data: { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Synthesizer (Champion v1)' },
      },
      {
        ts: iso(10),
        type: 'followup_injected',
        data: {
          stage_id: 'stage_2_synth',
          messages: [`Keep small runs identical ${String.fromCharCode(8212)} zero extra clutter`],
          author_role: 'User',
        },
      },
    ];
    writeFileSync(evFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const snap1 = core.getRunSnapshot(runId);
    assert.ok(snap1);
    const steerPosts = snap1.board_posts.filter((p) => p.kind === 'steering');
    assert.equal(steerPosts.length, 1);
    assert.equal(steerPosts[0].author_role, 'User');
    assert.equal(steerPosts[0].author_id, 'user_steering');
    assert.ok(steerPosts[0].mentions.includes('@champion'));
    assert.ok(!/[\u2013\u2014]/.test(steerPosts[0].body_fr), 'steering post must contain zero long dashes');
    assert.deepEqual(
      snap1.board_posts.map((p) => p.seq),
      snap1.board_posts.map((_, i) => i + 1)
    );
    assert.deepEqual(snap1.goal_card.queued_requests, ['Keep small runs identical'], '+ Follow-up: GOAL stacking must remain intact');

    // Second mid-run steering event before Improver invalidates ETag & routes to @champion + @jury
    events.push({
      ts: iso(14),
      type: 'followup_injected',
      data: {
        stage_id: 'stage_3_r1_improve',
        messages: ['Double check dark contrast at 420px'],
      },
    });
    writeFileSync(evFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const snap2 = core.getRunSnapshot(runId);
    const steer2 = snap2.board_posts.filter((p) => p.kind === 'steering');
    assert.equal(steer2.length, 2);
    assert.ok(steer2[1].mentions.includes('@champion') && steer2[1].mentions.includes('@jury'));
    assert.notEqual(snap2.etag, snap1.etag);
  });

  it('enforces Lot P0 UI & compiled bundle invariants (Groups lane, cluster drawer, Jury parity, Steering label)', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');

    assert.ok(appJs.includes("steering: 'Steering'"), 'BOARD_KIND_LABEL must map steering -> Steering');
    assert.ok(appJs.includes('function verdictTone('), 'app.js must define canonical verdictTone()');
    assert.ok(appJs.includes('rawScore - sc >= 4'), 'app.js must gate Score note on >= 4 pt delta');
    assert.ok(appJs.includes('others.length >= 10'), 'Overview large-swarm mode must strictly gate at >= 10');
    assert.ok(graphJs.includes("id: 'groups'") && graphJs.includes("label: 'Groups'"), 'graph.js must define Groups lane');
    assert.ok(graphJs.includes('data-g-cluster'), 'graph.js must wire clickable cluster nodes');
    assert.ok(graphJs.includes('renderClusterCard'), 'graph.js must render shared cluster peek drawer');
    assert.ok(!/transition\s*:\s*all\b/i.test(stylesCss), 'styles.css must contain zero transition: all');
    assert.ok(bundleHtml.includes('data-g-cluster') && bundleHtml.includes('wave-acc-head'), 'compiled bundle must reflect Lot P0 build');
  });

  it('implements Jury Option A pending state for new continuous-chat runs and zero-flicker in-place row patching', () => {
    const chatConv = 'eeee1111-2222-3333-4444-555566667777';
    const baseMs = Date.now() - 180000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    const oldRun = '20261217_010000_prev_scored_run';
    const oldDir = join(fakeRunsDir, oldRun);
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(
      join(oldDir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Previous run', active_studios: ['apps_web_ui'], target_score: 93 } },
        {
          ts: iso(20),
          type: 'round_judged',
          data: {
            round: 1,
            min_score: 90,
            avg_score: 90,
            verdicts: [{ judge: 'R1 · Full Jury Judge', score: 90, blocking_issues: [], verdict: 'APPROVE' }],
          },
        },
        { ts: iso(25), type: 'run_finished', data: { best_min_score: 90 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const activeRun = '20261217_011500_new_running_run';
    const activeDir = join(fakeRunsDir, activeRun);
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(
      join(activeDir, 'live_events.jsonl'),
      [
        { ts: iso(100), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'New active run', active_studios: ['apps_web_ui'], target_score: 93 } },
        { ts: iso(105), type: 'agent_started', data: { agent_key: 's2_champ', stage_id: 'stage_2_synth', role: 'Lead Synthesizer (Champion v1)' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const pendingSnap = core.getRunSnapshot(`chat_${chatConv}`);
    assert.ok(pendingSnap);
    assert.equal(pendingSnap.status, 'running');
    assert.equal(pendingSnap.jury_pending_new_run, true, 'must mark Jury pending while new run has not been judged');
    assert.equal(pendingSnap.best_min_score, null, 'must clear stale score while new run is running');
    assert.equal(pendingSnap.previous_jury_score, 90, 'must expose discreet Last: 90/100 reference');
    assert.deepEqual(pendingSnap.verdicts, [], 'must NOT show stale previous-run judge verdicts');
    assert.equal(pendingSnap.experiment_log.length, 1, 'must preserve historical rounds for Automatic backups');
    assert.equal(pendingSnap.experiment_log[0].min_score, 90);

    // Static guard for surgical anti-flicker DOM patching + Jury Option A rendering
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');
    assert.ok(appJs.includes('function patchAgentRowsInPlace('), 'app.js must define patchAgentRowsInPlace()');
    assert.ok(appJs.includes('function renderJuryHistoryBubble('), 'v31: app.js renders prior scores inside bottom Previous jury runs bubble');
    assert.equal(appJs.includes('Last: ${prevScore}/100'), false, 'v31: top Output quality header must not render stale Last: XX/100 pill');
    assert.ok(bundleHtml.includes('patchAgentRowsInPlace') && bundleHtml.includes('jury_pending_new_run') && bundleHtml.includes('renderJuryHistoryBubble'), 'bundle must contain anti-flicker, Jury Option A & Jury history bubble');
  });
});

describe('FoxSwarm Lot P1 - continuous-chat scoped current_run_rounds & Graph bundle invariants', () => {
  it('scopes current_run_rounds strictly to the latest launch while keeping cumulative experiment_log for Automatic backups', () => {
    const chatConv = 'f1112222-3333-4444-5555-666677778888';
    const baseMs = Date.now() - 400000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    const makeScoredRun = (runId, startOffset, roundScores) => {
      const dir = join(fakeRunsDir, runId);
      mkdirSync(dir, { recursive: true });
      const evs = [
        {
          ts: iso(startOffset),
          type: 'run_started',
          data: { parent_conversation_id: chatConv, raw_task: `Task ${runId}`, active_studios: ['code_strategy'], target_score: 93 },
        },
      ];
      roundScores.forEach((sc, idx) => {
        evs.push({
          ts: iso(startOffset + 10 + idx * 10),
          type: 'round_judged',
          data: {
            round: idx + 1,
            min_score: sc,
            avg_score: sc,
            decision: 'KEEP',
            verdicts: [{ judge: `R${idx + 1} · Full Jury Judge`, score: sc, blocking_issues: [], verdict: 'APPROVE' }],
          },
        });
      });
      evs.push({ ts: iso(startOffset + 40), type: 'run_finished', data: { best_min_score: roundScores.at(-1) } });
      writeFileSync(join(dir, 'live_events.jsonl'), evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    };

    // 4 runs: 2 + 2 + 1 + 2 = 7 historical rounds, latest launch has 2 rounds
    makeScoredRun('20261217_010100_p1_r1', 0, [84, 93]);
    makeScoredRun('20261217_010200_p1_r2', 60, [86, 94]);
    makeScoredRun('20261217_010300_p1_r3', 120, [95]);
    const latestRunId = '20261217_010400_p1_r4';
    makeScoredRun(latestRunId, 180, [88, 96]);

    const chatSnap = core.getRunSnapshot(`chat_${chatConv}`);
    assert.ok(chatSnap);
    assert.equal(chatSnap.experiment_log.length, 7, 'cumulative experiment_log must stay intact for Automatic backups');
    assert.equal(chatSnap.current_run_rounds, 2, 'current_run_rounds must reflect ONLY the latest run (2, never 7)');
    assert.equal(chatSnap.experiment_log.filter((r) => r.source_run_id === latestRunId).length, 2);

    const singleSnap = core.getRunSnapshot(latestRunId);
    assert.equal(singleSnap.current_run_rounds, 2);

    // 5th active pending run: cumulative stays 7, current_run_rounds resets to 0
    const pendingRunId = '20261217_010500_p1_r5_pending';
    const pendingDir = join(fakeRunsDir, pendingRunId);
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(
      join(pendingDir, 'live_events.jsonl'),
      [
        { ts: iso(260), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Pending 5th launch', active_studios: ['code_strategy'], target_score: 93 } },
        { ts: iso(265), type: 'agent_started', data: { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Synthesizer (Champion v1)' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    const pendingSnap = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(pendingSnap.experiment_log.length, 7);
    assert.equal(pendingSnap.jury_pending_new_run, true);
    assert.equal(pendingSnap.current_run_rounds, 0);
    assert.notEqual(pendingSnap.etag, chatSnap.etag);
  });

  it('resets current_run_rounds to 0 on parentStartsNewJuryCycle and scopes single-round latest runs cleanly', () => {
    const chatConv = 'f2223333-4444-5555-6666-777788889999';
    const baseMs = Date.now() - 180000;
    const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

    for (const [rid, off, sc] of [
      ['20261217_011000_single_r1', 0, 94],
      ['20261217_011100_single_r2', 50, 95],
    ]) {
      const dir = join(fakeRunsDir, rid);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'live_events.jsonl'),
        [
          { ts: iso(off), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: `Run ${rid}`, active_studios: ['apps_web_ui'], target_score: 93 } },
          { ts: iso(off + 15), type: 'round_judged', data: { round: 1, min_score: sc, avg_score: sc, verdicts: [{ judge: 'R1 · Judge', score: sc, blocking_issues: [] }] } },
          { ts: iso(off + 20), type: 'run_finished', data: { best_min_score: sc } },
        ]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n',
        'utf8'
      );
    }

    const baseSnap = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(baseSnap.experiment_log.length, 2);
    assert.equal(baseSnap.current_run_rounds, 1, '1-round latest run must not report 2 rounds or draw a false revision arc');

    // 1. Plain non-/foxswarm follow-up question in parent chat MUST preserve completed Jury verdicts & score!
    const logDir = join(fakeBrainDir, chatConv, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const nowIso1 = new Date(Date.now() - 4000).toISOString();
    const nowIso2 = new Date(Date.now() - 2000).toISOString();
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      [
        { step_index: 1, type: 'USER_INPUT', created_at: nowIso1, content: 'Why did the Jury score 95?' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: nowIso2,
          tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }],
        },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    const qaOverlay = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(qaOverlay.best_min_score, null, 'v31: new user turn clears top Jury score');
    assert.equal(qaOverlay.verdicts.length, 0, 'v31: new user turn clears top Jury verdicts');
    assert.equal(qaOverlay.current_run_jury_done, false);
    assert.equal(qaOverlay.hide_overview_score, true);
    assert.equal(qaOverlay.jury_pending_new_run, false);
    assert.equal(qaOverlay.current_run_rounds, 0);
    assert.equal(qaOverlay.previous_jury_score, 95);
    assert.ok(Array.isArray(qaOverlay.previous_jury_runs) && qaOverlay.previous_jury_runs.length >= 1);
    assert.equal(qaOverlay.previous_jury_runs[0].min_score, 95);
    assert.equal(qaOverlay.previous_jury_runs[0].verdicts.length, 1);

    // 2. Explicit new /foxswarm launch after finished run triggers parentStartsNewJuryCycle -> Option A pending
    const nowIso3 = new Date(Date.now() - 1000).toISOString();
    const nowIso4 = new Date(Date.now() - 500).toISOString();
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      [
        { step_index: 1, type: 'USER_INPUT', created_at: nowIso3, content: '/foxswarm Please refine the footer alignment now' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: nowIso4,
          tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }],
        },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const overlaid = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(overlaid.jury_pending_new_run, true);
    assert.equal(overlaid.previous_jury_score, 95);
    assert.equal(overlaid.verdicts.length, 0);
    assert.equal(overlaid.current_run_rounds, 0);
    assert.equal(overlaid.experiment_log.length, 2);
    assert.notEqual(overlaid.etag, baseSnap.etag);

    // Demo & live snapshots also expose current_run_rounds
    assert.equal(core.getRunSnapshot('demo_live_studio', { demoStep: 40 }).current_run_rounds, 2);
    assert.equal(core.getRunSnapshot('demo_live_studio', { demoStep: 10 }).current_run_rounds, 1);
    assert.equal(core.buildLiveConversationSnapshot(chatConv).current_run_rounds, 0);
  });

  it('enforces Graph currentRunRoundsCount, memoization keys, rebuilt bundle, and zero long dashes', () => {
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const backendJs = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');

    assert.ok(graphJs.includes('function currentRunRoundsCount(snap)'), 'graph.js must define currentRunRoundsCount(snap)');
    const calls = graphJs.match(/currentRunRoundsCount\(snap\)/g) || [];
    assert.ok(calls.length >= 5, `expected >= 5 currentRunRoundsCount(snap) usages, found ${calls.length}`);
    assert.equal(
      /\(\s*snap\??\.experiment_log\s*\|\|\s*\[\]\s*\)\.length/.test(graphJs),
      false,
      'graph.js must not read (snap.experiment_log || []).length directly'
    );
    assert.ok(bundleHtml.includes('currentRunRoundsCount') && bundleHtml.includes('data-rounds='), 'compiled bundle must include scoped revision counter');
    assert.equal(
      /\(\s*snap\??\.experiment_log\s*\|\|\s*\[\]\s*\)\.length/.test(bundleHtml),
      false,
      'compiled bundle must not contain stale direct experiment_log.length reads'
    );
    assert.equal(/[\u2013\u2014]/.test(graphJs), false, 'graph.js must contain zero long dashes');
    assert.equal(/[\u2013\u2014]/.test(backendJs), false, 'backend_core.mjs must contain zero long dashes');
  });

  it('enforces 4-tab Swarm layout (Overview, Members, Graph, Jury), zero ghost planned agents, and progressive Live scrubber', () => {
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bundleHtml = readFileSync(join(pluginRoot, 'ui', 'foxswarm.html'), 'utf8');

    // Exact 4 Swarm-native tabs, zero Board tab
    assert.ok(shellHtml.includes('id="tab-overview"') && shellHtml.includes('id="tab-members"') && shellHtml.includes('id="tab-graph"') && shellHtml.includes('id="tab-jury"'));
    assert.equal(shellHtml.includes('id="tab-board"'), false, 'Option 1 must remove tab-board');
    assert.equal(bundleHtml.includes('id="tab-board"'), false, 'compiled bundle must remove tab-board');
    assert.ok(appJs.includes('function renderMembersTab('), 'app.js must define renderMembersTab()');
    assert.ok(graphJs.includes('const timelineSteps = startedSteps.length > 0 ? startedSteps : allSteps'), 'graph.js must bind Live scrubber to reached steps only');

    // Running tournament emits ZERO fake is_planned Track/Champion/Judge placeholders
    const runId = '20261217_015500_no_ghost_planned_test';
    const dir = join(fakeRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(dir, 'live_events.jsonl'),
      [
        { ts: nowIso, type: 'run_started', data: { raw_task: 'Progressive roster check', active_studios: ['code_strategy'], competitors_requested: 6, judges_count: 2 } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'stage_1_director', role: 'Creative Director (Reframe + Sharpen)' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    const snap = core.getRunSnapshot(runId);
    assert.equal(snap.status, 'running');
    assert.equal(snap.agents.some((a) => a.is_planned), false, 'must emit ZERO fake is_planned ghost agents');
    assert.equal(snap.agents.length, 2, 'only Studio Router + Creative Director should exist until real tracks launch');
  });

  it('matches trailing [ARENA_TAG] after Markdown headers and enforces unified P2 plugin hygiene', () => {
    const runId = '20261217_023000_markdown_trailing_tag';
    const dir = join(fakeRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(dir, 'live_events.jsonl'),
      [
        { ts: nowIso, type: 'run_started', data: { raw_task: 'Markdown brief linking test', active_studios: ['code_strategy'] } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 'stage_2_compete_9', stage_id: 'stage_2_compete', role: 'W1 · Markdown Brief Track' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const subConv = 'a9999999-8888-7777-6666-424242424242';
    const filler = 'Detailed spec bullet.\n'.repeat(650); // > 13 KB before trailing tag
    writeTranscript(subConv, [
      {
        type: 'USER_INPUT',
        created_at: nowIso,
        content: `# Specialist: Markdown Brief Track\n\n## Ownership & Mission\n${filler}\n---\n[ARENA_TAG run=${runId} agent=stage_2_compete_9]`,
      },
    ]);

    const snap = core.getRunSnapshot(runId);
    const ag = snap.agents.find((a) => a.id === 'stage_2_compete_9');
    assert.ok(ag, 'specialist agent must exist in snapshot');
    assert.equal(ag.conversation_id, subConv, 'trailing [ARENA_TAG] past 12 KB must still link deterministically');

    // Trailing ARENA_TAG is cleanly stripped from titles
    const cleanedTitle = core.simplifyGoalTitle('Polish navigation bar\n\n---\n[ARENA_TAG run=r1 agent=a1]');
    assert.equal(cleanedTitle.includes('ARENA_TAG'), false);

    // Unified plugin P2 hygiene assertions
    const pj = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    assert.equal(pj.displayName, 'FoxSwarm');
    assert.equal('disabled' in pj, false, 'plugin.json must not include disabled: true');
    assert.equal(pj.description.includes('Apple and Swarm-inspired'), false);
    assert.equal(pj.description.toLowerCase().includes('visual proofs'), false);

    const sidecarJson = JSON.parse(readFileSync(sidecarJsonPath, 'utf8'));
    assert.equal(sidecarJson.description.includes('Apple and Swarm-inspired'), false);

    const mcpSrc = readFileSync(join(pluginRoot, 'mcp', 'foxswarm_app_server.mjs'), 'utf8');
    assert.equal(mcpSrc.includes('Apple and Swarm-inspired'), false);
    assert.equal(mcpSrc.toLowerCase().includes('visual proofs'), false);

    const skillMd = readFileSync(join(pluginRoot, 'skills', 'foxswarm', 'SKILL.md'), 'utf8');
    assert.ok(skillMd.includes('name: foxswarm'));
    assert.equal(/[\u2013\u2014]/.test(skillMd), false);
    assert.ok(skillMd.trimEnd().split(/\r?\n/).length < 95, 'SKILL.md must stay < 95 lines');
    assert.ok(/\[Open FoxSwarm\]\(sidecar:\/\/[a-z0-9-]+\/[a-z0-9_]+\/\)/.test(skillMd));
    if (sidecarName === 'foxswarm') assert.ok(skillMd.includes('[Open FoxSwarm](sidecar://foxswarm/foxswarm/)'));
    assert.ok(readFileSync(join(pluginRoot, 'README.md'), 'utf8').includes('# FoxSwarm'));
    assert.ok(readFileSync(join(pluginRoot, 'LICENSE'), 'utf8').includes('MIT License'));
  });
});

const childEnv = () => ({
  ...process.env,
  FOXSWARM_BRAIN_DIR: fakeBrainDir,
  FOXSWARM_RUNS_DIR: fakeRunsDir,
  FOXSWARM_PREFS_FILE: fakePrefsFile,
});

function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address()?.port || 0;
      s.close((e) => (e ? reject(e) : resolve(p)));
    });
  });
}

async function stopChild(child) {
  if (!child) return;
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  if (child.exitCode === null && !child.killed) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    await Promise.race([
      once(child, 'exit').catch(() => {}),
      new Promise((r) => setTimeout(r, 1500).unref?.()),
    ]);
  }
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  } catch {
    // ignore
  }
}

function createJsonRpcClient(child) {
  let buf = Buffer.alloc(0);
  let stderr = '';
  const queued = [];
  const waiters = [];
  child.stderr.on('data', (c) => {
    stderr += c.toString('utf8');
  });
  child.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a)) {
      const line = buf.subarray(0, nl > 0 && buf[nl - 1] === 0x0d ? nl - 1 : nl);
      buf = buf.subarray(nl + 1);
      if (!line.length) continue;
      const entry = { rawBytes: line.length, text: line.toString('utf8') };
      if (waiters.length) waiters.shift().resolve(entry);
      else queued.push(entry);
    }
  });
  const failAll = (m) => {
    while (waiters.length) waiters.shift().reject(new Error(`${m} stderr=${stderr}`));
  };
  child.once('error', (e) => failAll(`MCP error: ${e.message}`));
  child.once('exit', (c, s) => failAll(`MCP exited (${c}/${s})`));
  return {
    send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`),
    next: (ms = 10000) =>
      queued.length
        ? Promise.resolve(queued.shift())
        : new Promise((resolve, reject) => {
            const onOk = (v) => {
              clearTimeout(t);
              resolve(v);
            };
            const onErr = (e) => {
              clearTimeout(t);
              reject(e);
            };
            const t = setTimeout(() => {
              const i = waiters.findIndex((w) => w.reject === onErr);
              if (i !== -1) waiters.splice(i, 1);
              reject(new Error(`MCP timeout (${ms}ms) stderr=${stderr}`));
            }, ms);
            t.unref?.();
            waiters.push({ resolve: onOk, reject: onErr });
          }),
  };
}

function waitForSidecar(child, port, getErr) {
  return new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error(`Sidecar timeout:${port} ${getErr()}`)), 10000);
    t.unref?.();
    const onExit = (c, s) => {
      clearTimeout(t);
      reject(new Error(`Sidecar exit(${c}/${s}) ${getErr()}`));
    };
    const onErr = (e) => {
      clearTimeout(t);
      reject(e);
    };
    child.once('exit', onExit);
    child.once('error', onErr);
    child.stdout.on('data', (c) => {
      out += c.toString('utf8');
      if (/standalone listening on http:\/\/127\.0\.0\.1:\d+/i.test(out)) {
        clearTimeout(t);
        child.off('exit', onExit);
        child.off('error', onErr);
        resolve();
      }
    });
  });
}

describe('FoxSwarm v21 - bundle budget, new-launch epoch, MCP stdio & Sidecar HTTP probes', () => {
  const MAX_MCP = 10 * 1024 * 1024;
  const MAX_TARGET = 4 * 1024 * 1024;

  it('(a) keeps ui/foxswarm.html < 4 MiB (< 10 MiB), 23 WebP sprites, 0 WebM payloads', () => {
    const bytes = statSync(bundleHtmlPath).size;
    const html = readFileSync(bundleHtmlPath, 'utf8');
    const buildMjs = readFileSync(join(pluginRoot, 'ui', 'build_ui.mjs'), 'utf8');
    assert.ok(bytes < MAX_MCP && bytes < MAX_TARGET, `bundle ${bytes} B must be < 4 MiB`);
    assert.equal((html.match(/data:image\/webp;base64,/g) || []).length, 23);
    assert.equal((html.match(/data:video\/webm/g) || []).length, 0);
    assert.ok(/window\.ARENA_MASCOT_VIDEOS\s*=\s*\{\s*\}\s*;/.test(html));
    assert.equal(buildMjs.includes('data:video/webm;base64,'), false);
  });

  it('(b) scopes continuous-chat Graph epoch on parentStartsNewJuryCycle === true', () => {
    const chatConv = 'f3334444-5555-6666-7777-888899990001';
    const prevRunId = '20261217_024000_prev_epoch_run';
    const prevDir = join(fakeRunsDir, prevRunId);
    mkdirSync(prevDir, { recursive: true });
    const iso = (s) => new Date(Date.now() - 120000 + s * 1000).toISOString();
    const evs = [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Prev sprint', active_studios: ['code_strategy'], target_score: 93 } },
      ...[['s1_dir', 'coordinator', 'Director', 3], ['s2_c1', 'stage_2_compete_1', 'V1 · Track', 10], ['s2_synth', 'stage_2_synth', 'Synthesizer', 20]].flatMap(([k, st, r, t]) => [
        { ts: iso(t), type: 'agent_started', data: { agent_key: k, stage_id: st, role: r } },
        { ts: iso(t + 5), type: 'agent_finished', data: { agent_key: k, stage_id: st, role: r, ok: true } },
      ]),
      { ts: iso(35), type: 'round_judged', data: { round: 1, min_score: 94, avg_score: 94, verdicts: [{ judge: 'R1 · Tech', score: 94, blocking_issues: [] }] } },
      { ts: iso(40), type: 'run_finished', data: { best_min_score: 94 } },
    ];
    writeFileSync(join(prevDir, 'live_events.jsonl'), evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const before = core.getRunSnapshot(`chat_${chatConv}`);

    writeTranscript(chatConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: new Date(Date.now() - 4000).toISOString(), content: 'Explain result' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(Date.now() - 3000).toISOString(), tool_calls: [{ name: 'read_file', args: { Path: 'ui/graph.js' } }] },
    ]);
    const qa = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(qa.jury_pending_new_run, false);
    assert.equal(qa.current_run_jury_done, false);
    assert.equal(qa.best_min_score, null);
    assert.equal(qa.agents.find((a) => a.id === 's2_c1')?.is_historical, true, 'v31: plain follow-up marks prior run agents Inactive/historical');
    assert.equal(qa.previous_jury_runs?.[0]?.min_score, 94);

    writeTranscript(chatConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: new Date(Date.now() - 1500).toISOString(), content: '/foxswarm Add Hide inactive' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(Date.now() - 800).toISOString(), tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Graph Builder', TypeName: 'self', Prompt: 'Wire #gHideInactive' } }] },
    ]);
    for (const rid of [`chat_${chatConv}`, prevRunId]) {
      const snap = core.getRunSnapshot(rid);
      assert.equal(snap.status, 'running');
      assert.equal(snap.jury_pending_new_run, true, `${rid} must set jury_pending_new_run`);
      assert.equal(snap.best_min_score, null);
      assert.equal(snap.current_run_rounds, 0);
      assert.notEqual(snap.etag, before.etag);

      const s1Dir = snap.agents.find((a) => a.id === 's1_dir');
      const s2C1 = snap.agents.find((a) => a.id === 's2_c1');
      const s2Synth = snap.agents.find((a) => a.id === 's2_synth');
      assert.equal(s1Dir?.is_historical, true, `${rid} s1_dir must be historical`);
      assert.equal(s1Dir?.raw_stage, 'historical_coordinator');
      assert.equal(s2C1?.is_historical, true, `${rid} s2_c1 must be historical`);
      assert.equal(s2Synth?.is_historical, true, `${rid} s2_synth must be historical`);

      const freshWave = snap.agents.filter((a) => !a.is_historical && !a.is_planned);
      assert.ok(freshWave.some((a) => a.id === 'live_lead' && a.status === 'running'), `${rid} fresh wave must include running live_lead`);
      assert.equal(freshWave.some((a) => a.id === 's2_c1'), false, `${rid} fresh wave must exclude prior-run agents`);
    }
    assert.ok(!before.agents.find((a) => a.id === 's2_c1')?.is_historical, 'cached baseSnap must remain unmutated');
  });

  it('(c) passes silent MCP App stdio JSON-RPC probe (initialize -> tools/list -> resources/read < 10 MiB)', async (t) => {
    if (!hasMcpSdk()) {
      if (process.env.FOXSWARM_MCP_TEST_REQUIRE_LIVE === '1') {
        assert.fail('@modelcontextprotocol/sdk missing while FOXSWARM_MCP_TEST_REQUIRE_LIVE=1');
      }
      t.skip('MCP SDK not installed in source-only public export');
      return;
    }
    const child = spawn(process.execPath, [mcpServerPath], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rpc = createJsonRpcClient(child);
    try {
      rpc.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'foxswarm-test', version: '1.0.0' } },
      });
      assert.equal(JSON.parse((await rpc.next()).text).result?.serverInfo?.name, 'foxswarm');

      rpc.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      rpc.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const openTool = (JSON.parse((await rpc.next()).text).result?.tools || []).find((x) => x.name === 'open_foxswarm');
      assert.ok(openTool && openTool._meta?.ui?.resourceUri === 'ui://foxswarm/app.html');

      rpc.send({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://foxswarm/app.html' } });
      const raw = await rpc.next();
      assert.ok(raw.rawBytes < MAX_MCP, `JSON-RPC frame ${raw.rawBytes} B must be < 10 MiB`);
      const item = JSON.parse(raw.text).result?.contents?.[0];
      assert.equal(item?.uri, 'ui://foxswarm/app.html');
      assert.equal(item?.mimeType, 'text/html;profile=mcp-app');
      const html = String(item?.text || '');
      const htmlBytes = Buffer.byteLength(html, 'utf8');
      assert.ok(html.includes('<!DOCTYPE html>') && html.includes('id="gHideInactive"') && html.includes('</html>'));
      assert.ok(htmlBytes < MAX_MCP && htmlBytes < MAX_TARGET, `resource HTML ${htmlBytes} B must be < 4 MiB`);
      assert.equal((html.match(/data:video\/webm/g) || []).length, 0);

      rpc.send({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://foxswarm/does-not-exist.html' } });
      assert.ok(JSON.parse((await rpc.next()).text).error);
    } finally {
      await stopChild(child);
    }
  });

  it('(d) passes silent Sidecar HTTP probe (/api/health, /api/runs, demo /api/run, px_directeur.webm)', async () => {
    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    const getJson = async (url, expected = 200) => {
      const r = await fetch(url);
      assert.equal(r.status, expected);
      return r.json();
    };
    try {
      await waitForSidecar(child, port, () => stderr);
      const base = `http://127.0.0.1:${port}`;

      assert.deepEqual(await getJson(`${base}/api/health`), { ok: true, service: 'foxswarm' });
      const runs = await getJson(`${base}/api/runs`);
      assert.ok(Array.isArray(runs.runs) && typeof runs.uiPrefs?.hideInactive === 'boolean');

      const dj = await getJson(`${base}/api/run?runId=demo_live_studio&demoStep=40`);
      assert.equal(dj.run_id, 'demo_live_studio');
      assert.equal(dj.current_run_rounds, 2);
      assert.ok(Array.isArray(dj.agents) && dj.agents.length > 0 && dj.etag);
      assert.deepEqual(await getJson(`${base}/api/run?runId=demo_live_studio&demoStep=40&etag=${encodeURIComponent(dj.etag)}`), { unchanged: true });
      assert.deepEqual(await getJson(`${base}/api/run?runId=nonexistent_probe_run`, 404), { error: 'run_not_found' });

      const vid = await fetch(`${base}/mascots/px_directeur.webm`);
      assert.equal(vid.status, 200);
      assert.ok((vid.headers.get('content-type') || '').toLowerCase().includes('video/webm'));
      const buf = Buffer.from(await vid.arrayBuffer());
      assert.ok(buf.byteLength > 1000);
      assert.deepEqual([...buf.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);

      const rootHtml = await (await fetch(`${base}/`)).text();
      assert.ok(rootHtml.includes('__ARENA_VIDEO_MASCOTS__') && rootHtml.includes('"directeur"'));
    } finally {
      await stopChild(child);
    }
  });

  const startStandalone = async (args, nodeArgs = []) => {
    const child = spawn(process.execPath, [...nodeArgs, sidecarMainPath, '--standalone', ...args], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (c) => { out.stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { out.stderr += c.toString('utf8'); });
    for (let i = 0; i < 100 && !out.stdout.includes('standalone listening on') && child.exitCode === null; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    // Lines printed right after the listening one.
    await new Promise((r) => setTimeout(r, 100));
    return { child, out };
  };
  const statusFor = (port, headers) =>
    new Promise((resolve, reject) => {
      httpGet({ host: '127.0.0.1', port, path: '/api/health', headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });

  it('(d2) prints the standalone usage for --help and -h, and exits 0', async () => {
    for (const args of [['--standalone', '--help'], ['-h']]) {
      const child = spawn(process.execPath, [sidecarMainPath, ...args], { cwd: pluginRoot, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      const [code] = await once(child, 'close');
      assert.equal(code, 0);
      for (const flag of ['--standalone', '--port', '--host', '--demo', '--help']) assert.ok(stdout.includes(flag), `usage lists ${flag}`);
      assert.equal(stdout.includes('listening'), false);
    }
  });

  it('(d3) --demo prints the demo run URL, and the default host stays 127.0.0.1', async () => {
    const port = await findFreePort();
    const { child, out } = await startStandalone(['--demo', '--port', String(port)]);
    try {
      assert.ok(out.stdout.includes(`http://127.0.0.1:${port}/?run=demo_live_studio`), out.stdout + out.stderr);
      assert.equal(out.stderr.includes('[foxswarm] warning'), false);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/run?runId=demo_live_studio`)).status, 200);
    } finally {
      await stopChild(child);
    }
  });

  it('(d4) an invalid --host falls back to 127.0.0.1 and says so', async () => {
    const port = await findFreePort();
    const { child, out } = await startStandalone(['--host', 'example.com', '--port', String(port)]);
    try {
      assert.ok(out.stdout.includes(`listening on http://127.0.0.1:${port}`), out.stdout + out.stderr);
      assert.match(out.stderr, /--host needs an IP address or localhost, got "example\.com"/);
    } finally {
      await stopChild(child);
    }
  });

  it('(d5) --host 0.0.0.0 warns, answers on the machine addresses and refuses other names and origins', async () => {
    const port = await findFreePort();
    const { child, out } = await startStandalone(['--host', '0.0.0.0', '--port', String(port)]);
    try {
      assert.match(out.stderr, /outside loopback/);
      assert.equal(await statusFor(port, { Host: `127.0.0.1:${port}` }), 200);
      const lan = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4');
      if (lan) {
        const own = `${lan.address}:${port}`;
        assert.equal(await statusFor(port, { Host: own, Origin: `http://${own}` }), 200);
        assert.equal(await statusFor(port, { Host: own, Origin: 'http://evil.example' }), 403);
      }
      assert.equal(await statusFor(port, { Host: `evil.example:${port}` }), 400);
      assert.equal(await statusFor(port, { Host: `203.0.113.7:${port}` }), 400);
    } finally {
      await stopChild(child);
    }
  });

  it('(d6) --host ::0 is the same wildcard as ::, and an address the machine gets later is accepted', async () => {
    // The first read of the interfaces finds nothing, later ones a new address.
    const preload = `import os from 'node:os';
      import { syncBuiltinESMExports } from 'node:module';
      let reads = 0;
      os.networkInterfaces = () => (reads++ ? { en9: [{ address: '203.0.113.9' }] } : {});
      syncBuiltinESMExports();`;
    const port = await findFreePort();
    const { child, out } = await startStandalone(
      ['--host', '::0', '--port', String(port)],
      ['--import', `data:text/javascript,${encodeURIComponent(preload)}`],
    );
    try {
      if (/EAFNOSUPPORT|EADDRNOTAVAIL/.test(out.stderr)) return; // no IPv6 on this machine
      assert.ok(out.stdout.includes(`listening on http://127.0.0.1:${port}`), out.stdout + out.stderr);
      const added = { Host: `203.0.113.9:${port}` };
      assert.equal(await statusFor(port, added), 400);
      assert.equal(await statusFor(port, added), 200);
      assert.equal(await statusFor(port, { Host: `evil.example:${port}` }), 400);
    } finally {
      await stopChild(child);
    }
  });

  it('(e) preserves fractional-DPI (125%) tab-indicator geometry and detects clean plain-text Role subagent prompts', () => {
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');

    // Tab indicator must use width: 100px base (never 1px which loses 20% width at 1.25x Windows DPI scaling)
    assert.ok(/\.tab-indicator\s*\{[^}]*width\s*:\s*100px/s.test(stylesCss), '.tab-indicator must use width: 100px');
    assert.ok(!/\.tab-indicator\s*\{[^}]*width\s*:\s*1px/s.test(stylesCss), '.tab-indicator must not regress to width: 1px');
    assert.ok(appJs.includes('scaleX(${(w / 100).toFixed(4)})'), 'app.js must scale tab indicator by w / 100');
    assert.ok(appJs.includes('document.fonts.ready'), 'app.js must re-sync tab indicator on document.fonts.ready');
    assert.ok(bundleHtml.includes('width: 100px') && bundleHtml.includes('(w / 100).toFixed(4)'), 'bundle must include 125% DPI indicator fix');

    // Clean plain-text Role: subagent transcript with trailing [ARENA_TAG] links deterministically
    const runId = '20261217_031000_plaintext_brief_test';
    const subId = 'd1d2d3d4-1111-2222-3333-444455556666';
    const ts = new Date().toISOString();
    writeTranscript(subId, [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: ts,
        content: `<USER_REQUEST>Role: Parallel Module Builder · Tab Indicator\n\nAssignment\n- Track: Tab Indicator\n\n[ARENA_TAG run=${runId} agent=stage_2_compete_1]</USER_REQUEST>`,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: ts,
        content: 'Updated tab indicator geometry cleanly.',
      },
    ]);
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts, type: 'run_started', data: { raw_task: 'Tab indicator test', active_studios: ['apps_web_ui'] } },
        { ts, type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Tab Indicator' } },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );
    const snap = core.getRunSnapshot(runId);
    const ag = snap.agents.find((a) => a.id === 'stage_2_compete_1');
    assert.ok(ag, 'agent must exist in snapshot');
    assert.equal(ag.conversation_id, subId, 'plain-text Role: prompt with trailing ARENA_TAG must link conversation_id');
  });
});

describe('FoxSwarm v22 - goal projection, precedence & circular spinner/badge', () => {
  it('(a) projects run_workflow Args/Description at t=0.01s and resets on newer primary USER_INPUT or post-cancel turn', () => {
    const convId = 'e1e2e3e4-1111-2222-3333-444455556661';
    const iso = (s) => new Date(Date.now() - 20000 + s * 1000).toISOString();
    const call = (i, s, args) => ({ step_index: i, type: 'PLANNER_RESPONSE', created_at: iso(s), tool_calls: [{ name: 'run_workflow', args }] });
    const usr = (i, s, content) => ({ step_index: i, type: 'USER_INPUT', created_at: iso(s), content });

    writeTranscript(convId, [
      usr(1, 0, '<USER_REQUEST>/foxswarm Raw messy prompt</USER_REQUEST>'),
      call(2, 1, { Description: 'FoxSwarm: Fallback', Args: { goal_title: 'Upgrade Swarm Goal & Spinners', goal_subtitle: '3 parallel tracks · instant visual QA' } }),
    ]);
    const sObj = core.buildLiveConversationSnapshot(convId);
    assert.equal(sObj.goal_card.title, 'Upgrade Swarm Goal & Spinners');
    assert.equal(sObj.goal_card.subtitle, '3 parallel tracks · instant visual QA');

    writeTranscript(convId, [
      usr(1, 0, '<USER_REQUEST>/foxswarm Raw prompt</USER_REQUEST>'),
      call(2, 1, { Args: JSON.stringify({ goal_title: `Fast-Start ${String.fromCharCode(8212)} Zero Wait`, goal_subtitle: `Instant dispatch ${String.fromCharCode(8211)} silent QA` }) }),
      usr(3, 4, '<USER_REQUEST>Keep light theme sharp too</USER_REQUEST>'),
    ]);
    const sStr = core.buildLiveConversationSnapshot(convId);
    assert.equal(sStr.goal_card.title, 'Fast-Start - Zero Wait');
    assert.equal(sStr.goal_card.subtitle, 'Instant dispatch - silent QA');
    assert.deepEqual(sStr.goal_card.queued_requests, ['Keep light theme sharp too']);

    const dTel = core.extractLiveTranscriptTelemetry([usr(1, 0, 'Raw'), call(2, 1, { Description: 'FoxSwarm: Refine sidebar layout', Args: {} })]);
    assert.equal(dTel.workflowGoalTitle, 'Refine sidebar layout');
    assert.equal(dTel.workflowGoalSubtitle, '');

    const bTel = core.extractLiveTranscriptTelemetry([usr(1, 0, 'Real objective'), call(2, 1, { Description: 'FoxSwarm', Args: {} })]);
    assert.equal(bTel.workflowGoalTitle, '');

    writeTranscript(convId, [
      usr(1, 0, '<USER_REQUEST>Old task</USER_REQUEST>'),
      call(2, 1, { Args: { goal_title: 'Stale Turn 1 Goal', goal_subtitle: 'Stale Turn 1 Sub' } }),
      { step_index: 3, type: 'GENERIC', created_at: iso(3), content: 'Workflow finished.' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(4), content: 'Done with turn 1.', tool_calls: [] },
      usr(5, 8, '<USER_REQUEST>Start fresh turn two</USER_REQUEST>'),
    ]);
    const sReset = core.buildLiveConversationSnapshot(convId);
    assert.equal(sReset.goal_card.title, 'Start fresh turn two');
    assert.notEqual(sReset.goal_card.subtitle, 'Stale Turn 1 Sub');

    writeTranscript(convId, [
      usr(1, 0, '<USER_REQUEST>Aborted task</USER_REQUEST>'),
      call(2, 1, { Args: { goal_title: 'Cancelled Goal', goal_subtitle: 'Cancelled Sub' } }),
      { step_index: 3, type: 'GOAL_CANCELLED', created_at: iso(3), content: 'Cancelled' },
      usr(4, 7, '<USER_REQUEST>Fresh task after cancel</USER_REQUEST>'),
    ]);
    const sPostCancel = core.buildLiveConversationSnapshot(convId);
    assert.equal(sPostCancel.goal_card.title, 'Fresh task after cancel');
    assert.notEqual(sPostCancel.goal_card.subtitle, 'Cancelled Sub');
  });

  it('(b) enforces strict goal precedence (goal_updated -> startEv -> director_pack -> legacy) while keeping queued_requests & ETag', () => {
    const parentConv = 'e1e2e3e4-1111-2222-3333-444455556662';
    const iso = (s) => new Date(Date.now() - 15000 + s * 1000).toISOString();
    const putEvs = (dir, list) =>
      writeFileSync(join(dir, 'live_events.jsonl'), list.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    writeTranscript(parentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-2), content: '<USER_REQUEST>/foxswarm Raw tournament prompt</USER_REQUEST>' },
      { step_index: 2, type: 'USER_INPUT', created_at: iso(4), content: '<USER_REQUEST>Also inspect dark theme</USER_REQUEST>' },
    ]);

    const rLegacy = '20261217_100000_goal_prec_legacy';
    const dLegacy = join(fakeRunsDir, rLegacy);
    mkdirSync(dLegacy, { recursive: true });
    putEvs(dLegacy, [
      { ts: iso(0), type: 'run_started', data: { raw_task: '/foxswarm Polish task card layout', active_studios: ['apps_web_ui'] } },
      { ts: iso(1), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · UI' } },
    ]);
    const snapLegacy = core.getRunSnapshot(rLegacy);
    assert.equal(snapLegacy.goal_card.title, 'Polish task card layout');
    assert.ok(snapLegacy.goal_card.subtitle.includes('Apps & UI'));

    const rPack = '20261217_100100_goal_prec_pack';
    const dPack = join(fakeRunsDir, rPack);
    mkdirSync(dPack, { recursive: true });
    writeFileSync(join(dPack, 'arena_state.json'), JSON.stringify({ director_pack: { goal_title: 'Director Pack Goal', goal_subtitle: 'Director pack subtitle' } }), 'utf8');
    putEvs(dPack, [
      { ts: iso(0), type: 'run_started', data: { raw_task: 'Raw fallback prompt', active_studios: ['code_strategy'] } },
    ]);
    const snapPack = core.getRunSnapshot(rPack);
    assert.equal(snapPack.goal_card.title, 'Director Pack Goal');
    assert.equal(snapPack.goal_card.subtitle, 'Director pack subtitle');

    const rPrec = '20261217_100200_goal_prec_ev';
    const dPrec = join(fakeRunsDir, rPrec);
    mkdirSync(dPrec, { recursive: true });
    writeFileSync(join(dPrec, 'arena_state.json'), JSON.stringify({ director_pack: { goal_title: 'Pack Title', goal_subtitle: 'Pack Sub' } }), 'utf8');
    const evs = [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: parentConv, raw_task: 'Raw tournament prompt', goal_title: 'Start Event Goal', goal_subtitle: 'Start event subtitle', active_studios: ['apps_web_ui'] } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · UI Track' } },
    ];
    putEvs(dPrec, evs);
    const snapStart = core.getRunSnapshot(rPrec);
    assert.equal(snapStart.goal_card.title, 'Start Event Goal');
    assert.equal(snapStart.goal_card.subtitle, 'Start event subtitle');
    assert.deepEqual(snapStart.goal_card.queued_requests, ['Also inspect dark theme']);

    evs.push({ ts: iso(5), type: 'goal_updated', data: { goal_title: `Refined Goal ${String.fromCharCode(8212)} S1`, goal_subtitle: `Sharpened ${String.fromCharCode(8211)} 2 tracks` } });
    putEvs(dPrec, evs);
    const snapUpd = core.getRunSnapshot(rPrec);
    assert.equal(snapUpd.goal_card.title, 'Refined Goal - S1');
    assert.equal(snapUpd.goal_card.subtitle, 'Sharpened - 2 tracks');
    assert.deepEqual(snapUpd.goal_card.queued_requests, ['Also inspect dark theme']);
    assert.notEqual(snapUpd.etag, snapStart.etag);

    evs.push({ ts: iso(7), type: 'goal_updated', data: { goal_title: 'Final Refined Goal', goal_subtitle: '' } });
    putEvs(dPrec, evs);
    const snapUpd2 = core.getRunSnapshot(rPrec);
    assert.equal(snapUpd2.goal_card.title, 'Final Refined Goal');
    assert.equal(snapUpd2.goal_card.subtitle, 'Start event subtitle');
    assert.notEqual(snapUpd2.etag, snapUpd.etag);
  });

  it('(c) verifies circular SVG spinner, taskRingSpin keyframes, reduced-motion half-arc, done badge & bundle', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');

    for (const s of ['class="task-spinner-svg"', 'class="task-spinner-arc"', 'stroke-opacity="0.22"', 'stroke-linecap="round"', 'stroke="currentColor"', 'return taskSpinnerSvg(16);', 'class="tasks-badge-done"', 'class="tasks-spinner-ico"', 'class="tasks-idle-ico"', '${doneCount} of ${tasks.length} ${esc(taskWord)}<span class="tasks-done-word"> done</span>']) {
      assert.ok(appJs.includes(s), `app.js missing ${s}`);
    }
    assert.ok(/@keyframes\s+taskRingSpin\s*\{\s*to\s*\{\s*transform:\s*rotate\(360deg\);?\s*\}\s*\}/s.test(stylesCss));
    assert.ok(/\.task-spinner-svg\s*\{[^}]*animation:\s*taskRingSpin\s+0\.9s\s+linear\s+infinite/s.test(stylesCss));
    assert.ok(/\.tasks-badge-done\s*\{[^}]*width:\s*18px[^}]*height:\s*18px[^}]*var\(--ok\)[^}]*var\(--ok-text\)/s.test(stylesCss));
    assert.ok(/:root\[data-theme="light"\]\s+\.tasks-badge-done\s*\{[^}]*var\(--ok-soft\)/s.test(stylesCss));
    const reducedCss = (stylesCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g) || []).join('\n');
    assert.ok(/\.task-spinner-svg\s*\{[^}]*animation:\s*none\s*!important/s.test(reducedCss) && /\.task-spinner-arc\s*\{[^}]*stroke-dasharray:\s*18\s+19/s.test(reducedCss));
    assert.ok(/@container\s+goalcard\s*\(max-width:\s*315px\)\s*\{[^}]*\.tasks-done-word\s*\{\s*display:\s*none;?\s*\}/s.test(stylesCss));
    assert.equal(/transition\s*:\s*all\b/i.test(stylesCss), false);

    assert.ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024);
    assert.equal((bundleHtml.match(/data:image\/webp;base64,/g) || []).length, 23);
    assert.equal((bundleHtml.match(/data:video\/webm/g) || []).length, 0);
    for (const m of ['task-spinner-svg', 'task-spinner-arc', 'tasks-badge-done', 'tasks-spinner-ico', 'taskRingSpin', '<span class="tasks-done-word"> done</span>']) {
      assert.ok(bundleHtml.includes(m), `ui/foxswarm.html missing ${m}`);
    }
    assert.equal(/[\u2013\u2014]/.test(bundleHtml), false);
  });
});

describe('FoxSwarm v23 - lean downstream prompts, track handoffs & SKILL.md execution_mode parity', () => {
  it('enforces SKILL.md execution_mode=auto + tracks/track_X.md and workflow zero-truncation wiring', () => {
    const skillPath = join(pluginRoot, 'skills', 'foxswarm', 'SKILL.md');
    const wfPath = join(pluginRoot, 'skills', 'foxswarm', 'scripts', 'foxswarm_workflow.py');
    const corePath = join(pluginRoot, 'skills', 'foxswarm', 'scripts', 'foxswarm_core.py');
    const skillRaw = readFileSync(skillPath);
    const wfRaw = readFileSync(wfPath);
    const coreRaw = readFileSync(corePath);
    assert.equal(skillRaw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'SKILL.md must have no BOM');
    assert.equal(wfRaw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'foxswarm_workflow.py must have no BOM');
    assert.equal(coreRaw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'foxswarm_core.py must have no BOM');

    const skillMd = skillRaw.toString('utf8');
    const wfSrc = wfRaw.toString('utf8');
    const coreSrc = coreRaw.toString('utf8');
    assert.ok(skillMd.trimEnd().split(/\r?\n/).length < 95, 'SKILL.md must stay < 95 lines');
    assert.equal(/[\u2013\u2014]/.test(skillMd), false);
    assert.equal(/[\u2013\u2014]/.test(wfSrc), false);
    assert.equal(/[\u2013\u2014]/.test(coreSrc), false);
    const expectedUri = 'sidecar://foxswarm/foxswarm/';
    assert.ok(skillMd.includes(`[Open FoxSwarm](${expectedUri})`), `SKILL.md missing ${expectedUri}`);
    assert.match(skillMd, /execution_mode.*auto/i);
    assert.match(skillMd, /never force ["']?compete["']?/i);
    assert.ok(skillMd.includes('tracks/track_X.md'));

    for (const tok of [
      'write_all_track_files',
      'format_track_index_for_prompt',
      'write_champion_deliverable_file',
      'truncate_clean_boundary',
      'keyframes_first=is_video_studio',
      'Vision-First Mandate',
      'Isolation:',
      '-1 pt each, max -3',
      'invisible internal code comments',
    ]) {
      assert.ok(wfSrc.includes(tok), `foxswarm_workflow.py missing ${tok}`);
    }
    for (const tok of [
      'def truncate_clean_boundary(',
      'def write_track_output_file(',
      'def write_all_track_files(',
      'def format_track_index_for_prompt(',
      'def write_champion_deliverable_file(',
      'keyframes_first=False',
    ]) {
      assert.ok(coreSrc.includes(tok), `foxswarm_core.py missing ${tok}`);
    }
    for (const banned of [
      'compact_candidates_for_synthesis',
      'format_candidates_markdown',
      'conversation_context[:',
      'look_dev_plain[:',
      'task_plain[:',
      '## ',
      '### ',
    ]) {
      assert.equal(wfSrc.includes(banned), false, `foxswarm_workflow.py must not contain ${banned}`);
    }
  });
});

describe('FoxSwarm v24 - strict per-conversation isolation & Swarm-style empty state', () => {
  it('(a) never leaks other conversations on strict=1 with empty or non-FoxSwarm convId over live Sidecar HTTP', async () => {
    const activeConv = 'f4445555-1111-2222-3333-444455556601';
    const freshNoToolConv = 'f4445555-1111-2222-3333-444455556602';
    const runId = '20261217_120000_other_chat_active_run';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts: nowIso, type: 'run_started', data: { parent_conversation_id: activeConv, raw_task: 'Other chat run', goal_title: 'Other Chat Run' } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_1', stage_id: 'stage_2_compete', role: 'W1 · Track' } },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );
    writeTranscript(freshNoToolConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Hello without any slash command</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'Hi! How can I help?' },
    ]);

    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    try {
      await waitForSidecar(child, port, () => stderr);
      const base = `http://127.0.0.1:${port}`;

      // 1. Brand-new unsent chat (strict=1&convId= empty) MUST return [] and NEVER leak other chat runs
      const rEmpty = await (await fetch(`${base}/api/runs?strict=1&convId=`)).json();
      assert.equal(rEmpty.scoped, true);
      assert.deepEqual(rEmpty.runs, [], 'empty convId under strict=1 must return []');

      // 2. Normal conversation without /foxswarm MUST return []
      const rNoTool = await (await fetch(`${base}/api/runs?strict=1&convId=${freshNoToolConv}`)).json();
      assert.equal(rNoTool.scoped, true);
      assert.deepEqual(rNoTool.runs, [], 'conversation without /foxswarm must return []');

      // 3. Active FoxSwarm conversation DOES return its scoped continuous run
      const rActive = await (await fetch(`${base}/api/runs?strict=1&convId=${activeConv}`)).json();
      assert.equal(rActive.scoped, true);
      assert.ok(rActive.runs.length >= 1 && rActive.runs[0].run_id === `chat_${activeConv}`);
    } finally {
      await stopChild(child);
    }
  });

  it('(b) verifies strict client empty-convId wiring, Swarm empty state copy, and non-worker Orchestrator filtering', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bridgeJs = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');

    assert.ok(appJs.includes('function isStrictConversationScope('), 'app.js missing isStrictConversationScope');
    assert.ok(appJs.includes("p.set('strict', '1');"), 'app.js must send strict=1 even when convId is empty');
    assert.ok(bridgeJs.includes("p.set('strict', '1');"), 'bridge_entry must send strict=1 even when convId is empty');
    assert.ok(appJs.includes('const isTrackWorker ='), 'pickLeadAgents must exclude track workers like W1 · Core_RootOrchestrator');
    assert.ok(shellHtml.includes('No FoxSwarm run in this conversation'), 'shell.html missing Swarm-style empty title');
    assert.ok(shellHtml.includes('Watching for a FoxSwarm run'), 'shell.html missing Watching status line');
    assert.ok(bundleHtml.includes('No FoxSwarm run in this conversation') && bundleHtml.includes('Watching for a FoxSwarm run'));
  });
});

describe('FoxSwarm v25 - clean live goal reformulation engine (zero raw conversational echo)', () => {
  it('(a) detects FR/EN conversational prompts while keeping crisp imperative titles intact', () => {
    assert.equal(typeof core.isConversationalPrompt, 'function');
    assert.equal(typeof core.resolveLiveGoalCard, 'function');
    const chatty = [
      "il y a un probleme avec l'outil c'est que je ne sais pas vraiment si ca prend bien en compte le chat actuel",
      "pour l'objectif goal ca ne met pas un vrai titre",
      '<USER_REQUEST>/foxswarm je veux corriger la barre live</USER_REQUEST>',
      'j\u2019ai un souci sur le graphe',
      "c'est pas le bon titre",
      'est-ce que le cache se vide',
      'peux-tu regarder le bug',
      'ok fais la suite',
      'et pour le mode clair',
      'I have a bug in the goal card',
      'There is a problem with polling',
      'Can you fix the sidebar layout',
      'Please update the goal card',
      'Why does the title truncate',
      'Refactor authentication middleware and token refresh flow',
      'Fix header. Also inspect footer',
      'Sidebar contrast ok?',
    ];
    for (const s of chatty) assert.equal(core.isConversationalPrompt(s), true, s);
    const crisp = [
      'Refonte complète de la barre Live et du Graphe Réseau',
      'Fresh task after cancel',
      'Start fresh turn two',
      'Upgrade Swarm Goal & Spinners',
      'Refactor authentication middleware and token refresh now',
      'Comment out unused helper',
      'Non-blocking queue fix',
      'Hi-DPI tab indicator fix',
      'FoxSwarm Session',
      '',
      null,
      undefined,
    ];
    for (const s of crisp) assert.equal(core.isConversationalPrompt(s), false, String(s));
  });

  it('(b) enforces 4-tier resolveLiveGoalCard precedence, subtitle deduplication & idle/cancel fallbacks', () => {
    const rawFr = "il y a un probleme avec l'outil c'est que je ne sais pas vraiment si ca prend bien en compte le chat actuel";
    const r = (o) => core.resolveLiveGoalCard(o);

    const t1 = r({ rawTask: rawFr, workflowGoalTitle: 'Instant Live Goal Engine', workflowGoalSubtitle: '4-tier precedence · zero raw echo', latestFocusFr: 'Auditing backend', steps: [{ title: 'Inspect', status: 'in_progress' }], effectiveRunning: true });
    assert.deepEqual([t1.title, t1.subtitle], ['Instant Live Goal Engine', '4-tier precedence · zero raw echo']);

    const t1d = r({ rawTask: rawFr, workflowGoalTitle: 'Auditing backend', latestFocusFr: 'Auditing backend', latestActivityFr: 'Reading backend_core.mjs', effectiveRunning: true });
    assert.deepEqual([t1d.title, t1d.subtitle], ['Auditing backend', 'Reading backend_core.mjs']);

    const t2a = r({ rawTask: rawFr, latestFocusFr: 'Auditing chat scope', latestActivityFr: 'Auditing chat scope', activeSubagent: { role: 'Researcher', live_action_fr: 'Reading backend_core.mjs' }, effectiveRunning: true });
    assert.deepEqual([t2a.title, t2a.subtitle], ['Auditing chat scope', 'Researcher: Reading backend_core.mjs']);

    const t2b = r({ rawTask: rawFr, latestFocusFr: 'Auditing chat scope', latestActivityFr: 'Auditing chat scope', effectiveRunning: true });
    assert.deepEqual([t2b.title, t2b.subtitle], ['Auditing chat scope', 'Live coordination']);

    const t2c = r({ rawTask: "pour l'objectif goal ca ne met pas un vrai titre", steps: [{ title: 'Inspect', status: 'done' }, { title: 'Implement resolver', status: 'in_progress' }, { title: 'Add Node tests', status: 'pending' }], effectiveRunning: true });
    assert.deepEqual([t2c.title, t2c.subtitle], ['Implement resolver', 'Next: Add Node tests']);

    const t2p = r({ rawTask: rawFr, steps: [{ title: `Audit header ${String.fromCharCode(8212)} C:\\Users\\dev\\app.js`, status: 'pending' }, { title: 'Run tests', status: 'pending' }], effectiveRunning: true });
    assert.deepEqual([t2p.title, t2p.subtitle], ['Audit header', 'Next: Run tests']);

    const t3r = r({ rawTask: rawFr, effectiveRunning: true, latestActivityFr: 'Reading backend_core.mjs' });
    assert.deepEqual([t3r.title, t3r.subtitle], ['Defining goal for your request', 'Analyzing instructions and scoping next steps...']);
    assert.equal(r({ rawTask: rawFr, chatTitle: 'Live Goal Reformulation', effectiveRunning: false }).title, 'Live Goal Reformulation');
    assert.equal(r({ rawTask: rawFr, chatTitle: "il y a un probleme avec l'outil...", effectiveRunning: false }).title, 'FoxSwarm Session');
    const t3c = r({ rawTask: rawFr, effectiveRunning: false, isCancelled: true });
    assert.deepEqual([t3c.title, t3c.subtitle], ['FoxSwarm Session', 'Cancelled by user']);

    const t4 = r({ rawTask: 'Refonte complète de la barre Live et du Graphe Réseau', latestFocusFr: 'Construction du graphe radial', effectiveRunning: true });
    assert.deepEqual([t4.title, t4.subtitle], ['Refonte complète de la barre Live et du Graphe Réseau', 'Construction du graphe radial']);
  });

  it('(c) eliminates raw chat echoes end-to-end in buildLiveConversationSnapshot & overlayLiveParentChat', () => {
    const cFr = 'f5556666-1111-2222-3333-444455556601';
    const cSt = 'f5556666-1111-2222-3333-444455556602';
    const cEn = 'f5556666-1111-2222-3333-444455556603';
    const iso = (s) => new Date(Date.now() - 15000 + s * 1000).toISOString();
    const usr = (i, s, content) => ({ step_index: i, type: 'USER_INPUT', created_at: iso(s), content });
    const plan = (i, s, tool_calls, content = '') => ({ step_index: i, type: 'PLANNER_RESPONSE', created_at: iso(s), tool_calls, ...(content ? { content } : {}) });
    const realFr = "<USER_REQUEST>/foxswarm il y a un probleme avec l'outil c'est que je ne sais pas vraiment si ca prend bien en compte le chat actuel</USER_REQUEST>";

    writeTranscript(cFr, [usr(1, 0, realFr)]);
    const s0 = core.buildLiveConversationSnapshot(cFr);
    assert.deepEqual([s0.status, s0.goal_card.title, s0.goal_card.subtitle], ['running', 'Defining goal for your request', 'Analyzing instructions and scoping next steps...']);

    writeTranscript(cFr, [usr(1, 0, realFr), plan(2, 2, [{ name: 'update_focus', args: { focus: '"Auditing active chat scoping"' } }, { name: 'read_file', args: { Path: 'shared/backend_core.mjs' } }])]);
    const s1 = core.buildLiveConversationSnapshot(cFr);
    assert.equal(s1.goal_card.title, 'Auditing active chat scoping');
    assert.notEqual(s1.goal_card.subtitle, s1.goal_card.title);
    assert.ok(s1.goal_card.subtitle.includes('backend_core.mjs'));
    assert.notEqual(s1.etag, s0.etag);

    writeTranscript(cFr, [
      usr(1, 0, realFr),
      plan(2, 2, [{ name: 'update_focus', args: { focus: '"Auditing active chat scoping"' } }]),
      plan(3, 4, [{ name: 'run_workflow', args: { Description: 'FoxSwarm: Fallback', Args: { goal_title: 'Instant Reformulated Goal Engine', goal_subtitle: '2 parallel tracks · silent QA' } } }]),
    ]);
    const s2 = core.buildLiveConversationSnapshot(cFr);
    assert.deepEqual([s2.goal_card.title, s2.goal_card.subtitle], ['Instant Reformulated Goal Engine', '2 parallel tracks · silent QA']);
    assert.notEqual(s2.etag, s1.etag);

    const stepsJson = JSON.stringify([{ title: 'Detect chat', status: 'done' }, { title: 'Promote step title', status: 'in_progress' }, { title: 'Verify tests', status: 'pending' }]);
    writeTranscript(cSt, [usr(1, 0, "<USER_REQUEST>pour l'objectif goal ca ne met pas un vrai titre</USER_REQUEST>"), plan(2, 2, [{ name: 'update_steps', args: { steps: stepsJson } }])]);
    const sSt = core.buildLiveConversationSnapshot(cSt);
    assert.deepEqual([sSt.goal_card.title, sSt.goal_card.subtitle], ['Promote step title', 'Next: Verify tests']);

    const enQ = '<USER_REQUEST>Can you check why the live goal card echoes chat text?</USER_REQUEST>';
    writeTranscript(cEn, [usr(1, 0, enQ)]);
    assert.equal(core.buildLiveConversationSnapshot(cEn).goal_card.title, 'Defining goal for your request');
    writeTranscript(cEn, [usr(1, 0, enQ), plan(2, 3, [], 'Fixed.')]);
    const sIdle = core.buildLiveConversationSnapshot(cEn);
    assert.deepEqual([sIdle.status, sIdle.goal_card.title], ['paused', 'FoxSwarm Session']);

    const runDir = join(fakeRunsDir, '20261217_120500_v25_overlay_goal_test');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'live_events.jsonl'), [{ ts: iso(-30), type: 'run_started', data: { parent_conversation_id: cEn, raw_task: 'Initial run', goal_title: 'Initial Goal' } }, { ts: iso(-10), type: 'run_finished', data: { best_min_score: 95 } }].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    writeTranscript(cEn, [usr(1, 5, realFr)]);
    const ov = core.getRunSnapshot(`chat_${cEn}`);
    assert.deepEqual([ov.status, ov.goal_card.title, ov.goal_card.subtitle], ['running', 'Defining goal for your request', 'Analyzing instructions and scoping next steps...']);
  });
});

describe('FoxSwarm v26 - adaptive unpacking graph, Mascot-Stack avatars, orbital rings & morph CSS', () => {
  function loadGraphLayoutHelpers(graphJs) {
    const closeMatch = /\}\s*\)\s*\(\s*\)\s*;?\s*$/.exec(graphJs);
    assert.ok(closeMatch, 'ui/graph.js must close its IIFE cleanly');
    const closeIdx = closeMatch.index;
    const exposeSnippet =
      '\nwindow.__foxV26Helpers = {' +
      ' computeStepsTrackLayout: typeof computeStepsTrackLayout === "function" ? computeStepsTrackLayout : null,' +
      ' computeNetworkRingLayout: typeof computeNetworkRingLayout === "function" ? computeNetworkRingLayout : null' +
      ' };\n';
    let src = graphJs.slice(0, closeIdx) + exposeSnippet + graphJs.slice(closeIdx);
    src = src.replace(
      /return\s*\{\s*\r?\n(\s*)update\s*\(\s*snap\s*\)/,
      (_m, indent) =>
        'if (typeof computeStepsTrackLayout === "function") window.__foxV26Helpers = Object.assign(window.__foxV26Helpers || {}, { computeStepsTrackLayout });\n' +
        indent +
        'if (typeof computeNetworkRingLayout === "function") window.__foxV26Helpers = Object.assign(window.__foxV26Helpers || {}, { computeNetworkRingLayout });\n' +
        indent +
        'return {\n' +
        indent +
        'update(snap)'
    );
    const sandbox = { window: {}, document: {}, console };
    sandbox.globalThis = sandbox.window;
    runInNewContext(src, sandbox, { filename: 'ui/graph.js' });
    const api = sandbox.window.ArenaGraph || {};
    const h = sandbox.window.__foxV26Helpers || {};
    if ((!api.computeStepsTrackLayout && !h.computeStepsTrackLayout) || (!api.computeNetworkRingLayout && !h.computeNetworkRingLayout)) {
      if (typeof api.create === 'function') {
        api.create({
          getMascot: () => ({ src: '', tile: '', shortRole: '' }),
          shortName: (s) => String(s || ''),
        });
      }
    }
    const h2 = sandbox.window.__foxV26Helpers || {};
    return {
      computeStepsTrackLayout: api.computeStepsTrackLayout || h2.computeStepsTrackLayout,
      computeNetworkRingLayout: api.computeNetworkRingLayout || h2.computeNetworkRingLayout,
    };
  }

  it('(a) verifies computeStepsTrackLayout small-run preservation, responsive unpacking & stacked fallback', () => {
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const { computeStepsTrackLayout } = loadGraphLayoutHelpers(graphJs);
    assert.equal(typeof computeStepsTrackLayout, 'function', 'ui/graph.js must define computeStepsTrackLayout(trackCount, W, colCount)');

    const checkShape = (res, ctx) => {
      assert.ok(res && typeof res === 'object', ctx + ' must return an object');
      assert.ok(['single', 'grid', 'stacked'].includes(res.mode), ctx + ' invalid mode: ' + res.mode);
      assert.ok(Number.isInteger(res.cols) && res.cols >= 1, ctx + ' invalid cols: ' + res.cols);
      assert.ok(typeof res.cellW === 'number' && Number.isFinite(res.cellW) && res.cellW >= 0, ctx + ' invalid cellW');
      assert.ok(typeof res.cellH === 'number' && Number.isFinite(res.cellH) && res.cellH >= 0, ctx + ' invalid cellH');
      assert.equal(typeof res.showLabels, 'boolean', ctx + ' showLabels must be boolean');
      assert.ok(typeof res.laneWeight === 'number' && Number.isFinite(res.laneWeight) && res.laneWeight >= 1, ctx + ' invalid laneWeight');
    };

    // Small runs (<= 8 tracks) stay strictly single across every pane width
    for (const n of [0, 1, 4, 8]) {
      for (const w of [320, 420, 760, 1440]) {
        for (const c of [4, 5]) {
          const r = computeStepsTrackLayout(n, w, c);
          checkShape(r, 'steps(' + n + ',' + w + ',' + c + ')');
          assert.equal(r.mode, 'single', 'trackCount=' + n + ' at W=' + w + ' must stay single');
          assert.equal(r.cols, 1);
          assert.equal(r.laneWeight, 1);
        }
      }
    }

    // Narrow W < 540px: up to 12 tracks unpack in compact grid; 18 and 50 fold into stacked Mascot-Stack cards
    for (const n of [10, 12]) {
      const r = computeStepsTrackLayout(n, 420, 4);
      checkShape(r, 'steps(' + n + ',420,4)');
      assert.equal(r.mode, 'grid', n + ' tracks at W=420 must unpack into compact grid');
      assert.ok(r.cols >= 2 && r.cols <= 6 && r.cellW > 0 && r.cellH > 0);
    }
    for (const [n, c] of [[18, 4], [18, 5], [50, 4], [50, 5], [120, 5]]) {
      const r = computeStepsTrackLayout(n, 420, c);
      checkShape(r, 'steps(' + n + ',420,' + c + ')');
      assert.equal(r.mode, 'stacked', n + ' tracks at W=420 (cols=' + c + ') must fold to stacked');
    }

    // Automatic multi-column unpacking as W widens: 18 at W >= 560px, 50 at W >= 1080px
    for (const [n, w] of [[18, 560], [18, 760], [18, 1440], [50, 1080], [50, 1440]]) {
      for (const c of [4, 5]) {
        const r = computeStepsTrackLayout(n, w, c);
        checkShape(r, 'steps(' + n + ',' + w + ',' + c + ')');
        assert.equal(r.mode, 'grid', n + ' tracks at W=' + w + ' (cols=' + c + ') must unpack to grid');
        assert.ok(r.cols >= 2 && r.cols <= 6, 'cols must stay in 2..6, got ' + r.cols);
        assert.ok(r.cellW > 0 && r.cellH > 0, 'grid cellW/cellH must be > 0');
        assert.ok(r.laneWeight > 1, 'unpacked Tracks grid must expand laneWeight > 1');
      }
    }
    assert.ok(computeStepsTrackLayout(18, 1440, 4).cols >= computeStepsTrackLayout(18, 560, 4).cols);
    assert.ok(computeStepsTrackLayout(50, 1440, 5).cols >= computeStepsTrackLayout(50, 1080, 5).cols);
  });

  it('(b) verifies computeNetworkRingLayout single ring, narrow stacked fallback & wide dual-ring orbital unpacking', () => {
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const { computeNetworkRingLayout } = loadGraphLayoutHelpers(graphJs);
    assert.equal(typeof computeNetworkRingLayout, 'function', 'ui/graph.js must define computeNetworkRingLayout(rawSpokes, W)');

    const checkShape = (res, ctx) => {
      assert.ok(res && typeof res === 'object', ctx + ' must return an object');
      assert.ok(['single', 'dual_ring', 'stacked'].includes(res.mode), ctx + ' invalid mode: ' + res.mode);
      assert.ok(typeof res.innerCap === 'number' && Number.isFinite(res.innerCap) && res.innerCap >= 0, ctx + ' invalid innerCap');
      assert.ok(typeof res.outerCap === 'number' && Number.isFinite(res.outerCap) && res.outerCap >= 0, ctx + ' invalid outerCap');
    };

    // Small runs (<= 10 spokes) remain strictly single ring
    for (const n of [0, 1, 6, 10]) {
      for (const w of [320, 420, 660, 920, 1440]) {
        const r = computeNetworkRingLayout(n, w);
        checkShape(r, 'net(' + n + ',' + w + ')');
        assert.equal(r.mode, 'single', 'rawSpokes=' + n + ' at W=' + w + ' must stay single');
      }
    }

    // Narrow 420px folds large swarms into stacked Mascot-Stack Hub-and-Spoke
    for (const n of [18, 50, 120]) {
      const r = computeNetworkRingLayout(n, 420);
      checkShape(r, 'net(' + n + ',420)');
      assert.equal(r.mode, 'stacked', 'rawSpokes=' + n + ' at W=420 must stack cleanly');
    }

    // Wide panes unpack into collision-free Concentric Dual-Ring Orbital Constellation
    const r18_660 = computeNetworkRingLayout(18, 660);
    const r18_920 = computeNetworkRingLayout(18, 920);
    const r50_1100 = computeNetworkRingLayout(50, 1100);
    const r50_1440 = computeNetworkRingLayout(50, 1440);
    for (const [r, n, w] of [[r18_660, 18, 660], [r18_920, 18, 920], [r50_1100, 50, 1100], [r50_1440, 50, 1440]]) {
      checkShape(r, 'net(' + n + ',' + w + ')');
      assert.equal(r.mode, 'dual_ring', 'rawSpokes=' + n + ' at W=' + w + ' must unpack to dual_ring');
      assert.ok(r.innerCap > 0 && r.outerCap > 0, 'dual_ring must provide positive innerCap and outerCap');
      assert.ok(r.innerCap + r.outerCap >= n, 'dual_ring capacity must hold all ' + n + ' spokes');
    }
    assert.ok(r50_1100.outerCap >= r18_660.outerCap, 'outer orbital ring capacity must grow with width');
  });

  it('(c) enforces Mascot-Stack CSS, wide graph column, orbital guides, GPU morph + reduced-motion guard, legend hint, bundle < 4 MiB & zero long dashes', () => {
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');
    const testSelf = readFileSync(join(pluginRoot, 'tests', 'backend_core.test.mjs'), 'utf8');

    // 1. Monochrome Apple/Swarm styles + wide graph canvas breakout (dark + light token-driven, zero transition: all)
    assert.ok(/\.main:has\(#panel-graph\.is-active\)\s*\{[^}]*--col:\s*1380px[^}]*--inline:/s.test(stylesCss), 'styles.css must widen .main when #panel-graph is active so 50 agents unpack on wide viewports');
    assert.ok(/\.g-cluster-av-ring\s*\{[^}]*stroke:\s*var\(--g-node-bg\)[^}]*stroke-width:\s*1\.5/s.test(stylesCss), 'styles.css missing .g-cluster-av-ring 1.5px ring');
    assert.ok(/\.g-cluster-more-bg\s*\{[^}]*var\(--ar-card\)[^}]*stroke:\s*var\(--ar-border-strong\)/s.test(stylesCss), 'styles.css missing .g-cluster-more-bg');
    assert.ok(/\.g-cluster-more-txt\s*\{[^}]*fill:\s*var\(--ar-fg-2\)[^}]*font-variant-numeric:\s*tabular-nums/s.test(stylesCss), 'styles.css missing .g-cluster-more-txt');
    assert.ok(/\.g-grid-bus\s*\{[^}]*fill:\s*none[^}]*stroke:\s*var\(--g-edge\)/s.test(stylesCss), 'styles.css missing .g-grid-bus');
    assert.ok(/\.g-orbital-ring\s*\{[^}]*fill:\s*none[^}]*var\(--ar-fg\)[^}]*pointer-events:\s*none/s.test(stylesCss), 'styles.css missing .g-orbital-ring');
    assert.ok(/\.g-legend-hint\s*\{[^}]*color:\s*var\(--ar-muted\)/s.test(stylesCss), 'styles.css missing .g-legend-hint');
    assert.equal(/transition\s*:\s*all\b/i.test(stylesCss), false, 'styles.css must contain zero transition: all');

    // 2. GPU morph animation (@keyframes graphMorphIn + .graph-svg.is-morphing + reduced-motion guard)
    const morphKf = stylesCss.match(/@keyframes\s+graphMorphIn\s*\{([\s\S]*?)\r?\n\}/);
    assert.ok(morphKf, 'styles.css must define @keyframes graphMorphIn');
    assert.ok(/\bopacity\b/.test(morphKf[1]) && /\btransform\b/.test(morphKf[1]), '@keyframes graphMorphIn must animate opacity and transform');
    assert.equal(/\b(?:width|height|top|left|margin|padding)\s*:/i.test(morphKf[1]), false, '@keyframes graphMorphIn must animate GPU properties only');
    assert.ok(
      /\.graph-svg\.is-morphing\s*\{[^}]*animation:\s*graphMorphIn\s+220ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/s.test(stylesCss),
      'styles.css must define .graph-svg.is-morphing at 220ms cubic-bezier(0.22, 1, 0.36, 1)'
    );
    const reducedCss = (stylesCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\r?\n\}/g) || []).join('\n');
    assert.ok(
      /\.graph-svg\.is-morphing[^{]*\{[^}]*animation:\s*none\s*!important/s.test(reducedCss),
      'prefers-reduced-motion must disable .graph-svg.is-morphing'
    );

    // 3. Mascot-Stack SVG classes, dual-ring orbital guides, legend hint & preserved invariants in ui/graph.js
    for (const tok of [
      'g-cluster-node',
      'g-cluster-av-ring',
      'g-cluster-more-bg',
      'g-cluster-more-txt',
      'g-grid-bus',
      'g-orbital-ring',
      'g-legend-hint',
      'is-morphing',
      "id: 'groups'",
      "label: 'Groups'",
      'data-g-cluster',
      'renderClusterCard',
      'currentRunRoundsCount(snap)',
      '!a.is_historical',
      'timelineSteps',
      'svgEl.dataset.delegated',
    ]) {
      assert.ok(graphJs.includes(tok), 'ui/graph.js missing required token: ' + tok);
    }
    assert.ok(/isLive\s*&&\s*gState\.hideInactive/.test(graphJs), 'ui/graph.js must preserve replay bypass');

    // 4. Compiled bundle < 4 MiB, 23 WebP sprites, 0 base64 webm & v26 markers present
    assert.ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'ui/foxswarm.html must stay strictly < 4 MiB');
    assert.equal((bundleHtml.match(/data:image\/webp;base64,/g) || []).length, 23);
    assert.equal((bundleHtml.match(/data:video\/webm/g) || []).length, 0);
    for (const tok of [
      'computeStepsTrackLayout',
      'computeNetworkRingLayout',
      'g-cluster-av-ring',
      'g-cluster-more-bg',
      'g-cluster-more-txt',
      'g-grid-bus',
      'g-orbital-ring',
      'g-legend-hint',
      'graphMorphIn',
      'is-morphing',
    ]) {
      assert.ok(bundleHtml.includes(tok), 'ui/foxswarm.html missing compiled v26 token: ' + tok);
    }

    // 5. Zero em-dashes or en-dashes across v26 sources, bundle & test file
    for (const [name, txt] of [
      ['ui/styles.css', stylesCss],
      ['ui/graph.js', graphJs],
      ['ui/foxswarm.html', bundleHtml],
      ['tests/backend_core.test.mjs', testSelf],
    ]) {
      assert.equal(/[\u2013\u2014]/.test(txt), false, name + ' must contain zero em-dashes or en-dashes');
    }
  });
});

describe('FoxSwarm v27 - Overview score hiding on new request & per-run Jury evolution scoping', () => {
  function extractAppJuryHelpers(appJs) {
    const scopeMatch = appJs.match(/function\s+scopeJuryRoundsForRun\s*\([\s\S]*?\r?\n  \}/);
    const evoMatch = appJs.match(/function\s+formatJuryEvolution\s*\([\s\S]*?\r?\n  \}/);
    assert.ok(scopeMatch, 'ui/app.js must define scopeJuryRoundsForRun');
    assert.ok(evoMatch, 'ui/app.js must define formatJuryEvolution');
    const sandbox = {};
    runInNewContext(
      `${scopeMatch[0]}\n${evoMatch[0]}\nthis.scopeJuryRoundsForRun = scopeJuryRoundsForRun;\nthis.formatJuryEvolution = formatJuryEvolution;\n`,
      sandbox,
      { filename: 'ui/app.js#jury-evolution' }
    );
    return sandbox;
  }

  it('(a) hides stale Overview score immediately on any newer user request while preserving Jury score', () => {
    const chatConv = 'f7778888-1111-2222-3333-444455550001';
    const baseMs = Date.now() - 90000;
    const iso = (s) => new Date(baseMs + s * 1000).toISOString();

    const run1Id = '20261217_121000_v27_overview_score_run1';
    const run1Dir = join(fakeRunsDir, run1Id);
    mkdirSync(run1Dir, { recursive: true });
    writeFileSync(
      join(run1Dir, 'live_events.jsonl'),
      [
        { ts: iso(0), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Initial build', active_studios: ['apps_web_ui'], target_score: 93 } },
        { ts: iso(15), type: 'round_judged', data: { round: 1, min_score: 99, avg_score: 99, verdicts: [{ judge: 'R1 · Tech', score: 99, blocking_issues: [] }] } },
        { ts: iso(20), type: 'run_finished', data: { best_min_score: 99 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    // 1. Original prompt happened BEFORE run_finished -> Overview MUST show 99/100
    writeTranscript(chatConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-5), content: '/foxswarm Initial build' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(21), content: 'Completed with 99/100.' },
    ]);
    const freshDone = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(freshDone.best_min_score, 99);
    assert.equal(Boolean(freshDone.hide_overview_score), false, 'current run score must remain visible in Overview');
    assert.equal(freshDone.verdicts.length, 1);

    // 2. Plain non-/foxswarm follow-up request starts -> hide in Overview, clear top Jury, archive prior run into previous_jury_runs
    writeTranscript(chatConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-5), content: '/foxswarm Initial build' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(21), content: 'Completed with 99/100.' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(40), content: 'Adjust the graph cluster layout' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(42), tool_calls: [{ name: 'read_file', args: { Path: 'ui/graph.js' } }] },
    ]);
    const activeFollowup = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(activeFollowup.status, 'running');
    assert.equal(activeFollowup.hide_overview_score, true, 'Overview must hide previous-request score immediately');
    assert.equal(activeFollowup.current_run_jury_done, false);
    assert.equal(activeFollowup.best_min_score, null, 'v31: top Jury card must clear old score on new request');
    assert.equal(activeFollowup.verdicts.length, 0, 'v31: top Jury timeline must clear old verdicts on new request');
    assert.equal(activeFollowup.previous_jury_runs.length, 1);
    assert.equal(activeFollowup.previous_jury_runs[0].min_score, 99);
    assert.equal(activeFollowup.previous_jury_runs[0].verdicts.length, 1);
    assert.equal(activeFollowup.jury_pending_new_run, false);
    assert.notEqual(activeFollowup.etag, freshDone.etag);

    // 3. Even after direct non-Jury follow-up completes, stale old score stays hidden in Overview & archived in previous_jury_runs
    writeTranscript(chatConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-5), content: '/foxswarm Initial build' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(21), content: 'Completed with 99/100.' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(40), content: 'Adjust the graph cluster layout' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(46), content: 'Updated cleanly.' },
    ]);
    const doneFollowup = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(doneFollowup.hide_overview_score, true, 'stale score from previous request must stay hidden in Overview after unjudged follow-up');
    assert.equal(doneFollowup.current_run_jury_done, false);
    assert.equal(doneFollowup.best_min_score, null, 'v31: unjudged follow-up keeps top Jury score null');
    assert.equal(doneFollowup.verdicts.length, 0);
    assert.equal(doneFollowup.previous_jury_runs.length, 1);
    assert.equal(doneFollowup.previous_jury_runs[0].min_score, 99);

    // 4. New FoxSwarm run completes AFTER that user message -> Overview cleanly shows new 96/100
    const run2Id = '20261217_121200_v27_overview_score_run2';
    const run2Dir = join(fakeRunsDir, run2Id);
    mkdirSync(run2Dir, { recursive: true });
    writeFileSync(
      join(run2Dir, 'live_events.jsonl'),
      [
        { ts: iso(48), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: 'Graph upgrade', active_studios: ['apps_web_ui'], target_score: 93 } },
        { ts: iso(60), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }] } },
        { ts: iso(65), type: 'run_finished', data: { best_min_score: 96 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    const newRunDone = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(newRunDone.best_min_score, 96);
    assert.equal(Boolean(newRunDone.hide_overview_score), false, 'fresh score from current run must show in Overview');
  });

  it('(b) scopes Jury evolution strictly to latest_run_id (Round 1 on first-pass approval, delta only on same-run revision)', () => {
    const chatConv = 'f7778888-1111-2222-3333-444455550002';
    const baseMs = Date.now() - 180000;
    const iso = (s) => new Date(baseMs + s * 1000).toISOString();
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const { scopeJuryRoundsForRun, formatJuryEvolution } = extractAppJuryHelpers(appJs);

    const writeRun = (rid, startOff, rounds) => {
      const dir = join(fakeRunsDir, rid);
      mkdirSync(dir, { recursive: true });
      const evs = [
        { ts: iso(startOff), type: 'run_started', data: { parent_conversation_id: chatConv, raw_task: `Run ${rid}`, active_studios: ['apps_web_ui'], target_score: 93 } },
      ];
      rounds.forEach((sc, idx) => {
        evs.push({
          ts: iso(startOff + (idx + 1) * 10),
          type: 'round_judged',
          data: { round: idx + 1, min_score: sc, avg_score: sc, verdicts: [{ judge: `R${idx + 1} · Tech`, score: sc, blocking_issues: sc < 93 ? ['Fix polish'] : [] }] },
        });
      });
      evs.push({ ts: iso(startOff + rounds.length * 10 + 5), type: 'run_finished', data: { best_min_score: rounds.at(-1) } });
      writeFileSync(join(dir, 'live_events.jsonl'), evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    };

    // Run 1 (1 round: 88) + Run 2 (1 round: 95, approved on first pass)
    const run1 = '20261217_120100_v27_evo_r1';
    const run2 = '20261217_120200_v27_evo_r2';
    writeRun(run1, 0, [88]);
    writeRun(run2, 40, [95]);

    const snap2 = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(snap2.latest_run_id, run2);
    assert.equal(snap2.experiment_log.length, 2, 'cumulative experiment_log stays intact');
    assert.deepEqual(
      snap2.experiment_log.map((r) => [r.source_run_id, r.round, r.run_round, r.min_score]),
      [
        [run1, 1, 1, 88],
        [run2, 2, 1, 95],
      ]
    );
    const scoped2 = scopeJuryRoundsForRun(snap2.experiment_log, snap2.latest_run_id);
    assert.equal(scoped2.length, 1);
    assert.equal(scoped2[0].source_run_id, run2);
    const evo2 = formatJuryEvolution(snap2.experiment_log, snap2.verdicts, snap2.latest_run_id);
    assert.ok(evo2.includes('Round 1'), `first-pass approval in continuous chat must show Round 1, got: ${evo2}`);
    assert.equal(evo2.includes('88'), false, 'must never compare against first launch of chat');
    assert.equal(evo2.includes('Round 2'), false, 'must not display cumulative round index');

    // Run 3 genuinely triggers a revision: Round 1 (86) -> Round 2 (94)
    const run3 = '20261217_120300_v27_evo_r3';
    writeRun(run3, 80, [86, 94]);
    const snap3 = core.getRunSnapshot(`chat_${chatConv}`);
    assert.equal(snap3.latest_run_id, run3);
    const evo3 = formatJuryEvolution(snap3.experiment_log, snap3.verdicts, snap3.latest_run_id);
    assert.ok(evo3.includes('86 → 94') && evo3.includes('(+8)'), `same-run revision must show 86 -> 94 (+8), got: ${evo3}`);
    assert.equal(evo3.includes('88'), false, 'must not compare against older run1 score 88');

    // Standalone run without source_run_id continues to work identically
    const singleEvo = formatJuryEvolution([{ round: 1, min_score: 94 }], [{ score: 94 }], null);
    assert.ok(singleEvo.includes('Round 1'), `standalone 1-round run must show Round 1, got: ${singleEvo}`);
    const multiEvo = formatJuryEvolution([{ round: 1, min_score: 84 }, { round: 2, min_score: 95 }], [{ score: 95 }], null);
    assert.ok(multiEvo.includes('84 → 95') && multiEvo.includes('(+11)'), `standalone 2-round run must show 84 -> 95 (+11), got: ${multiEvo}`);
  });

  it('(c) verifies compiled bundle & sources include v27 fixes with zero long dashes', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const backendMjs = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');
    const testSelf = readFileSync(join(pluginRoot, 'tests', 'backend_core.test.mjs'), 'utf8');

    assert.ok(appJs.includes('hide_overview_score') && appJs.includes('scopeJuryRoundsForRun') && appJs.includes('latestRunId'));
    assert.ok(backendMjs.includes('hide_overview_score') && backendMjs.includes('hasNewUserTurnAfter') && backendMjs.includes('run_round'));
    assert.ok(bundleHtml.includes('hide_overview_score') && bundleHtml.includes('scopeJuryRoundsForRun') && bundleHtml.includes('latestRunId'));
    assert.ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024);
    assert.equal((bundleHtml.match(/data:image\/webp;base64,/g) || []).length, 23);
    assert.equal((bundleHtml.match(/data:video\/webm/g) || []).length, 0);

    for (const [name, txt] of [
      ['shared/backend_core.mjs', backendMjs],
      ['ui/app.js', appJs],
      ['ui/foxswarm.html', bundleHtml],
      ['tests/backend_core.test.mjs', testSelf],
    ]) {
      assert.equal(/[\u2013\u2014]/.test(txt), false, name + ' must contain zero em-dashes or en-dashes');
    }
  });
});

describe('FoxSwarm v28 - Scope, solo, scale & bundle', () => {
  const { equal: eq, notEqual: neq, deepEqual: deq, ok } = assert;
  const DIR = 'stage_1_director', TRK = 'stage_2_compete_1', CO = 'coordinator', RN = 'running', OR = { role: 'Orchestrator' };
  const PFX = 'f8889999-1111-2222-3333-44445555000', no = () => {}, one = () => 1;
  const graphSrc = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
  const iso = (s) => new Date(Date.now() - 2400000 + s * 1000).toISOString();
  const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const inR = (v, lo, hi) => v >= lo && v <= hi;
  const ag = (id, raw_stage, source_run_id = 'run_1', status = 'done', x) => ({ id, raw_stage, role: id, status, source_run_id, ...x });
  const sn = (run_id, agents, x) => ({ run_id, etag: run_id, status: 'done', runs_count: 1, experiment_log: [], current_run_rounds: 0, agents, ...x });
  const byId = (s, id) => s.agents.find((a) => a.id === id);

  function createGraphVm() {
    const hit = (n, s) => (s[0] === '[' ? n._a.has(s.slice(1, -1)) : n.classList.contains(s.slice(1)));
    const mkEl = (id = '') => {
      const cs = new Set(), _a = new Map(), _e = new Map();
      return {
        id, dataset: {}, _a, _e, children: [], innerHTML: '', style: { setProperty: no }, getBoundingClientRect: () => ({}), focus: no, remove: no,
        classList: { add: (...x) => x.forEach((c) => cs.add(c)), remove: (...x) => x.forEach((c) => cs.delete(c)), contains: (c) => cs.has(c), toggle: (c, f = !cs.has(c)) => (f ? cs.add(c) : cs.delete(c), !!f) },
        setAttribute(k, v) { _a.set(k, `${v}`); if (k === 'data-graph-scope') this.dataset.graphScope = `${v}`; if (/^(src|value|max)$/.test(k)) this[k] = `${v}`; },
        getAttribute(k) { return (k === 'src' && this.src) || _a.get(k) || null; },
        appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
        querySelectorAll(s) { return this.children.filter((c) => hit(c, s)); }, querySelector(s) { return this.children.find((c) => hit(c, s)) || null; },
        addEventListener(t, f) { (_e.get(t) || _e.set(t, []).get(t)).push(f); },
        click() { for (let c = this; c; c = c.parentElement) (c._e.get('click') || []).forEach((f) => f({ type: 'click', target: this, preventDefault: no, stopPropagation: no })); },
        closest(s) { for (let c = this; c; c = c.parentElement) if (hit(c, s)) return c; return null; },
      };
    };
    const els = {}, E = (id) => (els[id] ||= mkEl(id)), clk = (id) => E(id).click(), hid = (id) => E(id).classList.contains('hidden');
    [['panel-graph', 'panel', 'is-active'], ['gScopeControl', 'seg-control', 'graph-scope-seg', 'hidden'], ['graphEmptyNote', 'hidden'], ['graphMessageCard', 'hidden']].forEach(([k, ...c]) => E(k).classList.add(...c));
    E('graphStage').clientWidth = 436; E('graphStage').appendChild(E('arenaGraphSvg'));
    [['gScopeCurrent', 'current', 'true'], ['gScopeHistory', 'history', 'false']].forEach(([k, v, p]) => { const b = E(k); b.setAttribute('data-graph-scope', v); b.setAttribute('aria-pressed', p); E('gScopeControl').appendChild(b); });
    const intervals = [], win = { ARENA_MASCOTS: { repos: 'r' }, matchMedia: () => ({ matches: false }) };
    runInNewContext(graphSrc, { window: win, globalThis: win, console, getComputedStyle: () => ({ paddingLeft: 8, paddingRight: 8 }), document: { activeElement: null, getElementById: E, createElement: mkEl }, requestAnimationFrame: one, setTimeout: one, cancelAnimationFrame: no, clearTimeout: no, clearInterval: no, setInterval: (_f, ms) => intervals.push(ms) }, { filename: 'ui/graph.js' });
    const api = win.ArenaGraph || {}, ctrl = api.create({ getMascot: (a) => ({ key: a?.id, src: 'd', tile: '#000', shortRole: 'A' }), shortName: String, isSleeping: (a) => a?.status !== RN, explainMessage: () => '' });
    const svgInfo = () => { const html = E('arenaGraphSvg').innerHTML; return { html, h: +E('arenaGraphSvg').getAttribute('height'), geo: parseSvg(html) }; };
    return { api, ctrl, E, clk, hid, intervals, svgInfo };
  }

  function parseSvg(svg) {
    const cols = [...svg.matchAll(/data-g-col-title="([^"]+)"[^>]*\bx="([-\d.]+)"/g)].map(([, lane, x]) => ({ lane, cx: +x }));
    const nodes = [...svg.matchAll(/<g\b([^>]*\bclass="([^"]*\bg-node\b[^"]*)"[^>]*)>([\s\S]*?)<\/g>/g)].flatMap(([, a, cls, body]) => {
      const b = /\bg-node-box\b[^"]*"[^>]*\bx="([-\d.]+)"[^>]*\by="([-\d.]+)"[^>]*\bwidth="([-\d.]+)"[^>]*\bheight="([-\d.]+)"/.exec(body);
      if (!b) return [];
      const [x, y, w, h] = b.slice(1, 5).map(Number), cx = x + w / 2, cid = /data-g-cluster="([^"]+)"/.exec(a)?.[1] || null;
      return [{ id: /data-g-agent="([^"]+)"/.exec(a)?.[1] || null, cid, isC: !!cid, hub: /\bis-hub\b/.test(cls), act: /\bis-active\b/.test(cls), x, y, w, h, lane: cols.length ? cols.reduce((p, c) => (Math.abs(cx - c.cx) < Math.abs(cx - p.cx) ? c : p)).lane : null }];
    });
    return { cols, nodes, curEdges: (svg.match(/<path\b[^>]*class="[^"]*\bg-edge\b[^"]*\bis-cur\b/g) || []).length };
  }

  function partLane(fn, items, laneId) {
    const r = /lane/i.test(`${fn}`.match(/\(\s*([^,)=]+)/)?.[1] || '') ? fn(laneId, items) : fn(items, laneId), a = Array.isArray(r) ? r : r?.items;
    return a ? { pinned: a.filter((x) => !x?.is_cluster), clusters: a.filter((x) => x?.is_cluster) } : { pinned: r?.pinned || [], clusters: r?.clusters || r?.groups || r?.stacks || [] };
  }

  function writeRun(rid, conv, off, specs, sc) {
    const ev = (dt, type, data) => JSON.stringify({ ts: iso(off + dt), type, data });
    mkdirSync(join(fakeRunsDir, rid), { recursive: true });
    const out = [ev(0, 'run_started', { parent_conversation_id: conv, raw_task: rid })];
    specs.forEach(([agent_key, stage_id, run], i) => { const d = { agent_key, stage_id, role: agent_key }; out.push(ev(i * 2 + 2, 'agent_started', d)); if (!run) out.push(ev(i * 2 + 4, 'agent_finished', { ...d, ok: true })); });
    if (sc != null) out.push(ev(22, 'round_judged', { round: 1, min_score: sc, avg_score: sc, verdicts: [{ judge: 'R1', score: sc }] }), ev(25, 'run_finished', { best_min_score: sc }));
    writeFileSync(join(fakeRunsDir, rid, 'live_events.jsonl'), `${out.join('\n')}\n`, 'utf8');
  }

  it('(a) backend solo, follow-up & run_order_map', () => {
    const conv = `${PFX}1`, child = `${PFX}2`, snap = () => core.getRunSnapshot(`chat_${conv}`), rd = (Path) => [{ name: 'read_file', args: { Path } }];
    const q = (c, s, content, tool_calls, ex = []) => writeTranscript(c, [{ step_index: 1, type: 'USER_INPUT', created_at: iso(s), content }, { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(s + 2), tool_calls }, ...ex]);
    const rids = [1, 2, 3].map((i) => `20261217_130${i}00_v28_r${i}`);
    rids.forEach((id, i) => writeRun(id, conv, i * 40, [['s1_dir', CO], ['s2_c1', TRK]], [88, 92, 95][i]));
    const base = snap(), order = { [rids[0]]: 1, [rids[1]]: 2, [rids[2]]: 3 };
    deq([base.runs_count, base.run_order_map, !!base.is_solo_turn], [3, order, false]);

    q(conv, 130, 'Fix spacing', rd('ui/styles.css'));
    const solo = snap(), sL = byId(solo, 'live_lead');
    deq([solo.status, solo.is_solo_turn, sL?.source_run_id, sL?.is_solo_turn, solo.run_order_map, !!byId(solo, 's2_c1')?.is_historical, solo.jury_pending_new_run, solo.current_run_jury_done, solo.hide_overview_score, solo.best_min_score, solo.verdicts.length, solo.previous_jury_runs.length, solo.previous_jury_runs[0]?.min_score], [RN, true, '__solo_live__', true, order, true, false, false, true, null, 0, 3, 95]);
    neq(solo.etag, base.etag);

    q(child, 142, 'Audit', rd('ui/styles.css'));
    q(conv, 138, 'Fix spacing', [{ name: 'invoke_subagent', args: { Role: 'Auditor' } }], [{ step_index: 3, type: 'GENERIC', created_at: iso(141), content: `Created the following subagent: {"conversationId": "${child}"}` }]);
    const fu = snap(), fL = byId(fu, 'live_lead');
    deq([fu.is_solo_turn, fL?.source_run_id, !!fL?.is_solo_turn, fu.agents.find((a) => a.conversation_id === child)?.source_run_id, !!byId(fu, 's2_c1')?.is_historical], [false, '__live_followup__', false, '__live_followup__', true]);
    neq(fu.etag, solo.etag);

    q(conv, 170, '/foxswarm Toolbar', rd('ui/shell.html'));
    const cyc = snap();
    deq([cyc.jury_pending_new_run, cyc.best_min_score, cyc.current_run_rounds, byId(cyc, 's2_c1')?.is_historical], [true, null, 0, true]);
  });

  it('(b) VM scope, solo copy, Run X/Y, edges, Play & Hide inactive', () => {
    const { api, ctrl, E, clk, hid, intervals, svgInfo } = createGraphVm();
    const curE = () => svgInfo().geo.curEdges, has = (t) => E('graphMessageCard').innerHTML.includes(t), H = { is_historical: true };
    const cont = (runs_count, run_order_map, x) => ({ status: RN, is_continuous_chat: true, runs_count, run_order_map, ...x });
    ['computeStepsTrackLayout', 'computeNetworkRingLayout', 'partitionLaneForSteps', 'computePlayIntervalMs', 'canConnectCrossRun', 'scopeGraphAgents'].forEach((fn) => eq(typeof api[fn], 'function', fn));
    ok([1, 30].every((n) => api.computePlayIntervalMs(n) > 350) && [31, 200].every((n) => inR(api.computePlayIntervalMs(n), 250, 350)));

    const [sL, fL, fS, r1P, r1T, r2T] = [['live_lead', CO, '__solo_live__', RN, { is_solo_turn: true, ...OR }], ['live_lead', CO, '__live_followup__', RN, OR], ['sub_1', 'subagent', '__live_followup__', RN], ['r1_p', DIR, 'run_1', 'done', H], ['r1_t', TRK, 'run_1', 'done', H], ['r2_t', TRK, 'run_2', RN]].map((a) => ag(...a));
    deq([[r1P, r1T], [r1P, r2T], [sL, r1T], [sL, { id: 'old' }], [fL, fS], [fL, r1T], [{ id: 'a' }, { id: 'b' }]].map(([a, b]) => api.canConnectCrossRun(a, b)), [true, false, false, false, true, false, true]);

    const ids = (s, m) => { const r = api.scopeGraphAgents(s, m); return Array.from(Array.isArray(r) ? r : r?.agents || [], (a) => a.id); };
    const multi = sn('chat_vm', [sL, ag('r3_t', TRK, 'run_3'), ag('r2_t', TRK, 'run_2', 'done', H), r1P, r1T, ag('ghost', 'stage_2_compete_2', 'run_3', 'pending', { is_planned: true })], cont(3, { run_1: 1, run_2: 2, run_3: 3 }, { is_solo_turn: true }));
    deq([ids(multi, 'current'), ids(multi, 'history'), ids({ ...multi, is_solo_turn: false, agents: [fL, fS, r1P, r1T] }, 'current')], [['live_lead'], ['r1_p', 'r1_t', 'r2_t', 'r3_t', 'live_lead'], ['live_lead', 'sub_1']]);

    ctrl.update(sn('single_1', [ag('p1', DIR, 'single_1'), ag('t1', TRK, 'single_1')], { run_order_map: { single_1: 1 } }));
    ok(hid('gScopeControl'));
    ctrl.update(multi);
    deq([hid('gScopeControl'), svgInfo().geo.nodes.filter((n) => n.id).map((n) => n.id), curE()], [false, ['live_lead'], 0]);
    ok(has('Direct action · No sub-agents') && has('Stage: Prep · Direct turn'));

    clk('gScopeHistory'); ok(E('gScopeHistory').getAttribute('aria-pressed') === 'true' && !curE());
    [['gStart', 'Run 1/3'], ['gNext'], ['gNext', 'Run 2/3'], ['gNext', 'Run 3/3'], ['gLive']].forEach(([b, t]) => { clk(b); if (t) ok(has(t)); });

    ctrl.update(sn('chat_x', [r1P, r2T], cont(2, { run_1: 1, run_2: 2 })));
    clk('gScopeHistory'); ok(!curE()); clk('gViewNetwork'); ok(!curE()); clk('gViewSteps');
    ctrl.update(sn('chat_s', [ag('r2_p', DIR, 'run_2'), r2T], cont(1, { run_2: 1 })));
    ok(curE() >= 1);

    const mkN = (id, n) => sn(id, times(n, (i) => ag(`a${i}`, i ? TRK : DIR, id)));
    ctrl.update(mkN('p6', 6)); clk('gHideInactive'); ok(hid('arenaGraphSvg') && !hid('graphEmptyNote'));
    clk('gStart'); ok(!hid('arenaGraphSvg') && hid('graphEmptyNote'));
    clk('gLive'); ok(hid('arenaGraphSvg')); clk('gHideInactive');
    clk('gPlay'); ok(intervals.at(-1) > 350); clk('gPlay'); clk('gLive');
    ctrl.update(mkN('p35', 35)); clk('gPlay'); ok(inR(intervals.at(-1), 250, 350));
    ctrl.destroy();
  });

  it('(c) 200-agent / 25-run stacks & Network cap', () => {
    const conv = `${PFX}3`, runIds = times(25, (i) => {
      const r = i + 1, p = `${r}`.padStart(2, '0'), rid = `20261217_1320${p}_v28_ld_${p}`, L = r === 25;
      writeRun(rid, conv, r * 60, [[`p${r}`, L ? CO : DIR, L], ...times(4, (j) => [`t${r}_${j}`, `stage_2_compete_${j + 1}`, L && j === 3]), [`g${r}`, 'stage_2_semi_1', L], [`c${r}`, 'stage_2_synth', L], [`j${r}`, 'stage_3_judge_1', L]], L ? null : 94);
      return rid;
    });
    const loadSnap = core.getRunSnapshot(`chat_${conv}`);
    ok(loadSnap && loadSnap.runs_count === 25 && loadSnap.run_order_map && loadSnap.agents.length >= 200 && runIds.every((rid, i) => loadSnap.run_order_map[rid] === i + 1));

    const { api, ctrl, E, clk, intervals, svgInfo } = createGraphVm(), mkS = (n, p) => times(n, (i) => ag(`${p}${i}`, DIR));
    eq(api.computeNetworkRingLayout(200, 1440).mode, 'stacked');
    eq(partLane(api.partitionLaneForSteps, mkS(4, 's'), 'prep').clusters.length, 0);
    const part = partLane(api.partitionLaneForSteps, [...mkS(24, 'b'), ag('live_lead', CO, 'run_1', 'paused', OR)], 'prep');
    ok(inR(part.clusters.length, 1, 6) && part.pinned.some((a) => a.id === 'live_lead'));
    eq(part.clusters.reduce((s, c) => s + (c.members?.length ?? c.length), part.pinned.length), 25);

    ctrl.update(loadSnap); clk('gScopeHistory');
    for (const sw of [436, 1456]) {
      E('graphStage').clientWidth = sw; clk('gViewSteps'); ctrl.update({ ...loadSnap, etag: `ld_${sw}` });
      const st = svgInfo();
      ok(!/\bNaN\b|Infinity/.test(st.html) && inR(st.h, 101, 850) && st.geo.cols.length === 5, `Steps ${sw}`);
      for (const lid of ['prep', 'tracks', 'groups', 'champion', 'jury']) {
        const ln = st.geo.nodes.filter((n) => n.lane === lid).sort((a, b) => a.y - b.y), cls = ln.filter((n) => n.isC);
        ok(inR(cls.length, 1, 6) && (lid === 'tracks' ? ln.some((n) => n.act) : !ln[0].isC && ln[0].act), `Steps ${sw} ${lid}`);
        for (let i = 1; i < ln.length; i++) ok(ln[i - 1].y + ln[i - 1].h + (ln[i - 1].isC ? 2.5 : 0) <= ln[i].y, `overlap ${lid}`);
      }
      clk('gViewNetwork');
      const net = svgInfo(), outer = net.geo.nodes.filter((n) => !n.hub), trk = outer.filter((n) => n.isC && /tracks/i.test(n.cid || ''));
      ok(!/\bNaN\b|Infinity/.test(net.html) && inR(net.h, 101, 950) && net.geo.nodes.filter((n) => n.hub).length === 1 && inR(outer.length, 1, 10) && inR(trk.length, 1, 6), `Net ${sw}`);
    }
    clk('gPlay'); ok(inR(intervals.at(-1), 250, 350));
    ctrl.destroy();
  });

  it('(d) bundle, WebP, DOM/CSS & 0 long dashes', () => {
    const hasAll = (s, ks) => ks.every((k) => s.includes(k));
    const files = [['shared', 'backend_core.mjs'], ['ui', 'shell.html'], ['ui', 'styles.css'], ['ui', 'graph.js'], ['ui', 'app.js'], ['ui', 'foxswarm.html'], ['tests', 'backend_core.test.mjs']].map((p) => [p.at(-1), readFileSync(join(pluginRoot, ...p), 'utf8')]);
    const [bJs, sh, css, gJs, , bun] = files.map((f) => f[1]);
    ok(statSync(bundleHtmlPath).size < 4194304 && (bun.match(/data:image\/webp;base64,/g) || []).length === 23 && !bun.includes('data:video/webm'));
    ok([sh, bun].every((h) => hasAll(h, ['id="gScopeControl"', 'graph-scope-seg', 'id="gScopeCurrent"', 'data-graph-scope="current"', 'id="gScopeHistory"', 'data-graph-scope="history"'])));
    ok(css.includes('.graph-scope-seg') && !/transition\s*:\s*all\b/i.test(css));
    ok(hasAll(bJs, ['is_solo_turn', '__solo_live__', '__live_followup__', 'run_order_map']));
    ok([gJs, bun].every((s) => hasAll(s, ['partitionLaneForSteps', 'computePlayIntervalMs', 'canConnectCrossRun', 'scopeGraphAgents', 'Direct action · No sub-agents', 'Direct turn']) && /Math\.max\(\s*10\s*,\s*Math\.ceil\(/.test(s)));
    files.forEach(([l, txt]) => eq(/[\u2013\u2014]/.test(txt), false, `${l} dash`));
  });
});

describe('FoxSwarm v29 - 8 lifecycles, cancel->relaunch recovery & 300px viewport invariants', () => {
  const { equal: eq, notEqual: neq, deepEqual: deq, ok } = assert;
  const PFX = 'f9990000-1111-2222-3333-44445555000', DIR = 'stage_1_director', TRK = 'stage_2_compete_1', CO = 'coordinator', RN = 'running';
  const iso = (s) => new Date(Date.now() - 1800000 + s * 1000).toISOString();
  const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const ag = (id, raw_stage, source_run_id = 'run_1', status = 'done', x) => ({ id, raw_stage, role: id, status, source_run_id, ...x });
  const sn = (run_id, agents, x) => ({ run_id, etag: run_id, status: 'done', runs_count: 1, experiment_log: [], current_run_rounds: 0, agents, ...x });
  const putEv = (rid, rows) => { mkdirSync(join(fakeRunsDir, rid), { recursive: true }); writeFileSync(join(fakeRunsDir, rid, 'live_events.jsonl'), rows.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'); };

  function makeVm() {
    const no = () => {}, one = () => 1, hit = (n, s) => (s[0] === '[' ? n._a.has(s.slice(1, -1)) : n.classList.contains(s.slice(1)));
    const mkEl = (id = '') => {
      const cs = new Set(), _a = new Map(), _e = new Map();
      return {
        id, dataset: {}, _a, _e, children: [], innerHTML: '', disabled: false, style: { setProperty: no }, getBoundingClientRect: () => ({}), focus: no, remove: no,
        classList: { add: (...x) => x.forEach((c) => cs.add(c)), remove: (...x) => x.forEach((c) => cs.delete(c)), contains: (c) => cs.has(c), toggle: (c, f = !cs.has(c)) => (f ? cs.add(c) : cs.delete(c), !!f) },
        setAttribute(k, v) { _a.set(k, `${v}`); if (k === 'data-graph-scope') this.dataset.graphScope = `${v}`; if (/^(src|value|max)$/.test(k)) this[k] = `${v}`; },
        getAttribute(k) { return (k === 'src' && this.src) || _a.get(k) || null; },
        appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
        querySelectorAll(s) { return this.children.filter((c) => hit(c, s)); }, querySelector(s) { return this.children.find((c) => hit(c, s)) || null; },
        addEventListener(t, f) { (_e.get(t) || _e.set(t, []).get(t)).push(f); },
        click() { for (let c = this; c; c = c.parentElement) (c._e.get('click') || []).forEach((f) => f({ type: 'click', target: this, preventDefault: no, stopPropagation: no })); },
        closest(s) { for (let c = this; c; c = c.parentElement) if (hit(c, s)) return c; return null; },
      };
    };
    const els = {}, E = (id) => (els[id] ||= mkEl(id)), clk = (id) => E(id).click(), hid = (id) => E(id).classList.contains('hidden');
    [['panel-graph', 'panel', 'is-active'], ['gScopeControl', 'seg-control', 'graph-scope-seg', 'hidden'], ['graphEmptyNote', 'hidden'], ['graphMessageCard', 'hidden']].forEach(([k, ...c]) => E(k).classList.add(...c));
    E('graphStage').clientWidth = 436; E('graphStage').appendChild(E('arenaGraphSvg'));
    [['gScopeCurrent', 'current', 'true'], ['gScopeHistory', 'history', 'false']].forEach(([k, v, p]) => { const b = E(k); b.setAttribute('data-graph-scope', v); b.setAttribute('aria-pressed', p); E('gScopeControl').appendChild(b); });
    let cleared = 0, tid = 1; const intervals = [], win = { ARENA_MASCOTS: { repos: 'r', directeur_sleep: 'ds' }, matchMedia: () => ({ matches: false }) };
    runInNewContext(readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8'), {
      window: win, globalThis: win, console, getComputedStyle: () => ({ paddingLeft: 8, paddingRight: 8 }),
      document: { activeElement: null, getElementById: E, createElement: mkEl }, requestAnimationFrame: one, setTimeout: one, cancelAnimationFrame: no, clearTimeout: no,
      setInterval: (_f, ms) => { intervals.push(ms); return tid++; }, clearInterval: () => { cleared += 1; },
    }, { filename: 'ui/graph.js' });
    const ctrl = win.ArenaGraph.create({ getMascot: (a, slp) => ({ key: `${a?.id || 'm'}${slp ? '_s' : ''}`, src: slp ? 's.webp' : 'a.webp', tile: '#111', shortRole: 'A' }), shortName: (s) => String(s || 'A'), isSleeping: (a, s) => s?.status === 'cancelled' || a?.status !== RN, explainMessage: (a) => a?.detail_fr || 'Work' });
    const parseBoxes = () => {
      const html = E('arenaGraphSvg').innerHTML, w = +E('arenaGraphSvg').getAttribute('width');
      const cols = [...html.matchAll(/data-g-col-title="([^"]+)"[^>]*\bx="([-\d.]+)"/g)].map(([, lane, x]) => ({ lane, cx: +x }));
      const nodes = [...html.matchAll(/<g\b([^>]*\bclass="([^"]*\bg-node\b[^"]*)"[^>]*)>([\s\S]*?)<\/g>/g)].flatMap(([, a, cls, body]) => {
        const b = /\bg-node-box\b[^"]*"[^>]*\bx="([-\d.]+)"[^>]*\by="([-\d.]+)"[^>]*\bwidth="([-\d.]+)"[^>]*\bheight="([-\d.]+)"/.exec(body);
        if (!b) return [];
        const [x, y, bw, bh] = b.slice(1, 5).map(Number), cx = x + bw / 2, cid = /data-g-cluster="([^"]+)"/.exec(a)?.[1] || null;
        return [{ id: /data-g-agent="([^"]+)"/.exec(a)?.[1] || null, cid, isC: !!cid, act: /\bis-active\b/.test(cls), x, y, w: bw, h: bh, imgs: (body.match(/<image\b/g) || []).length, tight: body.includes('is-tight'), lane: cols.length ? cols.reduce((p, c) => (Math.abs(cx - c.cx) < Math.abs(cx - p.cx) ? c : p)).lane : null }];
      });
      return { html, w, cols, nodes };
    };
    return { ctrl, E, clk, hid, intervals, getCleared: () => cleared, parseBoxes };
  }

  function stripHoverBlocks(css) {
    let out = '', last = 0, m; const re = /@media\s*\(\s*hover\s*:\s*hover\s*\)\s*\{/g;
    while ((m = re.exec(css))) {
      out += css.slice(last, m.index);
      let i = re.lastIndex, d = 1;
      while (i < css.length && d > 0) { if (css[i] === '{') d++; else if (css[i] === '}') d--; i++; }
      last = re.lastIndex = i;
    }
    return out + css.slice(last);
  }

  it('(a) backend lifecycles: empty isolation, active launch, follow-up, solo turn, cancel -> re-launch recovery', () => {
    const [cEmpty, cLive, cFlow, cChild, cCan] = [1, 2, 3, 4, 5].map((i) => `${PFX}${i}`);
    deq(core.resolveRunsForConversation(cEmpty), []);
    writeTranscript(cEmpty, [{ step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'Plain chat' }]);
    deq(core.resolveRunsForConversation(cEmpty), []);

    writeTranscript(cLive, [{ step_index: 1, type: 'USER_INPUT', created_at: iso(5), content: '/foxswarm Audit viewports' }]);
    eq(core.resolveRunsForConversation(cLive)[0]?.run_id, `live_${cLive}`);
    eq(core.buildLiveConversationSnapshot(cLive).status, RN);

    putEv('20261217_140100_v29_base', [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: cFlow, raw_task: 'Base UI', target_score: 93 } },
      { ts: iso(5), type: 'agent_started', data: { agent_key: 's2_1', stage_id: TRK, role: 'W1 · UI' } },
      { ts: iso(10), type: 'agent_finished', data: { agent_key: 's2_1', stage_id: TRK, role: 'W1 · UI', ok: true } },
      { ts: iso(15), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }] } },
      { ts: iso(20), type: 'run_finished', data: { best_min_score: 96 } },
    ]);
    writeTranscript(cFlow, [{ step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: 'Fix 300px' }, { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(42), tool_calls: [{ name: 'read_file', args: { Path: 'ui/styles.css' } }] }]);
    const solo = core.getRunSnapshot(`chat_${cFlow}`);
    deq([solo.status, solo.is_solo_turn, solo.hide_overview_score, solo.best_min_score, solo.previous_jury_runs?.[0]?.min_score], [RN, true, true, null, 96]);

    writeTranscript(cChild, [{ step_index: 1, type: 'USER_INPUT', created_at: iso(52), content: 'Audit' }, { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(54), tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }] }]);
    writeTranscript(cFlow, [{ step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: 'Delegate' }, { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(51), tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Auditor' } }] }, { step_index: 3, type: 'GENERIC', created_at: iso(52), content: `Created the following subagent: {"conversationId": "${cChild}"}` }]);
    const fu = core.getRunSnapshot(`chat_${cFlow}`);
    deq([fu.is_solo_turn, fu.agents.some((a) => a.source_run_id === '__live_followup__')], [false, true]);

    putEv('20261217_140200_v29_cancel', [{ ts: iso(0), type: 'run_started', data: { parent_conversation_id: cCan, raw_task: 'Cancel test' } }, { ts: iso(3), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: TRK, role: 'W1 · Cancel' } }, { ts: iso(8), type: 'run_finished', data: { status: 'cancelled' } }]);
    const cSnap = core.getRunSnapshot(`chat_${cCan}`);
    deq([cSnap.status, cSnap.live_bar.active_agents_count, cSnap.agents.some((a) => a.status === RN)], ['cancelled', 0, false]);

    const r2 = '20261217_140300_v29_relaunch';
    putEv(r2, [{ ts: iso(30), type: 'run_started', data: { parent_conversation_id: cCan, raw_task: 'Relaunch' } }, { ts: iso(33), type: 'agent_started', data: { agent_key: 's2_r2', stage_id: TRK, role: 'W1 · Fresh' } }]);
    const rec = core.getRunSnapshot(`chat_${cCan}`);
    deq([rec.status, rec.latest_run_id, rec.runs_count, rec.agents.find((a) => a.id === 's2_r2')?.status, rec.agents.find((a) => a.id === 's2_c1')?.is_historical], [RN, r2, 2, RN, true]);
    neq(rec.etag, cSnap.etag);
  });

  it('(b) VM cancel cleanup, re-launch Live recovery, solo replay guard, idle replay & app helpers', () => {
    const { ctrl, E, clk, hid, intervals, getCleared, parseBoxes } = makeVm();
    const cont = { is_continuous_chat: true, runs_count: 2, run_order_map: { r1: 1, r2: 2 } };
    ctrl.update(sn('chat_v29', [ag('p1', DIR, 'r1', 'done'), ag('t1', TRK, 'r1', RN)], { ...cont, status: 'cancelled', latest_run_id: 'r1', etag: 'e1' }));
    deq([parseBoxes().nodes.filter((n) => n.act).length, E('gLive').classList.contains('is-active-live'), E('graphMessageCard').innerHTML.includes('is-shimmer')], [0, false, false]);

    clk('gHideInactive'); ok(hid('arenaGraphSvg') && !hid('graphEmptyNote'));
    clk('gStart'); ok(!hid('arenaGraphSvg') && hid('graphEmptyNote') && E('gLive').getAttribute('aria-pressed') === 'false');
    clk('gHideInactive');
    ctrl.update(sn('chat_v29', [ag('p1', DIR, 'r1', 'done', { is_historical: true }), ag('p2', DIR, 'r2', 'done'), ag('t2', TRK, 'r2', RN)], { ...cont, status: RN, latest_run_id: 'r2', jury_pending_new_run: true, etag: 'e2' }));
    ok(E('gLive').getAttribute('aria-pressed') === 'true' && E('gLive').classList.contains('is-active-live') && parseBoxes().nodes.some((n) => n.id === 't2' && n.act));

    clk('gStart');
    ctrl.update(sn('chat_v29', [ag('live_lead', CO, '__solo_live__', RN, { is_solo_turn: true, role: 'Orchestrator' }), ag('t2', TRK, 'r2', 'done')], { ...cont, status: RN, latest_run_id: 'r2', is_solo_turn: true, etag: 'e3' }));
    deq([E('gLive').getAttribute('aria-pressed'), E('gSlider').disabled, E('graphMessageCard').innerHTML.includes('Direct action · No sub-agents')], ['true', true, true]);

    ctrl.update(sn('idle_run', times(6, (i) => ag(`n${i}`, i ? TRK : DIR, 'idle_run', 'done')), { status: 'paused', etag: 'e4' }));
    clk('gPlay'); const c0 = getCleared(); ctrl.reset();
    ok(intervals.length >= 1 && getCleared() > c0 && hid('gScopeControl'));
    ctrl.destroy();

    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const pick = (name) => appJs.match(new RegExp(`function\\s+${name}\\s*\\([\\s\\S]*?\\r?\\n  \\}`))?.[0];
    const sb = {};
    runInNewContext(`${pick('isAgentActivelyRunning')}\n${pick('isAgentSleeping')}\n${pick('isNewLaunchTransition')}\n${pick('effectiveTaskStatus')}\nObject.assign(this,{isAgentActivelyRunning,isAgentSleeping,isNewLaunchTransition,effectiveTaskStatus});`, sb);
    deq([sb.isAgentActivelyRunning({ status: RN }, { status: 'cancelled' }), sb.isAgentSleeping({ status: RN }, { status: 'cancelled' }), sb.effectiveTaskStatus('in_progress', { status: 'cancelled' }), sb.effectiveTaskStatus('in_progress', { status: 'paused' }), sb.effectiveTaskStatus('in_progress', { status: RN }), sb.effectiveTaskStatus('done', { status: 'cancelled' })], [false, true, 'pending', 'pending', 'in_progress', 'done']);
    deq([sb.isNewLaunchTransition({ run_id: 'chat_a', status: 'cancelled', latest_run_id: 'r1' }, { run_id: 'chat_a', status: RN, latest_run_id: 'r1' }), sb.isNewLaunchTransition({ run_id: 'chat_a', status: 'done', latest_run_id: 'r1' }, { run_id: 'chat_a', status: RN, latest_run_id: 'r2' }), sb.isNewLaunchTransition({ run_id: 'chat_a', status: RN, latest_run_id: 'r1' }, { run_id: 'chat_a', status: RN, latest_run_id: 'r1' })], [true, true, false]);
  });

  it('(c) 300px ultra-narrow through 1440px SVG geometry on 200-agent History (zero clipping/overlap)', () => {
    const { ctrl, E, clk, parseBoxes } = makeVm(), runOrder = {}, bigAgents = [];
    for (let r = 1; r <= 25; r++) {
      const rid = `run_${r}`, L = r === 25, h = !L; runOrder[rid] = r;
      bigAgents.push(ag(`p_${r}`, L ? CO : DIR, rid, L ? RN : 'done', { is_historical: h }), ...times(4, (j) => ag(`t_${r}_${j}`, `stage_2_compete_${j + 1}`, rid, L && j === 3 ? RN : 'done', { is_historical: h })), ag(`g_${r}`, 'stage_2_semi_1', rid, L ? RN : 'done', { is_historical: h }), ag(`c_${r}`, 'stage_2_synth', rid, L ? RN : 'done', { is_historical: h }), ag(`j_${r}`, 'stage_3_judge_1', rid, L ? RN : 'done', { is_historical: h }));
    }
    const bigSnap = sn('chat_200', bigAgents, { status: RN, is_continuous_chat: true, runs_count: 25, run_order_map: runOrder });
    ctrl.update(bigSnap); clk('gScopeHistory');
    for (const sw of [255, 270, 340, 390, 736, 992, 1380]) {
      E('graphStage').clientWidth = sw; clk('gViewSteps'); ctrl.update({ ...bigSnap, etag: `st_${sw}` });
      const st = parseBoxes();
      ok(!/\bNaN\b|Infinity/.test(st.html) && st.cols.length === 5, `Steps ${sw}`);
      for (const n of st.nodes) {
        ok(n.x >= -0.5 && n.x + n.w + (n.isC ? 2.5 : 0) <= st.w + 0.5, `Steps ${sw} clip ${n.cid || n.id}`);
        if (n.isC && n.w < 54) ok(n.imgs <= 2 && n.tight, `Steps ${sw} ultra-narrow cluster`);
      }
      const bnd = ['prep', 'tracks', 'groups', 'champion', 'jury'].map((l) => { const a = st.nodes.filter((n) => n.lane === l); return [Math.min(...a.map((n) => n.x)), Math.max(...a.map((n) => n.x + n.w + (n.isC ? 2.5 : 0)))]; });
      for (let i = 1; i < bnd.length; i++) ok(bnd[i - 1][1] <= bnd[i][0], `Steps ${sw} lane overlap`);
      clk('gViewNetwork');
      const net = parseBoxes();
      ok(!/\bNaN\b|Infinity/.test(net.html), `Net ${sw}`);
      for (const n of net.nodes) ok(n.x >= -0.5 && n.x + n.w + (n.isC ? 2.5 : 0) <= net.w + 0.5, `Net ${sw} clip ${n.cid || n.id}`);
    }
    ctrl.destroy();
  });

  it('(d) 300px narrow-toolbar CSS, zero unguarded :hover, focus-visible, reduced-motion, bundle & 0 long dashes', () => {
    const [css, appJs, graphJs, bun, self] = [['ui', 'styles.css'], ['ui', 'app.js'], ['ui', 'graph.js'], ['ui', 'foxswarm.html'], ['tests', 'backend_core.test.mjs']].map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));
    const bunCss = (bun.match(/<style>([\s\S]*?)<\/style>/i) || ['', ''])[1];
    eq(/:hover\b/.test(stripHoverBlocks(css)), false, 'styles.css unguarded :hover');
    eq(/:hover\b/.test(stripHoverBlocks(bunCss)), false, 'bundle unguarded :hover');
    eq(/transition\s*:\s*all\b/i.test(css), false, 'zero transition: all');
    ok(/\.player-row\.sub\s*\{[^}]*flex-wrap\s*:\s*nowrap/s.test(css));
    ok(/@media\s*\(max-width:\s*360px\)[\s\S]*\.player-row\.sub:has\(#gScopeControl:not\(\.hidden\)\)\s+\.graph-sub-controls\s*\{[^}]*display:\s*grid/s.test(css));
    ok(/@media\s*\(max-width:\s*360px\)[\s\S]*\.tabs[\s\S]*gap:\s*14px/s.test(css));
    ok(/@container\s+jurycard\s*\(max-width:\s*255px\)/s.test(css));
    ok(/\.hero-card[\s\S]*:focus-visible/s.test(css) && /\.fr-video[\s\S]*:focus-visible/s.test(css));
    eq(css.includes('.overview-members-link'), false, 'dead .overview-members-link selector removed');
    ok(css.includes('.g-cluster-stat.is-tight') && /@media\s*\(prefers-reduced-motion:\s*reduce\)/.test(css));
    ['isAgentActivelyRunning', 'isNewLaunchTransition', 'effectiveTaskStatus'].forEach((t) => ok(appJs.includes(t) && bun.includes(t), t));
    ['maxSafeRx', 'isUltraNarrow', 'newLaunchInChat', 'reset()'].forEach((t) => ok(graphJs.includes(t) && bun.includes(t), t));
    ok(statSync(bundleHtmlPath).size < 4194304 && (bun.match(/data:image\/webp;base64,/g) || []).length === 23 && !bun.includes('data:video/webm'));
    [['styles.css', css], ['app.js', appJs], ['graph.js', graphJs], ['backend_core.test.mjs', self], ['foxswarm.html', bun]].forEach(([l, txt]) => eq(/[\u2013\u2014]/.test(txt), false, `${l} dash`));
  });
});

describe('FoxSwarm v30 - Recovered badge, Jury wall-clock phase timings & Goal motion reveal', () => {
  const { equal: eq, notEqual: neq, deepEqual: deq, ok } = assert;
  const PFX = 'faaa0030-1111-2222-3333-44445555000';
  const iso = (s) => new Date(Date.now() - 1200000 + s * 1000).toISOString();
  const putEv = (rid, rows) => {
    mkdirSync(join(fakeRunsDir, rid), { recursive: true });
    writeFileSync(join(fakeRunsDir, rid, 'live_events.jsonl'), rows.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };

  it('(a) parses agent_stalled / agent_finished recovery telemetry, preserves across mergeContinuousAgents & invalidates ETag', () => {
    const conv = `${PFX}1`;
    const run1 = '20261217_161000_v30_recovery_run1';
    const baseEvs = [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Recovery check', goal_title: 'Recovery Telemetry', goal_subtitle: 'Stall and restart handling', active_studios: ['code_strategy'] } },
      { ts: iso(5), type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · HealthyWorker' } },
      { ts: iso(5), type: 'agent_started', data: { agent_key: 'stage_2_compete_2', stage_id: 'stage_2_compete', role: 'W1 · RecoveredWorker' } },
      { ts: iso(5), type: 'agent_started', data: { agent_key: 'stage_2_compete_3', stage_id: 'stage_2_compete', role: 'W1 · HungWorker' } },
    ];
    putEv(run1, baseEvs);
    const s0 = core.getRunSnapshot(run1);
    const w2Start = s0.agents.find((a) => a.id === 'stage_2_compete_2');
    deq([w2Start.stalled_count, w2Start.recovered_from_stall, w2Start.stalled], [0, false, false]);

    // Mid-run stall triggers recovery attempt while remaining running
    const midEvs = [
      ...baseEvs,
      { ts: iso(45), type: 'agent_stalled', data: { agent_key: 'stage_2_compete_2', stage_id: 'stage_2_compete', role: 'W1 · RecoveredWorker', kind: 'stall', recovery_attempt: 1 } },
      { ts: iso(45), type: 'agent_stalled', data: { agent_key: 'stage_2_compete_3', stage_id: 'stage_2_compete', role: 'W1 · HungWorker', kind: 'hard_timeout', recovery_attempt: 1 } },
    ];
    putEv(run1, midEvs);
    const s1 = core.getRunSnapshot(run1);
    neq(s1.etag, s0.etag);
    const w2Mid = s1.agents.find((a) => a.id === 'stage_2_compete_2');
    deq([w2Mid.status, w2Mid.stalled_count, w2Mid.recovered_from_stall, w2Mid.stalled], ['running', 1, false, false]);
    ok(w2Mid.detail_fr.includes('Recovering after stall (attempt 1)'));

    // Completion sets recovered_from_stall on W2, stalled on W3, clean defaults on W1
    const doneEvs = [
      ...midEvs,
      { ts: iso(60), type: 'agent_finished', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · HealthyWorker', ok: true, duration_s: 55, summary_fr: 'Healthy build done.' } },
      { ts: iso(95), type: 'agent_finished', data: { agent_key: 'stage_2_compete_2', stage_id: 'stage_2_compete', role: 'W1 · RecoveredWorker', ok: true, duration_s: 42, recovered_from_stall: true, stall_recovery_attempts: 1, summary_fr: 'Recovered module built cleanly.' } },
      { ts: iso(96), type: 'agent_stalled', data: { agent_key: 'stage_2_compete_3', stage_id: 'stage_2_compete', role: 'W1 · HungWorker', kind: 'hard_timeout', recovery_attempt: 0 } },
      { ts: iso(97), type: 'agent_finished', data: { agent_key: 'stage_2_compete_3', stage_id: 'stage_2_compete', role: 'W1 · HungWorker', ok: false, stalled: true, duration_s: 0, error: 'Timed out' } },
      { ts: iso(110), type: 'round_judged', data: { round: 1, min_score: 95, avg_score: 95, verdicts: [{ judge: 'R1 · Full Jury Judge', score: 95, blocking_issues: [] }] } },
      { ts: iso(115), type: 'run_finished', data: { best_min_score: 95 } },
    ];
    putEv(run1, doneEvs);
    const sDone = core.getRunSnapshot(run1);
    neq(sDone.etag, s1.etag);
    const w1 = sDone.agents.find((a) => a.id === 'stage_2_compete_1');
    const w2 = sDone.agents.find((a) => a.id === 'stage_2_compete_2');
    const w3 = sDone.agents.find((a) => a.id === 'stage_2_compete_3');
    deq([w1.stalled_count, w1.recovered_from_stall, w1.stalled], [0, false, false]);
    deq([w2.status, w2.stalled_count, w2.recovered_from_stall, w2.stalled], ['done', 1, true, false]);
    eq(w2.detail_fr.startsWith('Recovering after'), false, 'transient recovery copy must clear on completion');
    deq([w3.status, w3.stalled_count, w3.recovered_from_stall, w3.stalled], ['error', 2, false, true]);

    // Continuous chat preserves recovery flags on historical agents after a second launch
    const run2 = '20261217_161500_v30_recovery_run2';
    putEv(run2, [
      { ts: iso(200), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Second run', goal_title: 'Second Run', active_studios: ['code_strategy'] } },
      { ts: iso(205), type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · FreshWorker' } },
      { ts: iso(240), type: 'agent_finished', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · FreshWorker', ok: true, duration_s: 35 } },
      { ts: iso(260), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Full Jury Judge', score: 96, blocking_issues: [] }] } },
      { ts: iso(265), type: 'run_finished', data: { best_min_score: 96 } },
    ]);
    const cont = core.getRunSnapshot(`chat_${conv}`);
    const histRec = cont.agents.find((a) => a.is_historical && a.role === 'W1 · RecoveredWorker');
    const histStl = cont.agents.find((a) => a.is_historical && a.role === 'W1 · HungWorker');
    ok(histRec && histStl, 'historical recovered and stalled agents must exist in continuous chat');
    deq([histRec.stalled_count, histRec.recovered_from_stall, histRec.stalled], [1, true, false]);
    deq([histStl.stalled_count, histStl.recovered_from_stall, histStl.stalled], [2, false, true]);
  });

  it('(b) computes true wall-clock computePhaseTimings() without summing parallel workers and scopes strictly to latest_run_id', () => {
    eq(typeof core.computePhaseTimings, 'function');
    const timings = core.computePhaseTimings([
      { id: 'stage_0_core', raw_stage: 'stage_0', stage_id: 's0_init', role: 'Studio & RAM Router', status: 'done', duration_s: 0.1, started_at: iso(0), finished_at: iso(0) },
      { id: 'live_lead', raw_stage: 'coordinator', stage_id: 's1_director', role: 'Orchestrator', status: 'running', duration_s: 99, started_at: iso(0), finished_at: iso(99) },
      { id: 'hist_old', raw_stage: 'stage_2_compete', role: 'W1 · Old', status: 'done', is_historical: true, duration_s: 500, started_at: iso(0), finished_at: iso(500) },
      { id: 's1_dir', raw_stage: 'stage_1_director', role: 'Creative Director', status: 'done', started_at: iso(10), finished_at: iso(35), duration_s: 25 },
      { id: 's1_grd', raw_stage: 'stage_1_grounding', role: 'Grounding', status: 'done', started_at: iso(12), finished_at: iso(30), duration_s: 18 },
      // Parallel builders overlapping 40..280 (wall span 240s, NOT 180+240=420s), including "Jury" in track title
      { id: 's2_1', raw_stage: 'stage_2_compete', role: 'W1 · JuryTimingsBuilder', status: 'done', started_at: iso(40), finished_at: iso(220), duration_s: 180 },
      { id: 's2_2', raw_stage: 'stage_2_compete', role: 'W1 · ImproverBadgeBuilder', status: 'done', started_at: iso(40), finished_at: iso(280), duration_s: 240 },
      { id: 's2_g1', raw_stage: 'stage_2_semi', role: 'Group Integrator G1', status: 'done', started_at: iso(285), finished_at: iso(345), duration_s: 60 },
      { id: 's2_syn', raw_stage: 'stage_2_synth', role: 'Lead Integrator', status: 'done', started_at: iso(350), finished_at: iso(470), duration_s: 120 },
      { id: 's3_j1', raw_stage: 'stage_3_r1_judge', role: 'R1 · Technical Judge', status: 'done', started_at: iso(475), finished_at: iso(535), duration_s: 60 },
      { id: 's3_j2', raw_stage: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge', status: 'done', started_at: iso(477), finished_at: iso(520), duration_s: 43 },
      { id: 's3_imp', raw_stage: 'stage_3_r1_improve', role: 'R1 · Surgical Improver', status: 'done', started_at: iso(540), finished_at: iso(625), duration_s: 85 },
      { id: 'planned_x', raw_stage: 'stage_2_compete', role: 'Planned', status: 'pending', is_planned: true, duration_s: 99 },
    ]);
    deq(timings, [
      { id: 'prep', label: 'Prep', duration_s: 25 },
      { id: 'builders', label: 'Builders', duration_s: 240 },
      { id: 'groups', label: 'Groups', duration_s: 60 },
      { id: 'integrator', label: 'Integrator', duration_s: 120 },
      { id: 'jury', label: 'Jury', duration_s: 60 },
      { id: 'improver', label: 'Improver', duration_s: 85 },
    ]);

    // Fallback to max(duration_s) when timestamps are absent or identical
    const fallbackTimings = core.computePhaseTimings([
      { id: 'b1', raw_stage: 'stage_2_compete', status: 'done', duration_s: 42 },
      { id: 'b2', raw_stage: 'stage_2_compete', status: 'done', duration_s: 190 },
      { id: 'j1', raw_stage: 'stage_3_r1_judge', status: 'done', started_at: iso(10), finished_at: iso(10), duration_s: 37 },
    ]);
    deq(fallbackTimings, [
      { id: 'builders', label: 'Builders', duration_s: 190 },
      { id: 'jury', label: 'Jury', duration_s: 37 },
    ]);

    // Token usage: shares compare fresh tokens, and phases without a measurement keep the previous shape
    deq(core.normalizeAgentTokens({ input_tokens: 900, output_tokens: 100, cache_read_tokens: 5000 }), { fresh: 1000, cached: 5000 });
    deq([null, 'x', {}, { input_tokens: 0 }, { input_tokens: -5 }].map((t) => core.normalizeAgentTokens(t)), [null, null, null, null, null]);
    deq(
      core.computePhaseTimings([
        { id: 'b1', raw_stage: 'stage_2_compete', status: 'done', duration_s: 42, tokens: { fresh: 5000, cached: 90000 } },
        { id: 'b2', raw_stage: 'stage_2_compete', status: 'done', duration_s: 90, tokens: { fresh: 1000, cached: 10000 } },
        { id: 'i1', raw_stage: 'stage_2_synth', status: 'done', duration_s: 20 },
        { id: 'j1', raw_stage: 'stage_3_r1_judge', status: 'done', duration_s: 37, tokens: { fresh: 2000, cached: 0 } },
      ]),
      [
        { id: 'builders', label: 'Builders', duration_s: 90, tokens: { fresh: 6000, cached: 100000, share_pct: 75 } },
        { id: 'integrator', label: 'Integrator', duration_s: 20 },
        { id: 'jury', label: 'Jury', duration_s: 37, tokens: { fresh: 2000, cached: 0, share_pct: 25 } },
      ]
    );
    const rTok = '20261217_161000_v30_tokens';
    putEv(rTok, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: `${PFX}9`, raw_task: 'Token run', active_studios: ['code_strategy'] } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder' } },
      { ts: iso(50), type: 'agent_finished', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder', ok: true, duration_s: 48, tokens: { input_tokens: 40000, output_tokens: 8000, cache_read_tokens: 300000 } } },
    ]);
    const snapTok = core.getRunSnapshot(rTok);
    deq(snapTok.agents.find((a) => a.id === 'stage_2_compete_1').tokens, { fresh: 48000, cached: 300000 });
    deq(snapTok.phase_timings.map((p) => p.tokens), [{ fresh: 48000, cached: 300000, share_pct: 100 }]);

    // A long silent agent keeps its run alive everywhere; a run killed mid-flight stops showing as running
    const rSilent = '20261217_162000_v30_silent';
    const silentEv = [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: `${PFX}8`, raw_task: 'Silent run', active_studios: ['code_strategy'] } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder' } },
    ];
    const statusAfterSilence = (minutes, events = silentEv) => {
      putEv(rSilent, events);
      const at = new Date(Date.now() - minutes * 60 * 1000);
      utimesSync(join(core.RUNS_DIR, rSilent, 'live_events.jsonl'), at, at);
      const snap = core.getRunSnapshot(rSilent);
      return [core.listRuns().find((r) => r.run_id === rSilent).status, snap.status, snap.agents.find((a) => a.id === 'stage_2_compete_1').status];
    };
    deq(statusAfterSilence(1), ['running', 'running', 'running']);
    deq(statusAfterSilence(31), ['running', 'running', 'running'], 'one agent may work 50 min without a run event');
    deq(statusAfterSilence(61), ['paused', 'paused', 'paused'], 'a killed run must not stay running forever');
    eq(core.getRunSnapshot(rSilent).live_headline_fr, 'Run interrupted');
    const betweenAgents = [...silentEv, { ts: iso(50), type: 'agent_finished', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder', ok: true, duration_s: 48 } }];
    deq(statusAfterSilence(11, betweenAgents), ['paused', 'paused', 'done'], 'no agent at work: the short idle limit applies');

    // Continuous chat scoping: latest_run_id only + cleared on juryPendingNewRun & parentStartsNewJuryCycle
    const conv = `${PFX}2`;
    const rOld = '20261217_162000_v30_timings_old';
    const rNew = '20261217_162500_v30_timings_new';
    putEv(rOld, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Old run', goal_title: 'Old Run', active_studios: ['code_strategy'] } },
      { ts: iso(5), type: 'agent_started', data: { agent_key: 'stage_1_director_1', stage_id: 'stage_1_director', role: 'Director' } },
      { ts: iso(65), type: 'agent_finished', data: { agent_key: 'stage_1_director_1', stage_id: 'stage_1_director', role: 'Director', ok: true, duration_s: 60 } },
      { ts: iso(70), type: 'round_judged', data: { round: 1, min_score: 94, avg_score: 94, verdicts: [{ judge: 'R1', score: 94 }] } },
      { ts: iso(75), type: 'run_finished', data: { best_min_score: 94 } },
    ]);
    putEv(rNew, [
      { ts: iso(100), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'New run', goal_title: 'New Run', active_studios: ['code_strategy'] } },
      { ts: iso(102), type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder' } },
      { ts: iso(150), type: 'agent_finished', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder', ok: true, duration_s: 48 } },
    ]);
    const snapPending = core.getRunSnapshot(`chat_${conv}`);
    eq(snapPending.jury_pending_new_run, true);
    deq(snapPending.phase_timings, [], 'phase_timings must clear to [] while juryPendingNewRun is true');

    // Finish rNew -> exposes ONLY rNew timings (Builders 48s, Jury 20s), NOT rOld Prep 60s
    putEv(rNew, [
      { ts: iso(100), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'New run', goal_title: 'New Run', active_studios: ['code_strategy'] } },
      { ts: iso(102), type: 'agent_started', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder' } },
      { ts: iso(150), type: 'agent_finished', data: { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Builder', ok: true, duration_s: 48 } },
      { ts: iso(155), type: 'agent_started', data: { agent_key: 'stage_3_r1_judge_1', stage_id: 'stage_3_r1_judge', role: 'R1 · Judge' } },
      { ts: iso(175), type: 'agent_finished', data: { agent_key: 'stage_3_r1_judge_1', stage_id: 'stage_3_r1_judge', role: 'R1 · Judge', ok: true, duration_s: 20 } },
      { ts: iso(176), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Judge', score: 96 }] } },
      { ts: iso(180), type: 'run_finished', data: { best_min_score: 96 } },
    ]);
    const snapDone = core.getRunSnapshot(`chat_${conv}`);
    deq(snapDone.phase_timings, [
      { id: 'builders', label: 'Builders', duration_s: 48 },
      { id: 'jury', label: 'Jury', duration_s: 20 },
    ]);

    // Brand-new /foxswarm launch in parent chat clears phase_timings immediately via overlayLiveParentChat
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(210), content: '/foxswarm Start cycle 3' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(212), tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }] },
    ]);
    const snapCycle3 = core.getRunSnapshot(`chat_${conv}`);
    eq(snapCycle3.jury_pending_new_run, true);
    deq(snapCycle3.phase_timings, [], 'parentStartsNewJuryCycle must clear phase_timings to []');

    // Demo snapshot also populates valid phase_timings
    const demo = core.buildDemoRunSnapshot(40);
    ok(Array.isArray(demo.phase_timings) && demo.phase_timings.length >= 3);
  });

  it('(c) sets goal_card.is_pending until real goal is ready and validates UI helpers + Graph footer + motion reveal CSS', () => {
    const rawChat = "peux-tu regarder pourquoi le goal n'est pas encore ecrit";
    const pendingGoal = core.resolveLiveGoalCard({ rawTask: rawChat, effectiveRunning: true });
    deq([pendingGoal.title, pendingGoal.is_pending], ['Defining goal for your request', true]);
    const readyFocus = core.resolveLiveGoalCard({ rawTask: rawChat, latestFocusFr: 'Auditing goal transition', effectiveRunning: true });
    deq([readyFocus.title, readyFocus.is_pending], ['Auditing goal transition', false]);
    const readyWf = core.resolveLiveGoalCard({ rawTask: rawChat, workflowGoalTitle: 'Goal Motion Reveal', workflowGoalSubtitle: 'Smooth spring entrance once ready', effectiveRunning: true });
    deq([readyWf.title, readyWf.is_pending], ['Goal Motion Reveal', false]);
    const readyCrisp = core.resolveLiveGoalCard({ rawTask: 'Upgrade Goal card spring reveal', effectiveRunning: true });
    deq([readyCrisp.is_pending], [false]);

    // Running tournament with conversational rawTask and no goal_title stays is_pending until goal_updated arrives
    const conv = `${PFX}3`;
    const rGoal = '20261217_163000_v30_goal_pending';
    putEv(rGoal, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: conv, raw_task: rawChat, active_studios: ['apps_web_ui'] } },
      { ts: iso(1), type: 'agent_started', data: { agent_key: 'stage_1_director_1', stage_id: 'stage_1_director', role: 'Creative Director' } },
    ]);
    const sg0 = core.getRunSnapshot(rGoal);
    eq(sg0.goal_card.is_pending, true);
    putEv(rGoal, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: conv, raw_task: rawChat, active_studios: ['apps_web_ui'] } },
      { ts: iso(1), type: 'agent_started', data: { agent_key: 'stage_1_director_1', stage_id: 'stage_1_director', role: 'Creative Director' } },
      { ts: iso(8), type: 'goal_updated', data: { goal_title: 'Smooth Goal Motion Reveal', goal_subtitle: 'Show Goal box only once ready' } },
    ]);
    const sg1 = core.getRunSnapshot(rGoal);
    eq(sg1.goal_card.is_pending, false);
    eq(sg1.goal_card.title, 'Smooth Goal Motion Reveal');
    neq(sg1.etag, sg0.etag);

    // Extract & test ui/app.js helpers in VM
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const pick = (name) => appJs.match(new RegExp(`function\\s+${name}\\s*\\([\\s\\S]*?\\r?\\n  \\}`))?.[0];
    const sb = {};
    runInNewContext(
      `${pick('esc')}\n${pick('stripLongDashes')}\n${pick('renderRecoveryTag')}\n${pick('formatPhaseDurationShort')}\n${pick('formatTokenCountShort')}\n${pick('formatPhaseTokensHtml')}\n${pick('formatPhaseTimingsHtml')}\n${pick('isGoalCardPending')}\nObject.assign(this,{renderRecoveryTag,formatPhaseDurationShort,formatPhaseTimingsHtml,isGoalCardPending});`,
      sb
    );
    ok(sb.renderRecoveryTag({ status: 'done', recovered_from_stall: true, stalled_count: 1 }).includes('row-recovery-tag is-recovered'));
    ok(sb.renderRecoveryTag({ status: 'error', stalled: true, stalled_count: 2 }).includes('row-recovery-tag is-stalled'));
    eq(sb.renderRecoveryTag({ status: 'done', recovered_from_stall: false, stalled: false }), '');
    eq(sb.renderRecoveryTag({ status: 'running', recovered_from_stall: true }), '');
    deq(
      [0, 14, 59, 59.6, 60, 185, 3599, 3600, 3660, -1, null, ''].map((x) => sb.formatPhaseDurationShort(x)),
      ['0s', '14s', '59s', '1m', '1m', '3m', '59m', '1h 00m', '1h 01m', '', '', '']
    );
    const timHtml = sb.formatPhaseTimingsHtml([
      { id: 'builders', label: 'Builders', duration_s: 240 },
      { id: 'integrator', label: 'Integrator', duration_s: 120 },
      { id: 'jury', label: 'Jury', duration_s: 42 },
    ]);
    ok(timHtml.includes('jq-timings') && timHtml.includes('Builders') && timHtml.includes('4m') && timHtml.includes('42s'));
    eq(timHtml.includes('jq-timing-sep'), false, 'must avoid trailing separator dots when wrapping at 300px');
    eq(timHtml.includes('jq-tokens'), false, 'no token row without a measurement');
    runInNewContext(`${pick('formatClockHHMM')}\n${pick('formatQuotaResumeEta')}\nObject.assign(this,{formatQuotaResumeEta});`, sb);
    const etaAfter = (minutes, auto = true) => sb.formatQuotaResumeEta({ resume_at_iso: '2026-12-17T16:00:00Z', auto_resume_enabled: auto }, Date.parse('2026-12-17T16:00:00Z') + minutes * 60000).shortLabel;
    deq([etaAfter(-5), etaAfter(1), etaAfter(11), etaAfter(1, false)], ['5m 00s', 'Soon', 'Ready', 'Ready'], 'a missed auto-resume must not promise Soon forever');
    const tokHtml = sb.formatPhaseTimingsHtml([
      { id: 'builders', label: 'Builders', duration_s: 240, tokens: { fresh: 1200000, cached: 9000000, share_pct: 80 } },
      { id: 'jury', label: 'Jury', duration_s: 42, tokens: { fresh: 300000, cached: 0, share_pct: 20 } },
    ]);
    ok(tokHtml.includes('jq-tokens') && tokHtml.includes('1.5M') && tokHtml.includes('80%') && tokHtml.includes('20%'));
    ok(tokHtml.includes('1.2M fresh tokens, 9.0M cached') && tokHtml.includes('"300k fresh tokens"'));
    eq(tokHtml.match(/<div/g).length, 1, 'live updates replace the content of a single wrapper');
    for (const shortPick of ['met en place le 1 et 3', 'mets en place le 1 et le 3', 'option A', 'fais le 2', '1 et 3', 'do 1 and 3', 'corrige ca', 'continue']) {
      eq(core.isConversationalPrompt(shortPick), true, `short deictic prompt must defer Goal card: ${shortPick}`);
      eq(core.resolveLiveGoalCard({ rawTask: shortPick, effectiveRunning: true }).is_pending, true, `Goal must stay pending for: ${shortPick}`);
    }
    deq([sb.isGoalCardPending({ is_pending: true, title: 'X' }), sb.isGoalCardPending({ title: 'Defining goal for your request' }), sb.isGoalCardPending({ is_pending: false, title: 'Real Goal' })], [true, true, false]);

    // Graph VM: #graphMessageCard footer shows ' · Recovered' / ' · Stalled' and refreshes live
    const no = () => {}, one = () => 1;
    const mkEl = (id = '') => {
      const cs = new Set(), _a = new Map(), _e = new Map();
      return {
        id, dataset: {}, _a, _e, children: [], innerHTML: '', disabled: false, style: { setProperty: no }, getBoundingClientRect: () => ({}), focus: no, remove: no,
        classList: { add: (...x) => x.forEach((c) => cs.add(c)), remove: (...x) => x.forEach((c) => cs.delete(c)), contains: (c) => cs.has(c), toggle: (c, f = !cs.has(c)) => (f ? cs.add(c) : cs.delete(c), !!f) },
        setAttribute(k, v) { _a.set(k, `${v}`); if (/^(src|value|max)$/.test(k)) this[k] = `${v}`; },
        getAttribute(k) { return (k === 'src' && this.src) || _a.get(k) || null; },
        appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
        querySelectorAll() { return []; }, querySelector() { return null; },
        addEventListener(t, f) { (_e.get(t) || _e.set(t, []).get(t)).push(f); },
      };
    };
    const els = {}, E = (id) => (els[id] ||= mkEl(id));
    [['panel-graph', 'panel', 'is-active'], ['gScopeControl', 'hidden'], ['graphEmptyNote', 'hidden'], ['graphMessageCard', 'hidden']].forEach(([k, ...c]) => E(k).classList.add(...c));
    E('graphStage').clientWidth = 420; E('graphStage').appendChild(E('arenaGraphSvg'));
    const win = { ARENA_MASCOTS: { repos: 'r' }, matchMedia: () => ({ matches: false }) };
    runInNewContext(readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8'), {
      window: win, globalThis: win, console, getComputedStyle: () => ({ paddingLeft: 8, paddingRight: 8 }),
      document: { activeElement: null, getElementById: E, createElement: mkEl }, requestAnimationFrame: one, setTimeout: one, cancelAnimationFrame: no, clearTimeout: no, setInterval: one, clearInterval: no,
    }, { filename: 'ui/graph.js' });
    const gCtrl = win.ArenaGraph.create({ getMascot: () => ({ key: 'codeur', src: 'a.webp', tile: '#111', shortRole: 'Code' }), shortName: String, isSleeping: (a) => a?.status !== 'running', explainMessage: () => 'Built cleanly' });
    gCtrl.update({ run_id: 'r_v30', etag: 'e_norm', status: 'done', agents: [{ id: 'a1', raw_stage: 'stage_2_compete', role: 'W1 · Normal', status: 'done' }] });
    eq(E('graphMessageCard').innerHTML.includes('· Recovered'), false);
    eq(E('graphMessageCard').innerHTML.includes('· Stalled'), false);
    gCtrl.update({ run_id: 'r_v30', etag: 'e_norm', status: 'done', agents: [{ id: 'a1', raw_stage: 'stage_2_compete', role: 'W1 · Normal', status: 'done', recovered_from_stall: true, stalled_count: 1 }] });
    ok(E('graphMessageCard').innerHTML.includes('· Recovered'), 'graph message footer must refresh live to show · Recovered');
    gCtrl.update({ run_id: 'r_v30', etag: 'e_err', status: 'done', agents: [{ id: 'a1', raw_stage: 'stage_2_compete', role: 'W1 · Normal', status: 'error', stalled: true, stalled_count: 2 }] });
    ok(E('graphMessageCard').innerHTML.includes('· Stalled'), 'graph message footer must show · Stalled on permanent stall');
    gCtrl.destroy();

    // Bundle, CSS, HTML & dash hygiene check
    const [css, sh, gJs, bun, self] = [['ui', 'styles.css'], ['ui', 'shell.html'], ['ui', 'graph.js'], ['ui', 'foxswarm.html'], ['tests', 'backend_core.test.mjs']].map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));
    ok(statSync(bundleHtmlPath).size < 4194304 && (bun.match(/data:image\/webp;base64,/g) || []).length === 23 && !bun.includes('data:video/webm'));
    eq(/transition\s*:\s*all\b/i.test(css), false);
    ['.row-recovery-tag.is-recovered', '.row-recovery-tag.is-stalled', '.jq-timings', '.goal-collapse', '.goal-collapse.is-open'].forEach((tok) => ok(css.includes(tok) && bun.includes(tok), tok));
    ['id="goalCardShell"', 'goal-collapse-pad'].forEach((tok) => ok(sh.includes(tok) && bun.includes(tok), tok));
    ['renderRecoveryTag', 'formatPhaseDurationShort', 'formatPhaseTimingsHtml', 'setGoalCardOpen', 'isGoalCardPending'].forEach((tok) => ok(appJs.includes(tok) && bun.includes(tok), tok));
    ['· Recovered', '· Stalled', 'recoverySigCount'].forEach((tok) => ok(gJs.includes(tok) && bun.includes(tok), tok));
    [['styles.css', css], ['shell.html', sh], ['app.js', appJs], ['graph.js', gJs], ['foxswarm.html', bun], ['backend_core.test.mjs', self]].forEach(([l, txt]) => eq(/[\u2013\u2014]/.test(txt), false, `${l} dash`));
  });
});

// ---------------------------------------------------------------------------
// FoxSwarm v31: Current-run Jury isolation, collapsible Jury history bubble,
// Overview final-only score guard, Inactive strikethrough & live reactivation
// ---------------------------------------------------------------------------
describe('FoxSwarm v31: Current-run Jury isolation, Jury history bubble, Inactive members & reactivation', () => {
  const eq = assert.strictEqual;
  const deq = assert.deepStrictEqual;
  const neq = assert.notStrictEqual;
  const ok = assert.ok;
  const baseMs = Date.now() - 240000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();

  function writeEvents(runId, events) {
    const dir = join(fakeRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }

  function extractV31AppHelpers(appJs) {
    const pick = (name) => {
      const m = appJs.match(new RegExp(`function\\s+${name}\\s*\\([\\s\\S]*?\\r?\\n  \\}`));
      assert.ok(m, `Could not extract ${name} from ui/app.js`);
      return m[0];
    };
    const sb = {};
    runInNewContext(
      [
        pick('isAgentActivelyRunning'),
        pick('isAgentSleeping'),
        pick('classifyMemberStatus'),
        pick('isJudgeAgent'),
        pick('scopeJuryRoundsForRun'),
        pick('resolveOverviewHeroScore'),
        pick('canShowOverviewHero'),
        'Object.assign(this, { isAgentActivelyRunning, isAgentSleeping, classifyMemberStatus, canShowOverviewHero });',
      ].join('\n'),
      sb
    );
    return sb;
  }

  it('(a) clears top Jury on new requests, archives prior runs with full analyses, and enforces zero olderSnaps fallback', () => {
    const conv = 'e3100001-1111-4222-8333-444455550001';
    const r1 = '20261217_150000_v31_run1';
    const r2 = '20261217_150500_v31_run2';

    writeEvents(r1, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Build navigation shell', active_studios: ['apps_web_ui'], target_score: 93 } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Orchestrator' } },
      { ts: iso(4), type: 'agent_started', data: { agent_key: 's2_b1', stage_id: 'stage_2_compete_1', role: 'V1 · Shell Builder' } },
      { ts: iso(12), type: 'agent_finished', data: { agent_key: 's2_b1', stage_id: 'stage_2_compete_1', role: 'V1 · Shell Builder', ok: true } },
      { ts: iso(16), type: 'round_judged', data: {
        round: 1, min_score: 95, avg_score: 96,
        verdicts: [
          { judge: 'R1 · Tech', score: 96, score_engineering: 96, score_design: 95, score_polish: 95, verdict: 'Solid shell', strengths: ['Clean DOM'], minor_polish_issues: ['Tighten spacing'], blocking_issues: [] },
          { judge: 'R1 · Design', score: 95, score_engineering: 95, score_design: 96, score_polish: 94, verdict: 'Crisp chrome', strengths: ['Monochrome tokens'], blocking_issues: [] },
        ],
      } },
      { ts: iso(20), type: 'run_finished', data: { best_min_score: 95, best_avg_score: 95.5 } },
    ]);

    const afterR1 = core.getRunSnapshot(`chat_${conv}`);
    eq(afterR1.jury?.current_run_ready, true);
    eq(afterR1.current_run_jury_done, true);
    eq(afterR1.hide_overview_score, false);
    eq(afterR1.best_min_score, 95);
    eq(afterR1.verdicts.length, 2);
    eq(afterR1.previous_jury_runs.length, 0);

    // Mid-run Round 1 judged on Run 2 while Run 2 is STILL running Round 2 -> immediate current-run Jury readiness!
    writeEvents(r2, [
      { ts: iso(30), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Upgrade Jury archive', active_studios: ['apps_web_ui'], target_score: 93 } },
      { ts: iso(32), type: 'agent_started', data: { agent_key: 's2_b2', stage_id: 'stage_2_compete_1', role: 'V1 · Jury Builder' } },
      { ts: iso(40), type: 'round_judged', data: { round: 1, min_score: 86, avg_score: 86, verdicts: [{ judge: 'R1 · Tech', score: 86, blocking_issues: ['Fix edge case'] }] } },
      { ts: iso(44), type: 'agent_started', data: { agent_key: 's2_fix', stage_id: 'stage_2_synth', role: 'Revision Fixer' } },
    ]);
    const r2MidRun = core.getRunSnapshot(`chat_${conv}`);
    eq(r2MidRun.status, 'running');
    eq(r2MidRun.best_min_score, 86);
    eq(r2MidRun.jury?.current_run_ready, true, 'completed Round 1 Jury must mark jury.current_run_ready true immediately while running');
    eq(r2MidRun.current_run_jury_done, true, 'completed Round 1 Jury must mark current_run_jury_done true immediately while running');
    eq(r2MidRun.hide_overview_score, false, 'Overview score reveals immediately once current-run Round 1 Jury finishes');
    eq(r2MidRun.previous_jury_runs.length, 1);
    eq(r2MidRun.previous_jury_runs[0].run_id, r1);
    eq(r2MidRun.previous_jury_runs[0].min_score, 95);
    eq(r2MidRun.previous_jury_runs[0].verdicts.length, 2);
    eq(r2MidRun.previous_jury_runs[0].pillars.engineering, 96);

    // Run 3 starts fresh unjudged (0 verdicts) -> zero fallback to Run 1 or Run 2
    const r3 = '20261217_151000_v31_run3';
    writeEvents(r3, [
      { ts: iso(60), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Polish Members tab', active_studios: ['apps_web_ui'], target_score: 93 } },
      { ts: iso(62), type: 'agent_started', data: { agent_key: 's2_b3', stage_id: 'stage_2_compete_1', role: 'V1 · Members Builder' } },
    ]);
    const r3Pending = core.getRunSnapshot(`chat_${conv}`);
    eq(r3Pending.best_min_score, null, 'new running tournament must never fall back to olderSnaps score');
    eq(r3Pending.verdicts.length, 0, 'new running tournament must never fall back to olderSnaps verdicts');
    eq(r3Pending.jury?.current_run_ready, false, 'new running tournament with 0 verdicts must keep jury.current_run_ready false');
    eq(r3Pending.current_run_jury_done, false);
    eq(r3Pending.hide_overview_score, true);
    eq(r3Pending.previous_jury_runs.length, 2);
    deq(r3Pending.previous_jury_runs.map((x) => x.run_id), [r2, r1], 'previous_jury_runs must be newest-first');

    // Pure export extractPreviousJuryRuns dedupes by run_id and skips unjudged runs
    const extracted = core.extractPreviousJuryRuns(
      [
        { run_id: 'a', best_min_score: 91, verdicts: [{ judge: 'J1', score: 91 }] },
        { run_id: 'unjudged', best_min_score: null, verdicts: [] },
        { run_id: 'b', best_min_score: 97, verdicts: [{ judge: 'J1', score: 97 }] },
        { run_id: 'b', best_min_score: 97, verdicts: [{ judge: 'J1', score: 97 }] },
      ],
      'exclude_me'
    );
    deq(extracted.map((x) => x.run_id), ['b', 'a']);
  });

  it('(b) gates Overview hero strictly & verifies Members classifyMemberStatus + Inactive -> Active -> Done -> Inactive reactivation', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const { classifyMemberStatus, canShowOverviewHero } = extractV31AppHelpers(appJs);

    // Overview hero guard truth table
    eq(canShowOverviewHero({ status: 'done', best_min_score: 96, current_run_jury_done: true, hide_overview_score: false, jury_pending_new_run: false }), true);
    eq(canShowOverviewHero({ status: 'running', best_min_score: 88, current_run_jury_done: false, hide_overview_score: true }), false);
    eq(canShowOverviewHero({ status: 'done', best_min_score: 96, current_run_jury_done: false, hide_overview_score: true }), false);
    eq(canShowOverviewHero({ status: 'done', best_min_score: 96, jury_pending_new_run: true }), false);
    eq(canShowOverviewHero({ status: 'done', best_min_score: null, current_run_jury_done: true }), false);

    // Members classification truth table
    const runningSnap = { status: 'running' };
    const cancelledSnap = { status: 'cancelled' };
    eq(classifyMemberStatus({ status: 'running', is_historical: false }, runningSnap), 'active');
    eq(classifyMemberStatus({ status: 'running', is_historical: true }, runningSnap), 'active');
    eq(classifyMemberStatus({ status: 'running', is_historical: true }, cancelledSnap), 'inactive');
    eq(classifyMemberStatus({ status: 'done', is_historical: true }, runningSnap), 'inactive');
    eq(classifyMemberStatus({ status: 'done', is_historical: false }, runningSnap), 'done');
    eq(classifyMemberStatus({ status: 'error', is_historical: false }, runningSnap), 'done');
    eq(classifyMemberStatus({ status: 'pending', is_historical: false }, runningSnap), 'pending');

    // End-to-end backend reactivation lifecycle via send_message
    const conv = 'e3100002-1111-4222-8333-444455550002';
    const childReact = 'e3100002-aaaa-4bbb-8ccc-000000000011';
    const childIdle = 'e3100002-aaaa-4bbb-8ccc-000000000012';
    const rId = '20261217_152000_v31_reactivate';

    writeTranscript(childReact, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(3), content: 'Build module A' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(10), content: 'Done module A' },
    ]);
    writeTranscript(childIdle, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(3), content: 'Build module B' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(11), content: 'Done module B' },
    ]);
    writeEvents(rId, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: conv, raw_task: 'Initial sprint', active_studios: ['code_strategy'], target_score: 93 } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Orchestrator' } },
      { ts: iso(3), type: 'agent_started', data: { agent_key: 's2_a', stage_id: 'stage_2_compete_1', role: 'V1 · Module A', conversation_id: childReact } },
      { ts: iso(3), type: 'agent_started', data: { agent_key: 's2_b', stage_id: 'stage_2_compete_2', role: 'V1 · Module B', conversation_id: childIdle } },
      { ts: iso(12), type: 'agent_finished', data: { agent_key: 's2_a', stage_id: 'stage_2_compete_1', role: 'V1 · Module A', conversation_id: childReact, ok: true } },
      { ts: iso(12), type: 'agent_finished', data: { agent_key: 's2_b', stage_id: 'stage_2_compete_2', role: 'V1 · Module B', conversation_id: childIdle, ok: true } },
      { ts: iso(16), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Tech', score: 96, verdict: 'Approved', blocking_issues: [] }] } },
      { ts: iso(20), type: 'run_finished', data: { best_min_score: 96 } },
    ]);

    // Step 1: New plain follow-up starts -> both old builders become Inactive, Jury archived
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: 'Revisit Module A styling' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(42), tool_calls: [{ name: 'read_file', args: { Path: 'ui/styles.css' } }] },
    ]);
    const snap1 = core.getRunSnapshot(`chat_${conv}`);
    eq(snap1.best_min_score, null);
    eq(snap1.verdicts.length, 0);
    eq(snap1.current_run_jury_done, false);
    eq(snap1.hide_overview_score, true);
    eq(snap1.previous_jury_runs.length, 1);
    eq(snap1.previous_jury_runs[0].min_score, 96);
    eq(snap1.agents.find((a) => a.conversation_id === childReact)?.is_historical, true);
    eq(snap1.agents.find((a) => a.conversation_id === childIdle)?.is_historical, true);
    eq(classifyMemberStatus(snap1.agents.find((a) => a.conversation_id === childReact), snap1), 'inactive');

    // Step 2: Orchestrator resumes Module A via send_message -> Module A reactivates to Active with ZERO duplication!
    writeTranscript(childReact, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(3), content: 'Build module A' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(10), content: 'Done module A' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(45), content: 'Polish padding in Module A' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(47), tool_calls: [{ name: 'edit_file', args: { Path: 'ui/styles.css' } }] },
    ]);
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: 'Revisit Module A styling' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(45), tool_calls: [{ name: 'send_message', args: { Recipient: childReact, Message: 'Polish padding in Module A' } }] },
    ]);
    const snap2 = core.getRunSnapshot(`chat_${conv}`);
    const matchesReact2 = snap2.agents.filter((a) => a.conversation_id === childReact);
    eq(matchesReact2.length, 1, 'reactivated agent must never duplicate as both Active and Inactive');
    eq(matchesReact2[0].is_historical, false);
    eq(matchesReact2[0].status, 'running');
    eq(classifyMemberStatus(matchesReact2[0], snap2), 'active');
    eq(snap2.agents.find((a) => a.conversation_id === childIdle)?.is_historical, true, 'untouched prior agent stays Inactive');
    neq(snap2.etag, snap1.etag);

    // Step 3: Reactivated Module A finishes in current turn -> becomes current-request Done (not Inactive)
    writeTranscript(childReact, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(3), content: 'Build module A' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(10), content: 'Done module A' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(45), content: 'Polish padding in Module A' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(55), content: 'Padding polished.' },
    ]);
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: 'Revisit Module A styling' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(45), tool_calls: [{ name: 'send_message', args: { Recipient: childReact, Message: 'Polish padding in Module A' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: iso(58), content: 'All updated.' },
    ]);
    const snap3 = core.getRunSnapshot(`chat_${conv}`);
    const matchesReact3 = snap3.agents.filter((a) => a.conversation_id === childReact);
    eq(matchesReact3.length, 1);
    eq(matchesReact3[0].is_historical, false);
    eq(classifyMemberStatus(matchesReact3[0], snap3), 'done');

    // Step 4: Later turn starts without touching Module A -> Module A returns cleanly to Inactive with zero duplication
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: 'Revisit Module A styling' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(45), tool_calls: [{ name: 'send_message', args: { Recipient: childReact, Message: 'Polish padding in Module A' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: iso(58), content: 'All updated.' },
      { step_index: 4, type: 'USER_INPUT', created_at: iso(80), content: 'Quick follow-up question' },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: iso(82), tool_calls: [{ name: 'read_file', args: { Path: 'README.md' } }] },
    ]);
    const snap4 = core.getRunSnapshot(`chat_${conv}`);
    const matchesReact4 = snap4.agents.filter((a) => a.conversation_id === childReact);
    eq(matchesReact4.length, 1, 'returning to Inactive on later turn must not duplicate agent');
    eq(matchesReact4[0].is_historical, true);
    eq(classifyMemberStatus(matchesReact4[0], snap4), 'inactive');
  });

  it('(c) verifies Graph Current vs History scoping & v31 bundle/CSS/HTML/zero-dash parity', () => {
    const win = { ARENA_MASCOTS: { repos: 'r' }, matchMedia: () => ({ matches: false }) };
    runInNewContext(readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8'), {
      window: win, globalThis: win, console,
      document: { activeElement: null, getElementById: () => null, createElement: () => ({}) },
      getComputedStyle: () => ({ paddingLeft: 8, paddingRight: 8 }),
      requestAnimationFrame: () => 1, setTimeout: () => 1, cancelAnimationFrame: () => {}, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    }, { filename: 'ui/graph.js' });

    const snapEpoch = {
      run_id: 'chat_v31_graph',
      status: 'running',
      current_run_jury_done: false,
      agents: [
        { id: 'live_lead', raw_stage: 'coordinator', role: 'Orchestrator', status: 'running', source_run_id: '__live_followup__', is_historical: false },
        { id: 'cur_sub', raw_stage: 'subagent', role: 'Reactivated Builder', status: 'running', source_run_id: '__live_followup__', is_historical: false },
        { id: 'old_dir', raw_stage: 'historical_coordinator', role: 'Old Orchestrator', status: 'done', source_run_id: 'run_1', is_historical: true },
        { id: 'old_b1', raw_stage: 'stage_2_compete_1', role: 'Old Builder', status: 'done', source_run_id: 'run_1', is_historical: true },
      ],
    };
    const curScoped = win.ArenaGraph.scopeGraphAgents(snapEpoch, 'current');
    const histScoped = win.ArenaGraph.scopeGraphAgents(snapEpoch, 'history');
    deq(curScoped.agents.map((a) => a.id), ['live_lead', 'cur_sub'], 'Current graph scope must exclude historical agents');
    eq(curScoped.hasMultipleRuns, true, 'scope toggle must appear when historical and current agents coexist');
    eq(histScoped.agents.length, 4, 'History graph scope must preserve all launches');
    eq(win.ArenaGraph.canConnectCrossRun(snapEpoch.agents[0], snapEpoch.agents[3]), false, 'zero stale cross-run arrows');
    eq(win.ArenaGraph.canConnectCrossRun(snapEpoch.agents[0], snapEpoch.agents[1]), true, 'current follow-up handoff connects');

    const [coreJs, css, sh, appJs, gJs, bun, self] = [
      ['shared', 'backend_core.mjs'],
      ['ui', 'styles.css'],
      ['ui', 'shell.html'],
      ['ui', 'app.js'],
      ['ui', 'graph.js'],
      ['ui', 'foxswarm.html'],
      ['tests', 'backend_core.test.mjs'],
    ].map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));

    ok(statSync(bundleHtmlPath).size < 4194304, 'compiled ui/foxswarm.html must stay < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23, 'bundle must embed all 23 WebP sprites');
    eq(bun.includes('data:video/webm'), false, '0 inline webm');
    eq(/transition\s*:\s*all\b/i.test(css), false, '0 transition: all');
    eq(/@media\s*\(max-width:[^)]+\)\s*\{[^}]*\.swarm-toolbar\s+\.seg-btn/i.test(css), false, 'Members filter pill must keep fixed size across all viewports');
    ok(/\.swarm-toolbar\s+\.seg-control\s*\{[^}]*overflow-x:\s*auto/i.test(css), 'Members filter pill must scroll cleanly when narrow instead of shrinking');
    ok(/\.tabs\s*\{[^}]*justify-content:\s*space-between/i.test(css), 'Top tabs must distribute evenly across full line width at constant font size');
    ['.is-inactive-member', '.jury-history-card', '.jury-history-toggle', '.jury-history-run-head'].forEach((tok) => ok(css.includes(tok) && bun.includes(tok), tok));
    ['id="juryHistorySection"', 'Previous jury runs'].forEach((tok) => ok(sh.includes(tok) && bun.includes(tok), tok));
    ['canShowOverviewHero', 'classifyMemberStatus', 'renderJuryHistoryBubble', 'data-overview-filter="inactive"', 'data-toggle-jury-history'].forEach((tok) => ok(appJs.includes(tok) && bun.includes(tok), tok));
    ['extractPreviousJuryRuns', 'current_run_jury_done', 'hide_overview_score', 'previous_jury_runs'].forEach((tok) => ok(coreJs.includes(tok), tok));
    [['backend_core.mjs', coreJs], ['styles.css', css], ['shell.html', sh], ['app.js', appJs], ['graph.js', gJs], ['foxswarm.html', bun], ['backend_core.test.mjs', self]].forEach(([l, txt]) => {
      eq(/[\u2013\u2014]/.test(txt), false, `${l} must have 0 em/en dashes`);
    });
  });
});

// ---------------------------------------------------------------------------
// FoxSwarm v33: Single-Surface Apple Dynamic Island A+E Morph, 0ms Collapse,
// Exact 14px/14px Symmetry, Non-Selectable Text, Companion Pin-Closed & Crossfade
// ---------------------------------------------------------------------------
describe('FoxSwarm v33: Single-surface Dynamic Island A+E morph, 180ms hover-intent, 0ms fold & crossfade', () => {
  const eq = assert.strictEqual;
  const ok = assert.ok;

  function extractV33Helpers(appJs) {
    const pick = (name) => {
      const m = appJs.match(new RegExp(`function\\s+${name}\\s*\\([\\s\\S]*?\\r?\\n  \\}`));
      assert.ok(m, `Could not extract ${name} from ui/app.js`);
      return m[0];
    };
    const sb = {};
    runInNewContext(
      [
        pick('stripLongDashes'),
        pick('buildFocusIslandPayload'),
        pick('createFocusCrossfadeScheduler'),
        pick('applyFocusCrossfade'),
        pick('resolveFocusTitleText'),
        'Object.assign(this, { buildFocusIslandPayload, createFocusCrossfadeScheduler, applyFocusCrossfade, resolveFocusTitleText });',
      ].join('\n'),
      sb
    );
    return sb;
  }

  function makeMockNode(tag = 'span', classes = []) {
    const cls = new Set(classes);
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      children: [],
      childNodes: [],
      textContent: '',
      innerHTML: '',
      offsetWidth: 120,
      classList: {
        add: (...xs) => xs.forEach((c) => cls.add(c)),
        remove: (...xs) => xs.forEach((c) => cls.delete(c)),
        contains: (c) => cls.has(c),
        toggle: (c, f = !cls.has(c)) => (f ? cls.add(c) : cls.delete(c), !!f),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      appendChild(c) {
        this.children.push(c);
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        const i = this.children.indexOf(ref);
        if (i === -1) return this.appendChild(c);
        this.children.splice(i, 0, c);
        this.childNodes.splice(i, 0, c);
        return c;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    return node;
  }

  it('(a) builds clean non-duplicate Dynamic Island payloads prioritizing latest running sub-agent', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const { buildFocusIslandPayload, resolveFocusTitleText } = extractV33Helpers(appJs);

    const t1 = '2026-12-17T18:05:10.000Z';
    const t2 = '2026-12-17T18:05:42.000Z';
    const snap = {
      status: 'running',
      live_bar: { active_agents_count: 3, elapsed_s: 95, headline_fr: 'Upgrading Dynamic Island' },
      goal_card: { title: 'Apple Dynamic Island Hover Morph', subtitle: 'Compact pill with GPU crossfade' },
      tasks: [{ title: 'Implement GPU morph CSS', status: 'in_progress' }],
      agents: [
        { id: 'live_lead', raw_stage: 'coordinator', role: 'Orchestrator', status: 'running', updated_at: t2 },
        {
          id: 'w1_css',
          raw_stage: 'stage_2_compete_1',
          role: 'W1 · Shell & Morph CSS',
          conversation_id: 'conv-w1',
          status: 'running',
          updated_at: t1,
          live_action_fr: 'Styling compact pill',
          detail_fr: 'Tuning pure GPU spring keyframes',
        },
        {
          id: 'w2_ctrl',
          raw_stage: 'stage_2_compete_2',
          role: 'W2 · Crossfade Engine',
          conversation_id: 'conv-w2',
          status: 'running',
          updated_at: t2,
          live_action_fr: 'Wiring dual-layer crossfade',
          detail_fr: 'Coalescing rapid snapshot updates behind dwell window',
        },
      ],
    };

    const p = buildFocusIslandPayload(snap);
    eq(p.isLive, true);
    eq(p.agentId, 'w2_ctrl', 'must prioritize running sub-agent with latest updated_at');
    eq(p.activeCount, 3);
    eq(p.compactCountText, '+2');
    eq(p.title, 'Wiring dual-layer crossfade');
    eq(p.actionTitle, 'Wiring dual-layer crossfade');
    eq(resolveFocusTitleText(p, false), p.compactLabel, 'compact title must show short compactLabel');
    eq(resolveFocusTitleText(p, true), p.actionTitle, 'expanded title must show bold actionTitle');
    eq(p.detail, 'Coalescing rapid snapshot updates behind dwell window');
    ok(p.detail !== p.title, 'detail must stay distinct from bold title');
    ok(p.meta.includes('Tracks') && p.meta.includes('3 active'), `unexpected meta: ${p.meta}`);
    ok(p.clock.length > 0, 'clock fallback must populate');
    eq(/[\u2013\u2014]/.test(`${p.title} ${p.meta} ${p.detail} ${p.compactLabel}`), false);

    // Deduplicates identical live_action_fr and detail_fr by falling back to active task / summary
    const pDup = buildFocusIslandPayload({
      status: 'running',
      tasks: [{ title: 'Verify 300px overflow', status: 'in_progress' }],
      agents: [
        {
          id: 'a_dup',
          raw_stage: 'stage_2_synth',
          role: 'Lead Integrator',
          status: 'running',
          live_action_fr: 'Rebuilding bundle',
          detail_fr: 'Rebuilding bundle',
        },
      ],
    });
    eq(pDup.title, 'Rebuilding bundle');
    eq(pDup.detail, 'Verify 300px overflow');
    eq(pDup.compactCountText, '');

    // Cancelled snapshot clears live status and active count
    const pCancel = buildFocusIslandPayload({ status: 'cancelled', agents: snap.agents });
    eq(pCancel.isLive, false);
    eq(pCancel.activeCount, 0);
    eq(pCancel.title, 'Run cancelled');
  });

  it('(b) coalesces rapid bursts with 850ms normal dwell, 1800ms hover agent-switch dwell & delivers final state', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const { createFocusCrossfadeScheduler } = extractV33Helpers(appJs);

    let now = 1000;
    let nextTid = 1;
    const timers = new Map();
    const commits = [];
    const setTimer = (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, at: now + ms });
      return id;
    };
    const clearTimer = (id) => timers.delete(id);
    const advanceTo = (target) => {
      while (true) {
        let nextEntry = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!nextEntry || entry.at < nextEntry.entry.at)) {
            nextEntry = { id, entry };
          }
        }
        if (!nextEntry) break;
        now = nextEntry.entry.at;
        timers.delete(nextEntry.id);
        nextEntry.entry.fn();
      }
      now = target;
    };

    const sched = createFocusCrossfadeScheduler({
      dwellMs: 850,
      hoverDwellMs: 1800,
      nowFn: () => now,
      setTimer,
      clearTimer,
      onCommit: (payload, meta) => commits.push({ at: now, id: payload.agentKey, title: payload.title, ...meta }),
    });

    // 1. Immediate first paint
    sched.push({ agentKey: 'ag1', title: 'Step 1', signature: 's1' });
    eq(commits.length, 1);
    eq(commits[0].instant, true);
    eq(commits[0].firstPaint, true);
    eq(commits[0].title, 'Step 1');

    // 2. Rapid burst within 850ms coalesces to the freshest update and emits once at t=1850
    now = 1100;
    sched.push({ agentKey: 'ag1', title: 'Step 2 (dropped)', signature: 's2' });
    now = 1350;
    sched.push({ agentKey: 'ag1', title: 'Step 3 (dropped)', signature: 's3' });
    now = 1500;
    sched.push({ agentKey: 'ag1', title: 'Step 4 (final)', signature: 's4' });
    eq(commits.length, 1, 'rapid burst within dwellMs must not thrash');

    advanceTo(1849);
    eq(commits.length, 1, 'must wait full 850ms dwell');
    advanceTo(1850);
    eq(commits.length, 2);
    eq(commits[1].title, 'Step 4 (final)');
    eq(commits[1].instant, false);

    // 3. While hovered, switching to a different agent holds steady for hoverDwellMs (1800ms)
    sched.setHovered(true);
    now = 2100;
    sched.push({ agentKey: 'ag2', title: 'Agent 2 work', signature: 's5' });
    advanceTo(3000);
    eq(commits.length, 2, 'hovered agent switch must wait 1800ms (1850 + 1800 = 3650)');
    advanceTo(3649);
    eq(commits.length, 2);
    advanceTo(3650);
    eq(commits.length, 3);
    eq(commits[2].id, 'ag2');
    eq(commits[2].title, 'Agent 2 work');

    // 4. Unhovering mid-hold reschedules immediately back to 850ms dwell
    now = 3900;
    sched.push({ agentKey: 'ag3', title: 'Agent 3 work', signature: 's6' });
    advanceTo(4600);
    eq(commits.length, 3, 'still held while hovered');
    sched.setHovered(false);
    eq(commits.length, 4, 'unhovering after 850ms already elapsed flushes smoothly');
    eq(commits[3].id, 'ag3');
  });

  it('(c) drives clean dual-layer crossfades across 3+ consecutive swaps, preserves corner dot & honors reduced motion', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const { applyFocusCrossfade } = extractV33Helpers(appJs);

    let cleanupCb = null;
    const setTimer = (fn) => {
      cleanupCb = fn;
      return 1;
    };
    const clearTimer = () => {
      cleanupCb = null;
    };

    // Simulate a #focusTile seeded with legacy .is-active + .focus-live-dot
    const slot = makeMockNode('span', ['focus-tile', 'focus-xfade', 'focus-xfade-media']);
    const l0 = makeMockNode('span', ['xf-layer', 'is-active']);
    l0.innerHTML = '<img src="a.webp">';
    const l1 = makeMockNode('span', ['xf-layer']);
    const dot = makeMockNode('span', ['focus-live-dot']);
    slot.appendChild(l0);
    slot.appendChild(l1);
    slot.appendChild(dot);

    // Swap 1 (matching seeded HTML normalizes legacy .is-active -> .is-current idempotently without mutating DOM)
    eq(applyFocusCrossfade(slot, '<img src="a.webp">', { isHtml: true, instant: true, contentKey: 'a', reducedMotion: false, setTimer, clearTimer }), false);
    eq(l0.classList.contains('is-current'), true);
    eq(l0.classList.contains('is-active'), false, 'must strip legacy .is-active');
    eq(slot.children.includes(dot), true, 'must preserve .focus-live-dot');

    // Duplicate signature skips work
    eq(applyFocusCrossfade(slot, '<img src="a.webp">', { isHtml: true, contentKey: 'a', reducedMotion: false, setTimer, clearTimer }), false);

    // Swap 2 (simultaneous crossfade l0 -> l1)
    eq(applyFocusCrossfade(slot, '<img src="b.webp">', { isHtml: true, contentKey: 'b', reducedMotion: false, setTimer, clearTimer }), true);
    eq(l0.classList.contains('is-leaving'), true);
    eq(l0.classList.contains('is-current'), false);
    eq(l1.classList.contains('is-current'), true);
    eq(l1.innerHTML, '<img src="b.webp">');
    ok(typeof cleanupCb === 'function');
    cleanupCb();
    eq(l0.classList.contains('is-leaving'), false);
    eq(l0.innerHTML, '');

    // Swap 3 (simultaneous crossfade l1 -> l0, verifying zero inverted stale .is-active)
    eq(applyFocusCrossfade(slot, '<img src="c.webp">', { isHtml: true, contentKey: 'c', reducedMotion: false, setTimer, clearTimer }), true);
    eq(l1.classList.contains('is-leaving'), true);
    eq(l0.classList.contains('is-current'), true);
    eq(l0.classList.contains('is-active'), false);
    eq(l0.innerHTML, '<img src="c.webp">');

    // Reduced-motion mode swaps in place without .is-leaving
    const txtSlot = makeMockNode('div', ['focus-title', 'focus-xfade']);
    const t0 = makeMockNode('span', ['xf-layer', 'is-current']);
    t0.textContent = 'First';
    const t1 = makeMockNode('span', ['xf-layer']);
    txtSlot.appendChild(t0);
    txtSlot.appendChild(t1);
    eq(applyFocusCrossfade(txtSlot, 'Second', { isHtml: false, reducedMotion: true, setTimer, clearTimer }), true);
    eq(t0.textContent, 'Second');
    eq(t0.classList.contains('is-current'), true);
    eq(t0.classList.contains('is-leaving'), false);
    eq(t1.classList.contains('is-leaving'), false);
  });

  it('(d) enforces v33 single-surface A+E morph, 180ms hover-intent, 0ms collapse, 14px symmetry, user-select: none & exact click fidelity', () => {
    const [css, sh, appJs, bun, self] = [
      ['ui', 'styles.css'],
      ['ui', 'shell.html'],
      ['ui', 'app.js'],
      ['ui', 'foxswarm.html'],
      ['tests', 'backend_core.test.mjs'],
    ].map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));

    // 1. Contract 1 single-surface DOM (0 .focus-eq, 0 .focus-compact/.focus-expanded dual boxes, 0 #focusPinBtn)
    for (const removed of [
      'focus-eq',
      'focus-compact',
      'focus-expanded',
      'focusCompactTile',
      'focusCompactLabel',
      'focusCompactCount',
      'focusSub',
      'focusPinBtn',
      'focus-pin-btn',
      'focusIslandPinned',
      'focusPinnedClosed',
    ]) {
      eq(sh.includes(removed), false, `shell.html must not contain legacy/removed ${removed}`);
      eq(css.includes(removed), false, `styles.css must not contain legacy/removed ${removed}`);
      eq(appJs.includes(removed), false, `app.js must not contain legacy/removed ${removed}`);
      eq(bun.includes(removed), false, `bundle must not contain legacy/removed ${removed}`);
    }

    for (const tok of [
      'id="focusIslandShell"',
      'id="focusIsland"',
      'aria-expanded="false"',
      'class="focus-head"',
      'class="focus-avatar-wrap"',
      'class="focus-mascot-halo"',
      'id="focusTile"',
      'id="focusMascotImg"',
      'class="focus-live-dot"',
      'id="focusTitle"',
      'id="focusActiveBadge"',
      'id="focusMeta"',
      'class="focus-paw-steps"',
      'class="paw-step paw-1"',
      'class="paw-step paw-2"',
      'class="paw-step paw-3"',
      'class="focus-tray"',
      'class="focus-tray-inner"',
      'id="focusDetail"',
      'class="focus-rail"',
      'id="focusClock"',
    ]) {
      ok(sh.includes(tok) && bun.includes(tok), `shell.html & bundle must include ${tok}`);
    }
    eq(sh.includes('class="focus-open-cue"'), false, 'redundant .focus-open-cue must be removed from shell.html');
    eq(sh.includes('Open chat &gt;'), false, 'redundant Open chat cue must be removed from Dynamic Island');
    eq(bun.includes('class="focus-open-cue"'), false, 'redundant .focus-open-cue must be absent from built bundle');
    eq(/<section[^>]*id="focusIsland"[^>]*\stitle=/i.test(sh), false, '#focusIsland must not expose a native hover title tooltip');
    eq(/islandEl\.title\s*=/.test(appJs), false, 'app.js must not assign islandEl.title hover tooltip');
    eq(/badgeEl\.title\s*=/.test(appJs), false, 'app.js must not assign badgeEl.title hover tooltip');

    // 2. Contracts 2-4 CSS invariants: 0 transition: all, single-surface morph, exact 14px/14px symmetry, non-selectable, clean pointer focus
    eq(/transition\s*:\s*all\b/i.test(css), false, '0 transition: all anywhere in styles.css');
    ok(/\.focus-collapse\s*\{[^}]*z-index\s*:\s*25\b/s.test(css), '.focus-collapse must establish stacking z-index above #mainPanels');
    ok(/\.focus-collapse\.is-open\s+\.focus-collapse-inner\s*\{[^}]*height\s*:\s*54px[^}]*overflow\s*:\s*visible/s.test(css), 'fixed 54px open slot (14px top + 40px pill)');
    ok(/#focusIslandShell\.is-open\s*\+\s*#mainPanels\s*\{[^}]*padding-top\s*:\s*14px/s.test(css), 'exact 14px bottom gap symmetry below compact pill');
    ok(/\.focus-island\s*\{[^}]*position\s*:\s*absolute[^}]*top\s*:\s*14px[^}]*left\s*:\s*50%[^}]*z-index\s*:\s*40[^}]*contain\s*:\s*layout\s+style/s.test(css), 'floating single-surface island with CLS = 0');
    ok(/#focusIsland,\s*#focusIsland\s*\*\s*\{[^}]*user-select\s*:\s*none[^}]*-webkit-user-select\s*:\s*none/s.test(css), 'non-selectable pure-click surface required');
    ok(/#focusIsland\s+img,\s*#focusIsland\s+video\s*\{[^}]*-webkit-user-drag\s*:\s*none/s.test(css), 'non-draggable media inside island');
    ok(/\.focus-tray\s*\{[^}]*grid-template-rows\s*:\s*0fr/s.test(css) && /\.focus-island\.is-expanded\s+\.focus-tray\s*\{[^}]*grid-template-rows\s*:\s*1fr/s.test(css), 'single-surface tray 0fr -> 1fr morph required');
    eq(/\.focus-open-cue\b/.test(css), false, '.focus-open-cue CSS must be removed with the redundant Dynamic Island cue');
    ok(/\.g-node:focus,\s*\.g-node:focus-visible\s*\{\s*outline:\s*none;\s*\}/s.test(css), 'SVG graph nodes must never show browser rectangular focus frame');
    ok(/:focus\s*\{\s*outline:\s*none;\s*\}/s.test(css), 'default browser focus rectangle must be suppressed on pointer selection');
    ok(/@media\s*\(hover:\s*hover\)[\s\S]*\.focus-island:hover\s*\{/s.test(css), 'hover rules must be gated inside @media (hover: hover)');
    ok(/\.focus-island:focus-visible/.test(css), 'keyboard :focus-visible rule preserved on #focusIsland');
    ok(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.focus-island[\s\S]*translate3d\(-50%,\s*0,\s*0\)/s.test(css), 'reduced-motion must preserve centering');

    // 3. Real behavioral displayedFocusAgent click fidelity under hover dwell buffering
    const pickFn = (name) => {
      const m = appJs.match(new RegExp(`function\\s+${name}\\s*\\([\\s\\S]*?\\r?\\n  \\}`));
      ok(m, `Could not extract ${name}`);
      return m[0];
    };
    const openedCids = [];
    const clickSb = {
      state: { displayedFocusAgent: null, focusAgent: null },
      window: {
        ArenaBridge: {
          canOpenNativeConversation: () => true,
          openNativeConversation: (cid) => openedCids.push(cid),
        },
      },
    };
    runInNewContext(
      `${pickFn('createFocusCrossfadeScheduler')}\n${pickFn('openFocusIslandAgent')}\nObject.assign(this, { createFocusCrossfadeScheduler, openFocusIslandAgent });`,
      clickSb
    );
    let cNow = 0;
    let pendingFn = null;
    const clickSched = clickSb.createFocusCrossfadeScheduler({
      dwellMs: 850,
      hoverDwellMs: 1800,
      nowFn: () => cNow,
      setTimer: (fn) => {
        pendingFn = fn;
        return 1;
      },
      clearTimer: () => {
        pendingFn = null;
      },
      onCommit: (p) => {
        clickSb.state.displayedFocusAgent = p.agent;
      },
    });
    const agA = { id: 'ag_a', conversation_id: 'conv-alpha' };
    const agB = { id: 'ag_b', conversation_id: 'conv-beta' };
    clickSb.state.focusAgent = agA;
    clickSched.push({ agent: agA, agentKey: 'ag_a', signature: 'sig-a' });
    clickSched.setHovered(true);
    // Rapidly switch backend state to agB while hovered: agB is buffered, agA is still displayed
    cNow = 200;
    clickSb.state.focusAgent = agB;
    clickSched.push({ agent: agB, agentKey: 'ag_b', signature: 'sig-b' });
    clickSb.openFocusIslandAgent();
    eq(openedCids[0], 'conv-alpha', 'clicking while agB is buffered must open exact displayedFocusAgent (agA)');
    // Once hover dwell (1800ms) elapses and agB commits, clicking opens agB
    cNow = 1800;
    if (pendingFn) pendingFn();
    clickSb.openFocusIslandAgent();
    eq(openedCids[1], 'conv-beta', 'clicking after agB crossfades in must open agB');

    // 4. Contract 4 behavioral wiring: 180ms hover-intent enter + 0ms pointerleave collapse (ZERO 160ms grace timer, ZERO pin button)
    for (const removedJs of ['FOCUS_CLOSE_GRACE_MS', 'scheduleFocusCollapse', 'cancelFocusCloseTimer', 'focusCloseTimer', 'syncFocusPinUi', 'setFocusIslandPinned']) {
      eq(appJs.includes(removedJs), false, `app.js must remove legacy/unused symbol ${removedJs}`);
      eq(bun.includes(removedJs), false, `bundle must remove legacy/unused symbol ${removedJs}`);
    }
    for (const tok of [
      'const FOCUS_HOVER_INTENT_MS = 180;',
      'function cancelFocusEnterTimer(',
      'function scheduleFocusExpandIntent(',
      'scheduleFocusExpandIntent(FOCUS_HOVER_INTENT_MS);',
      'function buildFocusIslandPayload(',
      'function createFocusCrossfadeScheduler(',
      'function applyFocusCrossfade(',
      'function resolveFocusTitleText(',
      'state.displayedFocusAgent = payload.agent || null;',
      'const ag = state.displayedFocusAgent || state.focusAgent;',
      "if (e.pointerType === 'touch') return;",
      'cancelFocusEnterTimer();',
      'setFocusIslandExpanded(false);',
      'buildFocusIslandPayload,',
      'createFocusCrossfadeScheduler,',
      'applyFocusCrossfade,',
    ]) {
      ok(appJs.includes(tok) && bun.includes(tok), `app.js & bundle must contain ${tok}`);
    }

    // 4b. Behavioral unit test of scheduleFocusExpandIntent / cancelFocusEnterTimer (pass-through < 180ms stays compact; >= 180ms expands; leave cancels & folds at 0ms)
    const intentTimers = [];
    const expandedCalls = [];
    const intentSb = {
      FOCUS_HOVER_INTENT_MS: 180,
      focusEnterTimer: 0,
      state: { focusPointerInside: false, focusExpanded: false },
      $: (id) => (id === 'focusIslandShell' ? { classList: { contains: (c) => c === 'is-open' } } : null),
      setFocusIslandExpanded: (v) => {
        intentSb.state.focusExpanded = Boolean(v);
        expandedCalls.push(Boolean(v));
      },
      setTimeout: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        intentTimers.push(entry);
        return intentTimers.length;
      },
      clearTimeout: (id) => {
        const entry = intentTimers[id - 1];
        if (entry) entry.cleared = true;
      },
    };
    runInNewContext(
      `${pickFn('cancelFocusEnterTimer')}\n${pickFn('scheduleFocusExpandIntent')}\nObject.assign(this, { cancelFocusEnterTimer, scheduleFocusExpandIntent });`,
      intentSb
    );
    // Pass-through: enter -> schedule 180ms -> leave before 180ms -> NEVER expands
    intentSb.state.focusPointerInside = true;
    intentSb.scheduleFocusExpandIntent(180);
    eq(intentTimers.length, 1);
    eq(intentTimers[0].ms, 180);
    eq(intentSb.state.focusExpanded, false, 'must stay compact immediately on pointerenter');
    intentSb.cancelFocusEnterTimer();
    intentSb.state.focusPointerInside = false;
    intentSb.setFocusIslandExpanded(false);
    eq(intentTimers[0].cleared, true, 'pointerleave must cancel pending 180ms hover-intent timer');
    // Intentional hover: enter -> wait 180ms -> expands cleanly
    intentSb.state.focusPointerInside = true;
    intentSb.scheduleFocusExpandIntent(180);
    eq(intentTimers.length, 2);
    eq(intentTimers[1].cleared, false);
    intentTimers[1].fn();
    eq(intentSb.state.focusExpanded, true, 'holding hover for 180ms must expand island');

    // 5. Bundle size < 4 MiB, 23 WebP sprites, 0 inline webm, 0 BOM, 0 long dashes
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'compiled ui/foxswarm.html must stay < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23);
    eq((bun.match(/data:video\/webm/g) || []).length, 0);
    for (const rel of [['ui', 'shell.html'], ['ui', 'styles.css'], ['ui', 'app.js'], ['ui', 'foxswarm.html'], ['shared', 'backend_core.mjs'], ['sidecars', sidecarName, 'main.mjs'], ['mcp', 'foxswarm_app_server.mjs'], ['ui', 'bridge_entry.mjs'], ['tests', 'backend_core.test.mjs']]) {
      const raw = readFileSync(join(pluginRoot, ...rel));
      eq(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel.join('/')} must have 0 BOM`);
    }
    [['styles.css', css], ['shell.html', sh], ['app.js', appJs], ['foxswarm.html', bun], ['backend_core.test.mjs', self]].forEach(([l, txt]) => {
      eq(/[\u2013\u2014]/.test(txt), false, `${l} must have 0 em/en dashes`);
    });
  });
});

// ---------------------------------------------------------------------------
// FoxSwarm Lot P0: Security boundaries, mascot XSS allowlist, MCP App
// non-duplicated payloads + 600 KiB cap + explicit flag, SEP-1865 bridge
// HTTP/HTTPS iframe detection, and non-locking default onRunSelected
// ---------------------------------------------------------------------------
describe('FoxSwarm P0 - security, mascot allowlist, MCP payload/cap, SEP-1865 bridge & run-lock', () => {
  const eq = assert.strictEqual;
  const ok = assert.ok;
  const VALID_MASCOT_KEYS = [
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
  ];
  const VALID_MASCOT_SET = new Set(VALID_MASCOT_KEYS);
  const MINI_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );

  function scanBalancedEnd(src, openIdx, openCh = '{', closeCh = '}') {
    let depth = 0;
    let i = openIdx;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    let inRegex = false;
    let inRegexClass = false;
    let prevSig = '';
    while (i < src.length) {
      const ch = src[i];
      const next = src[i + 1];
      if (lineComment) {
        if (ch === '\n') lineComment = false;
        i++;
        continue;
      }
      if (blockComment) {
        if (ch === '*' && next === '/') {
          blockComment = false;
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (inRegex) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '[') inRegexClass = true;
        else if (ch === ']') inRegexClass = false;
        else if (ch === '/' && !inRegexClass) {
          inRegex = false;
          prevSig = '/';
        }
        i++;
        continue;
      }
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          prevSig = ch;
        }
        i++;
        continue;
      }
      if (ch === '/' && next === '/') {
        lineComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        blockComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prevSig)) {
        inRegex = true;
        inRegexClass = false;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i++;
        continue;
      }
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) return i + 1;
      }
      if (!/\s/.test(ch)) prevSig = ch;
      i++;
    }
    return -1;
  }

  function extractJsFunction(src, name) {
    const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
    const m = re.exec(src);
    if (!m) return null;
    const openBrace = src.indexOf('{', m.index + m[0].length);
    if (openBrace === -1) return null;
    const endIdx = scanBalancedEnd(src, openBrace, '{', '}');
    return endIdx > openBrace ? src.slice(m.index, endIdx) : null;
  }

  function extractMethodOrCallback(src, name) {
    const fnDecl = extractJsFunction(src, name);
    if (fnDecl) return fnDecl;
    const re = new RegExp(`(?:async\\s+)?\\b${name}\\s*(?:[:=]\\s*(?:async\\s*)?(?:function\\s*)?)?\\(([^)]*)\\)\\s*(?:=>\\s*)?\\{`);
    const m = re.exec(src);
    if (!m) return null;
    const openBrace = m.index + m[0].length - 1;
    const endIdx = scanBalancedEnd(src, openBrace, '{', '}');
    if (endIdx <= openBrace) return null;
    const body = src.slice(openBrace, endIdx);
    return `function ${name}(${m[1]}) ${body}`;
  }

  function collectMascotSupportDecls(appJs) {
    const parts = [];
    const seen = new Set();
    const constRe = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+Set\s*\(\s*)?([\[{(])/g;
    let cm;
    while ((cm = constRe.exec(appJs))) {
      const ident = cm[1];
      if (seen.has(ident)) continue;
      if (!/MASCOT/i.test(ident)) continue;
      const openCh = cm[2];
      const closeCh = openCh === '[' ? ']' : openCh === '{' ? '}' : ')';
      const openIdx = cm.index + cm[0].length - 1;
      const endIdx = scanBalancedEnd(appJs, openIdx, openCh, closeCh);
      if (endIdx <= openIdx || endIdx - cm.index > 2000) continue;
      const slice = appJs.slice(cm.index, Math.min(appJs.length, endIdx + 6));
      if (slice.includes('directeur') && slice.includes('repos')) {
        const semi = appJs.indexOf(';', endIdx);
        parts.push(appJs.slice(cm.index, semi !== -1 && semi - endIdx < 12 ? semi + 1 : endIdx));
        seen.add(ident);
      }
    }
    for (const fname of ['safeMascotKey', 'sanitizeMascotKey', 'mascotSrc']) {
      if (seen.has(fname)) continue;
      const code = extractJsFunction(appJs, fname);
      if (code) {
        parts.push(code);
        seen.add(fname);
      }
    }
    return parts.join('\n');
  }

  it('(a) blocks artifact path traversal (including prefix-sibling escape) and active SVG payloads across backend and Sidecar HTTP', async () => {
    const safeWs = join(tmpRoot, 'p0_ws_safe');
    const evilSibling = join(tmpRoot, 'p0_ws_safe_evil');
    const runId = '20261217_223000_p0_artifact_sec';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(safeWs, { recursive: true });
    mkdirSync(evilSibling, { recursive: true });
    mkdirSync(runDir, { recursive: true });

    const okRunPng = join(runDir, 'ok_run.png');
    const okWsPng = join(safeWs, 'ok_ws.png');
    const siblingPng = join(evilSibling, 'sibling_escape.png');
    const dotdotPng = join(safeWs, '..', 'p0_ws_safe_evil', 'sibling_escape.png');
    const evilSvg = join(runDir, 'evil_xss.svg');

    writeFileSync(okRunPng, MINI_PNG);
    writeFileSync(okWsPng, MINI_PNG);
    writeFileSync(siblingPng, MINI_PNG);
    writeFileSync(evilSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        {
          ts: nowIso,
          type: 'run_started',
          data: { raw_task: 'Artifact security check', workspace_dir: safeWs, active_studios: ['apps_web_ui'] },
        },
        {
          ts: nowIso,
          type: 'round_judged',
          data: {
            round: 1,
            min_score: 95,
            avg_score: 95,
            rendered_artifacts: [okRunPng, okWsPng, siblingPng, dotdotPng, evilSvg],
            verdicts: [{ judge: 'R1 · Tech', score: 95, blocking_issues: [] }],
          },
        },
        { ts: nowIso, type: 'run_finished', data: { best_min_score: 95 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const snap = core.getRunSnapshot(runId);
    ok(snap && Array.isArray(snap.artifacts));
    const byName = (sub) => snap.artifacts.find((a) => String(a.label || a.path || a.id || '').includes(sub));

    const runArt = byName('ok_run.png');
    const wsArt = byName('ok_ws.png');
    ok(runArt, 'valid PNG inside runDir must remain accessible');
    ok(wsArt, 'valid PNG inside workspace_dir must remain accessible');

    const readRun = core.readSafeArtifact(runId, runArt.id);
    const readWs = core.readSafeArtifact(runId, wsArt.id);
    ok(readRun && readRun.mime === 'image/png' && readRun.dataUri.startsWith('data:image/png;base64,'));
    ok(readWs && readWs.mime === 'image/png' && readWs.dataUri.startsWith('data:image/png;base64,'));

    // Sibling prefix bypass (p0_ws_safe_evil vs p0_ws_safe) and traversal IDs must be rejected
    for (const badArt of snap.artifacts.filter((a) => String(a.path || a.label || '').includes('sibling_escape'))) {
      eq(core.readSafeArtifact(runId, badArt.id), null, 'prefix-sibling escape artifact must be blocked');
    }
    eq(core.readSafeArtifact(runId, '../../package.json'), null);
    eq(core.readSafeArtifact(runId, '../evil.png'), null);

    // Active SVG artifact must be blocked in readSafeArtifact
    const svgArt = byName('evil_xss.svg');
    if (svgArt) {
      eq(core.readSafeArtifact(runId, svgArt.id), null, 'active SVG artifact must be blocked by readSafeArtifact');
    }

    // Live Sidecar HTTP verification for /api/artifact containment and SVG protection
    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    try {
      await waitForSidecar(child, port, () => stderr);
      const base = `http://127.0.0.1:${port}`;

      const okRes = await fetch(`${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent(runArt.id)}`);
      eq(okRes.status, 200);
      ok((okRes.headers.get('content-type') || '').toLowerCase().includes('image/png'));

      const travRes = await fetch(`${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent('../../package.json')}`);
      ok(travRes.status >= 400 && travRes.status < 500, `traversal request must fail with 4xx, got ${travRes.status}`);

      const svgId = svgArt ? svgArt.id : 'evil_xss.svg';
      const svgRes = await fetch(`${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent(svgId)}`);
      if (svgRes.status === 200) {
        const csp = (svgRes.headers.get('content-security-policy') || '').toLowerCase();
        const nosniff = (svgRes.headers.get('x-content-type-options') || '').toLowerCase();
        const disp = (svgRes.headers.get('content-disposition') || '').toLowerCase();
        ok(csp.includes('sandbox'), 'if SVG served with 200, CSP must enforce sandbox');
        eq(nosniff, 'nosniff', 'if SVG served with 200, X-Content-Type-Options must be nosniff');
        ok(disp.includes('attachment'), 'if SVG served with 200, Content-Disposition must be attachment');
      } else {
        ok(svgRes.status >= 400 && svgRes.status < 500, `blocked SVG must return 4xx, got ${svgRes.status}`);
      }
    } finally {
      await stopChild(child);
    }
  });

  it('(b) enforces 12-key mascot allowlist in backend & UI, escapes single quotes in esc(), and escapes attributes in graph.js', () => {
    // 1. Backend update_steps mascot_key allowlist
    const convId = 'f0a01111-2222-4333-8444-555566660001';
    const nowIso = new Date().toISOString();
    const xssSteps = JSON.stringify([
      { title: 'Valid designer step', status: 'pending', mascot_key: 'designer' },
      { title: 'Valid tech judge step', status: 'done', mascot_key: 'juge_tech' },
      { title: 'Quote breakout XSS', status: 'pending', mascot_key: '" onerror="alert(1)" x="' },
      { title: 'Single quote XSS', status: 'pending', mascot_key: "' onclick='alert(1)'" },
      { title: 'Path traversal key', status: 'pending', mascot_key: '../../evil/sprite' },
      { title: 'Prototype pollution key', status: 'pending', mascot_key: '__proto__' },
      { title: 'Unknown mascot key', status: 'pending', mascot_key: 'javascript:alert(1)' },
    ]);
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>/foxswarm Audit mascot XSS</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, tool_calls: [{ name: 'update_steps', args: { steps: xssSteps } }] },
    ]);

    const snap = core.buildLiveConversationSnapshot(convId);
    ok(snap && snap.tasks.length === 7);
    eq(snap.tasks[0].mascot_key, 'designer');
    eq(snap.tasks[1].mascot_key, 'juge_tech');
    for (const task of snap.tasks) {
      ok(VALID_MASCOT_SET.has(task.mascot_key), `backend task mascot_key must be in 12-key allowlist, got: ${task.mascot_key}`);
      eq(/["'<>/.]|onerror|onclick|javascript:/i.test(task.mascot_key), false);
    }

    // 2. UI esc() single-quote escaping + mascotSrc() allowlist in both HTTP and MCP bundle modes
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const escFn = extractJsFunction(appJs, 'esc');
    ok(escFn, 'ui/app.js must define function esc(...)');
    const mascotSupport = collectMascotSupportDecls(appJs);
    ok(mascotSupport.includes('function mascotSrc'), 'ui/app.js must define function mascotSrc(...)');

    const runMascotVm = (mockWindow) => {
      const sb = { window: mockWindow, globalThis: mockWindow };
      runInNewContext(
        `${escFn}\n${mascotSupport}\nObject.assign(this, { esc, mascotSrc });`,
        sb,
        { filename: 'ui/app.js#p0-security' }
      );
      return sb;
    };

    const httpSb = runMascotVm({});
    const escaped = httpSb.esc(`<img src="x" alt='y' & >`);
    eq(escaped.includes("'"), false, 'esc() must escape single quotes');
    eq(escaped.includes('"'), false, 'esc() must escape double quotes');
    eq(escaped.includes('<'), false, 'esc() must escape <');
    eq(escaped.includes('>'), false, 'esc() must escape >');
    ok(escaped.includes('&amp;'), 'esc() must escape &');

    for (const validKey of VALID_MASCOT_KEYS) {
      const src = httpSb.mascotSrc(validKey, false);
      ok(typeof src === 'string' && src.includes(`px_${validKey}`), `valid mascot key ${validKey} broken: ${src}`);
    }
    const badKeys = ['" onerror="alert(1)', "' onclick='alert(1)'", '../../secret', 'javascript:alert(1)', '__proto__', 'constructor', 'not_valid', '', null, undefined];
    const safeHttpRe = /^\/mascots\/px_(?:directeur|studios|ancrage|codeur|designer|visuel_ab|fusionneur|juge_tech|juge_mondial|juge_design|avocat_diable|repos)(?:_sleep)?\.webp$/;
    for (const bad of badKeys) {
      const out = httpSb.mascotSrc(bad, false);
      ok(safeHttpRe.test(out), `HTTP mascotSrc must reject/sanitize "${String(bad)}", got: ${out}`);
    }

    const bundleMascots = Object.fromEntries(VALID_MASCOT_KEYS.map((k) => [k, `data:image/webp;base64,OK_${k.toUpperCase()}`]));
    const bundleSb = runMascotVm({ ARENA_MASCOTS: bundleMascots });
    eq(bundleSb.mascotSrc('codeur', false), 'data:image/webp;base64,OK_CODEUR');
    for (const bad of badKeys) {
      const out = bundleSb.mascotSrc(bad, false);
      ok(typeof out === 'string' && out.startsWith('data:image/webp;base64,OK_'), `Bundle mascotSrc must sanitize "${String(bad)}", got: ${out}`);
    }

    // 3. ui/graph.js SVG and detail card HTML attribute escaping
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const els = {};
    const no = () => {};
    const mkEl = (id = '') => {
      const cs = new Set();
      const attrs = new Map();
      return {
        id,
        dataset: {},
        children: [],
        innerHTML: '',
        disabled: false,
        style: { setProperty: no },
        getBoundingClientRect: () => ({}),
        focus: no,
        remove: no,
        classList: {
          add: (...xs) => xs.forEach((c) => cs.add(c)),
          remove: (...xs) => xs.forEach((c) => cs.delete(c)),
          contains: (c) => cs.has(c),
          toggle: (c, f = !cs.has(c)) => (f ? cs.add(c) : cs.delete(c), !!f),
        },
        setAttribute(k, v) {
          attrs.set(k, String(v));
        },
        getAttribute(k) {
          return attrs.get(k) || null;
        },
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener: no,
      };
    };
    const E = (id) => (els[id] ||= mkEl(id));
    E('panel-graph').classList.add('panel', 'is-active');
    E('graphStage').clientWidth = 436;
    E('graphStage').appendChild(E('arenaGraphSvg'));
    const gWin = { ARENA_MASCOTS: bundleMascots, matchMedia: () => ({ matches: false }) };
    runInNewContext(
      graphJs,
      {
        window: gWin,
        globalThis: gWin,
        console,
        getComputedStyle: () => ({ paddingLeft: 8, paddingRight: 8 }),
        document: { activeElement: null, getElementById: E, createElement: mkEl },
        requestAnimationFrame: () => 1,
        setTimeout: () => 1,
        cancelAnimationFrame: no,
        clearTimeout: no,
        setInterval: () => 1,
        clearInterval: no,
      },
      { filename: 'ui/graph.js#p0-xss' }
    );
    const ctrl = gWin.ArenaGraph.create({
      getMascot: () => ({ key: 'codeur', src: 'data:image/webp;base64,OK" onload="alert(1)', tile: '#111" onclick="alert(1)', shortRole: 'Evil\'"><img src=x onerror=alert(1)>' }),
      shortName: (s) => String(s || ''),
      isSleeping: () => false,
      explainMessage: (a) => a?.detail_fr || '',
    });
    ctrl.update({
      run_id: 'xss_run" onclick="alert(1)',
      etag: 'xss_1',
      status: 'running',
      runs_count: 1,
      experiment_log: [],
      current_run_rounds: 0,
      agents: [
        {
          id: 'ag" onmouseover="alert(1)',
          raw_stage: 'stage_2_compete_1',
          role: 'Track \'"><script>alert(1)</script>',
          status: 'running',
          detail_fr: 'Work <img src=x onerror=alert(1)>',
          source_run_id: 'r1" data-evil="1',
        },
      ],
    });
    const svgHtml = E('arenaGraphSvg').innerHTML;
    const cardHtml = E('graphMessageCard').innerHTML;
    const combined = `${svgHtml}\n${cardHtml}`;
    eq(/<script\b/i.test(combined), false, 'graph output must never contain unescaped <script>');
    eq(/<img\s+src=x/i.test(combined), false, 'graph output must never contain unescaped injected <img>');
    eq(/"\s+on(?:mouseover|error|load|click)\s*=/i.test(combined), false, 'graph output must never allow quote-breakout event-handler attributes');
    eq(/\son(?:mouseover|error|load|click)\s*=\s*["']/i.test(combined), false, 'graph output must never contain unescaped quoted event handlers');
    ok(combined.includes('&quot; onload=&quot;alert(1)'), 'image src/href attribute quotes must be escaped to &quot;');
    ok(combined.includes('&quot; onclick=&quot;alert(1)'), 'tile fill/background attribute quotes must be escaped to &quot;');
    ok(combined.includes('&#39;&quot;&gt;&lt;img'), 'single quotes and tags in alt/title must be escaped');
    ctrl.destroy();
  });

  it('(c) enforces MCP App non-duplicated structuredContent, 600 KiB artifact cap & explicit run flag', async (t) => {
    const mcpSrc = readFileSync(mcpServerPath, 'utf8');
    ok(mcpSrc.includes('structuredContent'), 'mcp server must populate structuredContent');
    ok(mcpSrc.includes('explicit'), 'open_foxswarm must return explicit run flag');
    ok(mcpSrc.includes('readOnlyHint'), 'mcp server must declare readOnlyHint annotations');
    ok(/(?:600\s*\*\s*1024|614400)/.test(mcpSrc), 'mcp server must cap artifact raw bytes at 600 KiB');

    if (!hasMcpSdk()) {
      if (process.env.FOXSWARM_MCP_TEST_REQUIRE_LIVE === '1') {
        assert.fail('@modelcontextprotocol/sdk missing while FOXSWARM_MCP_TEST_REQUIRE_LIVE=1');
      }
      t.skip('MCP SDK not installed in source-only public export');
      return;
    }

    const runId = '20261217_223500_p0_mcp_payload_test';
    const runDir = join(fakeRunsDir, runId);
    const agentConv = 'f0a02222-3333-4444-8555-666677770002';
    mkdirSync(runDir, { recursive: true });
    const nowIso = new Date().toISOString();

    const smallPng = join(runDir, 'small_proof.png');
    const hugePng = join(runDir, 'huge_700k.png');
    writeFileSync(smallPng, MINI_PNG);
    // 650 KiB (> 600 KiB cap) PNG header + padding
    const hugeBuf = Buffer.alloc(650 * 1024, 0x41);
    MINI_PNG.copy(hugeBuf, 0);
    writeFileSync(hugePng, hugeBuf);

    writeTranscript(agentConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Build module cleanly' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'Completed MCP payload contract check.' },
    ]);
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts: nowIso, type: 'run_started', data: { raw_task: 'Verify MCP payload non-duplication', active_studios: ['code_strategy'] } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_mcp_1', stage_id: 'stage_2_compete_1', role: 'W1 · Payload Builder', conversation_id: agentConv } },
        { ts: nowIso, type: 'agent_finished', data: { agent_key: 's2_mcp_1', stage_id: 'stage_2_compete_1', role: 'W1 · Payload Builder', ok: true, conversation_id: agentConv } },
        {
          ts: nowIso,
          type: 'round_judged',
          data: {
            round: 1,
            min_score: 96,
            avg_score: 96,
            rendered_artifacts: [smallPng, hugePng],
            verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }],
          },
        },
        { ts: nowIso, type: 'run_finished', data: { best_min_score: 96 } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const child = spawn(process.execPath, [mcpServerPath], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rpc = createJsonRpcClient(child);
    let rpcId = 1;
    const callTool = async (name, argsObj = {}) => {
      const id = rpcId++;
      rpc.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: argsObj } });
      const raw = await rpc.next();
      return { raw, msg: JSON.parse(raw.text) };
    };
    const assertBriefSummaryOnly = (toolName, res) => {
      const txt = String(res?.content?.[0]?.text || '');
      ok(txt.length > 0 && txt.length < 300, `${toolName} content[0].text must be a brief summary (< 300 chars), got len=${txt.length}`);
      eq(txt.includes('\n'), false, `${toolName} content[0].text must be a 1-line summary`);
      eq(txt.trim().startsWith('{'), false, `${toolName} content[0].text must NOT duplicate full JSON payload`);
      eq(txt.includes('data:image/'), false, `${toolName} content[0].text must NOT inline base64 data URI`);
    };

    try {
      rpc.send({
        jsonrpc: '2.0',
        id: rpcId++,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'foxswarm-p0-test', version: '1.0.0' } },
      });
      await rpc.next();
      rpc.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // 1. open_foxswarm without runId -> explicit: false
      const openDef = await callTool('open_foxswarm', {});
      eq(openDef.msg.result?.structuredContent?.explicit, false, 'default open_foxswarm must return explicit: false');
      ok(typeof openDef.msg.result?.structuredContent?.runs_count === 'number');
      ok(typeof openDef.msg.result?.structuredContent?.latest_status === 'string');

      // 2. open_foxswarm with explicit runId -> explicit: true
      const openExp = await callTool('open_foxswarm', { runId });
      eq(openExp.msg.result?.structuredContent?.run_id, runId);
      eq(openExp.msg.result?.structuredContent?.explicit, true, 'open_foxswarm with runId must return explicit: true');

      // 3. foxswarm_list_runs non-duplicated structuredContent
      const listRes = await callTool('foxswarm_list_runs', {});
      ok(Array.isArray(listRes.msg.result?.structuredContent?.runs));
      ok(listRes.msg.result.structuredContent.runs.some((r) => r.run_id === runId));
      assertBriefSummaryOnly('foxswarm_list_runs', listRes.msg.result);

      // 4. foxswarm_get_run non-duplicated structuredContent
      const runRes = await callTool('foxswarm_get_run', { runId });
      const runSc = runRes.msg.result?.structuredContent;
      eq(runSc?.run_id, runId);
      ok(Array.isArray(runSc?.agents) && runSc.agents.length > 0);
      assertBriefSummaryOnly('foxswarm_get_run', runRes.msg.result);

      // 5. foxswarm_get_chat non-duplicated structuredContent
      const chatRes = await callTool('foxswarm_get_chat', { runId, agentId: 's2_mcp_1' });
      eq(chatRes.msg.result?.structuredContent?.exists, true);
      ok(Array.isArray(chatRes.msg.result?.structuredContent?.events));
      assertBriefSummaryOnly('foxswarm_get_chat', chatRes.msg.result);

      // 6. foxswarm_prefs non-duplicated structuredContent
      const prefsRes = await callTool('foxswarm_prefs', {});
      const prefsObj = prefsRes.msg.result?.structuredContent?.prefs || prefsRes.msg.result?.structuredContent;
      eq(typeof prefsObj?.hideInactive, 'boolean');
      assertBriefSummaryOnly('foxswarm_prefs', prefsRes.msg.result);

      // 7. foxswarm_get_artifact small PNG succeeds cleanly without duplicating dataUri in text
      const smallArt = runSc.artifacts.find((a) => String(a.label || a.path || '').includes('small_proof.png'));
      const hugeArt = runSc.artifacts.find((a) => String(a.label || a.path || '').includes('huge_700k.png'));
      ok(smallArt && hugeArt, 'both small and huge PNG artifacts must be indexed in snapshot');

      const artOk = await callTool('foxswarm_get_artifact', { runId, artifactId: smallArt.id });
      eq(artOk.msg.result?.structuredContent?.mime, 'image/png');
      ok(String(artOk.msg.result?.structuredContent?.dataUri || '').startsWith('data:image/png;base64,'));
      assertBriefSummaryOnly('foxswarm_get_artifact', artOk.msg.result);

      // 8. foxswarm_get_artifact > 600 KiB capped cleanly (< 1 MiB JSON-RPC frame, zero huge base64 dataUri)
      const artHuge = await callTool('foxswarm_get_artifact', { runId, artifactId: hugeArt.id });
      ok(artHuge.raw.rawBytes < 1024 * 1024, `oversized artifact frame ${artHuge.raw.rawBytes} B must stay < 1 MiB`);
      const hugeSc = artHuge.msg.result?.structuredContent;
      eq(Boolean(hugeSc?.dataUri), false, 'artifact > 600 KiB must NOT inline raw base64 dataUri');
      ok(
        Boolean(artHuge.msg.error) || Boolean(artHuge.msg.result?.isError) || Boolean(hugeSc?.error),
        'artifact > 600 KiB must signal cap/error cleanly'
      );
    } finally {
      await stopChild(child);
    }
  });

  it('(d) verifies SEP-1865 bridge extractToolPayload and HTTP/HTTPS iframe MCP detection vs standalone HTTP', async () => {
    const bridgeSrc = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');

    // 1. Behavioral unit test of extractToolPayload(result)
    const extractFn = extractJsFunction(bridgeSrc, 'extractToolPayload');
    ok(extractFn, 'ui/bridge_entry.mjs must define function extractToolPayload(result)');
    const exSb = {};
    runInNewContext(`${extractFn}\nthis.extractToolPayload = extractToolPayload;`, exSb, { filename: 'ui/bridge_entry.mjs#extract' });

    const fromSc = exSb.extractToolPayload({
      structuredContent: { run_id: 'r_sc', explicit: false },
      content: [{ type: 'text', text: 'Opened FoxSwarm (r_sc)' }],
    });
    assert.deepEqual(fromSc, { run_id: 'r_sc', explicit: false });

    const fromFallback = exSb.extractToolPayload({
      content: [{ type: 'text', text: '{"run_id":"r_legacy","runs":[]}' }],
    });
    assert.deepEqual(JSON.parse(JSON.stringify(fromFallback)), { run_id: 'r_legacy', runs: [] });

    const fromBad = exSb.extractToolPayload({ content: [{ type: 'text', text: 'Not JSON summary' }] });
    eq(fromBad, null);

    // 2. Behavioral VM verification across 4 iframe/origin contexts
    const runnableBridge = bridgeSrc
      .replace(/^\s*import\s+\{([\s\S]*?)\}\s+from\s+['"][^'"]+['"];?/gm, (_m, names) => {
        const idents = names
          .split(',')
          .map((s) => s.trim().split(/\s+as\s+/).pop().trim())
          .filter(Boolean);
        return idents.map((id) => (id === 'App' ? 'const App = __StubApp;' : `const ${id} = () => {};`)).join('\n');
      })
      .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, '')
      .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '');

    const probeBridgeEnv = async ({ protocol, href, hasMascots, inIframe, hasSidecar }) => {
      const appInstances = [];
      class StubApp {
        constructor(info, caps) {
          this.info = info;
          this.caps = caps;
          this.connected = false;
          appInstances.push(this);
        }
        async connect() {
          this.connected = true;
        }
        async callServerTool() {
          return { structuredContent: { runs: [], uiPrefs: {} } };
        }
        getHostContext() {
          return {};
        }
        getHostCapabilities() {
          return {};
        }
        sendLog() {}
        openLink() {}
      }
      const parsedUrl = new URL(href);
      const loc = {
        protocol: protocol || parsedUrl.protocol,
        origin: parsedUrl.origin,
        host: parsedUrl.host,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        pathname: parsedUrl.pathname,
        search: parsedUrl.search,
        hash: parsedUrl.hash,
        href: parsedUrl.href,
      };
      const win = {
        location: loc,
        ARENA_MASCOTS: hasMascots ? { directeur: 'data:image/webp;base64,OK' } : undefined,
        sidecar: hasSidecar ? { getContext: () => ({}) } : undefined,
        navigator: { userAgent: 'foxswarm-test' },
        history: { replaceState: () => {} },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => {},
      };
      const parentWin = inIframe ? { postMessage: () => {} } : win;
      win.window = win;
      win.self = win;
      win.parent = parentWin;
      win.top = parentWin;
      const doc = {
        readyState: 'complete',
        documentElement: { dataset: {}, style: { setProperty: () => {} } },
        head: { appendChild: () => {} },
        addEventListener: () => {},
        getElementById: () => null,
        querySelector: () => null,
      };
      runInNewContext(
        runnableBridge,
        {
          __StubApp: StubApp,
          window: win,
          globalThis: win,
          self: win,
          parent: parentWin,
          top: parentWin,
          location: loc,
          document: doc,
          URL,
          URLSearchParams,
          console,
          setTimeout,
          clearTimeout,
          fetch: async () => ({ ok: true, status: 200, json: async () => ({ runs: [], uiPrefs: {} }), text: async () => '{}' }),
          CustomEvent: class CustomEvent {
            constructor(type, opts) {
              this.type = type;
              this.detail = opts?.detail;
            }
          },
        },
        { filename: 'ui/bridge_entry.mjs#p0-env' }
      );
      if (typeof win.ArenaBridge?.init === 'function') {
        await Promise.resolve(win.ArenaBridge.init({ onRunSelected() {}, onTheme() {}, onConversation() {} }));
      }
      const resolvedMode =
        typeof win.ArenaBridge?.getMode === 'function' ? win.ArenaBridge.getMode() : win.ArenaBridge?.mode;
      return { mode: resolvedMode, appCount: appInstances.length, app: appInstances[0] || null };
    };

    // HTTPS bundled MCP App iframe -> MUST stay MCP App (NOT short-circuit to HTTP)
    const httpsBundle = await probeBridgeEnv({
      protocol: 'https:',
      href: 'https://sandbox.antigravity.local/app.html',
      hasMascots: true,
      inIframe: true,
      hasSidecar: false,
    });
    ok(httpsBundle.mode !== 'http' && httpsBundle.appCount >= 1, `HTTPS MCP App bundle must use MCP transport, got: ${JSON.stringify(httpsBundle)}`);
    eq(httpsBundle.app?.info?.version, '1.4.0', 'SEP-1865 App client version must be aligned to 1.4.0');

    // HTTP non-sidecar iframe (even without ARENA_MASCOTS) -> MUST use MCP App transport
    const httpIframe = await probeBridgeEnv({
      protocol: 'http:',
      href: 'http://127.0.0.1:43210/frame.html',
      hasMascots: false,
      inIframe: true,
      hasSidecar: false,
    });
    ok(httpIframe.mode !== 'http' && httpIframe.appCount >= 1, `HTTP non-sidecar iframe must use MCP transport, got: ${JSON.stringify(httpIframe)}`);

    // Standalone localhost HTTP -> MUST keep HTTP mode
    const standaloneHttp = await probeBridgeEnv({
      protocol: 'http:',
      href: 'http://127.0.0.1:43210/',
      hasMascots: false,
      inIframe: false,
      hasSidecar: false,
    });
    eq(standaloneHttp.mode, 'http', 'standalone localhost HTTP must stay in HTTP mode');
    eq(standaloneHttp.appCount, 0);

    // Sidecar iframe (window.sidecar defined) -> MUST stay in HTTP mode
    const sidecarIframe = await probeBridgeEnv({
      protocol: 'http:',
      href: 'http://127.0.0.1:43210/',
      hasMascots: false,
      inIframe: true,
      hasSidecar: true,
    });
    eq(sidecarIframe.mode, 'http', 'Sidecar iframe with window.sidecar must stay in HTTP mode');
    eq(sidecarIframe.appCount, 0);

    ok(bridgeSrc.includes('onteardown'), 'SEP-1865 bridge must wire onteardown handler');
  });

  it('(e) ensures onRunSelected defaults to non-locking explicitRunParam = false and verifies P0 hygiene invariants', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const onRunFn = extractMethodOrCallback(appJs, 'onRunSelected');
    ok(onRunFn, 'ui/app.js must define onRunSelected(runId, meta)');
    ok(
      /state\.explicitRunParam\s*=\s*Boolean\(\s*meta\?\.\s*explicit\s*\)/.test(appJs),
      'onRunSelected must set state.explicitRunParam = Boolean(meta?.explicit)'
    );

    const state = { runId: null, explicitRunParam: false, etag: 'e0' };
    const backing = {
      state,
      Boolean,
      String,
      Number,
      Object,
      Array,
      console,
      window: {},
      document: { getElementById: () => null, querySelector: () => null },
    };
    const envProxy = new Proxy(backing, {
      has: () => true,
      get(target, prop) {
        if (prop === Symbol.unscopables) return undefined;
        if (prop in target) return target[prop];
        return () => Promise.resolve();
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    });
    const sb = { __env: envProxy };
    const wrapped = `with (__env) { this.onRunSelected = (${onRunFn}); }`;
    runInNewContext(wrapped, sb, { filename: 'ui/app.js#p0-onRunSelected' });

    // Default open without meta -> MUST NOT lock global view
    sb.onRunSelected('run_default_1');
    eq(state.explicitRunParam, false, 'onRunSelected without meta must leave explicitRunParam false');

    // Explicit false -> MUST NOT lock
    sb.onRunSelected('run_default_2', { explicit: false });
    eq(state.explicitRunParam, false, 'onRunSelected with explicit: false must keep explicitRunParam false');

    // Explicit true -> locks to requested run
    sb.onRunSelected('run_explicit_3', { explicit: true });
    eq(state.explicitRunParam, true, 'onRunSelected with explicit: true must set explicitRunParam true');

    // Returning to default open clears lock cleanly
    sb.onRunSelected('run_default_4', { explicit: false });
    eq(state.explicitRunParam, false, 'onRunSelected returning to explicit: false must unlock');

    // Static P0 hygiene: zero empty src="" on #emptyFoxImg & zero em/en dashes in test file
    eq(/<img[^>]*id="emptyFoxImg"[^>]*\bsrc=""/i.test(shellHtml), false, '#emptyFoxImg must not ship empty src=""');
    const selfSrc = readFileSync(join(pluginRoot, 'tests', 'backend_core.test.mjs'), 'utf8');
    eq(/[\u2013\u2014]/.test(selfSrc), false, 'tests/backend_core.test.mjs must have zero em/en dashes');
  });
});

// ---------------------------------------------------------------------------
// FoxSwarm v34/v35: Needs-you priority, silent title notifier, bell/sound removal & larger Overview mascots
// ---------------------------------------------------------------------------
describe('FoxSwarm v34/v35: Needs-you priority, silent title notifier, bell/sound removal & larger Overview mascots', () => {
  const eq = assert.strictEqual;
  const neq = assert.notStrictEqual;
  const ok = assert.ok;
  const baseMs = Date.now() - 60000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();

  function writeEvents(runId, events) {
    const dir = join(fakeRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }

  function scanJsBalancedEnd(src, openIdx, openCh = '{', closeCh = '}') {
    let depth = 0;
    let i = openIdx;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    let inRegex = false;
    let inRegexClass = false;
    let prevSig = '';
    while (i < src.length) {
      const ch = src[i];
      const next = src[i + 1];
      if (lineComment) {
        if (ch === '\n') lineComment = false;
        i++;
        continue;
      }
      if (blockComment) {
        if (ch === '*' && next === '/') {
          blockComment = false;
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (inRegex) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '[') inRegexClass = true;
        else if (ch === ']') inRegexClass = false;
        else if (ch === '/' && !inRegexClass) {
          inRegex = false;
          prevSig = '/';
        }
        i++;
        continue;
      }
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          prevSig = ch;
        }
        i++;
        continue;
      }
      if (ch === '/' && next === '/') {
        lineComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        blockComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prevSig)) {
        inRegex = true;
        inRegexClass = false;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i++;
        continue;
      }
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) return i + 1;
      }
      if (!/\s/.test(ch)) prevSig = ch;
      i++;
    }
    return -1;
  }

  function extractAppFunction(src, name) {
    const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
    const m = re.exec(src);
    if (!m) return null;
    const openParen = m.index + m[0].length - 1;
    const afterParams = scanJsBalancedEnd(src, openParen, '(', ')');
    if (afterParams === -1) return null;
    const openBrace = src.indexOf('{', afterParams);
    if (openBrace === -1) return null;
    const endIdx = scanJsBalancedEnd(src, openBrace, '{', '}');
    return endIdx > openBrace ? src.slice(m.index, endIdx) : null;
  }

  function scanCssBalancedEnd(cssText, openIdx) {
    let depth = 0;
    let i = openIdx;
    let quote = null;
    let blockComment = false;
    while (i < cssText.length) {
      const ch = cssText[i];
      const next = cssText[i + 1];
      if (blockComment) {
        if (ch === '*' && next === '/') {
          blockComment = false;
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        blockComment = true;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }

  function collectCssMediaBlocks(cssText, maxWidthPx) {
    const out = [];
    const re = new RegExp(`@media\\s*\\([^)]*max-width\\s*:\\s*${maxWidthPx}px[^)]*\\)\\s*\\{`, 'gi');
    let m;
    while ((m = re.exec(cssText))) {
      const openIdx = m.index + m[0].length - 1;
      const endIdx = scanCssBalancedEnd(cssText, openIdx);
      if (endIdx > openIdx) out.push(cssText.slice(openIdx + 1, endIdx - 1));
    }
    return out.join('\n');
  }

  function extractDivByClass(html, className) {
    const openRe = new RegExp(`<div\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'i');
    const m = openRe.exec(html);
    if (!m) return null;
    let depth = 1;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = m.index + m[0].length;
    let tm;
    while ((tm = tagRe.exec(html))) {
      if (tm[0].startsWith('</')) depth--;
      else if (!tm[0].endsWith('/>')) depth++;
      if (depth === 0) return html.slice(m.index + m[0].length, tm.index);
    }
    return null;
  }

  function hasCssRuleMatching(cssText, selectorRe, propRegexes) {
    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    let m;
    while ((m = ruleRe.exec(cssText))) {
      if (!selectorRe.test(m[1])) continue;
      if (propRegexes.every((pr) => pr.test(m[2]))) return true;
    }
    return false;
  }

  function assertValidNeedsUserSchema(snap, ctx) {
    ok(snap && Array.isArray(snap.agents), `${ctx}: snapshot must include agents array`);
    eq(typeof snap.needs_user_count, 'number', `${ctx}: snapshot root must expose numeric needs_user_count`);
    const actualCount = snap.agents.filter((a) => a.needs_user === true).length;
    eq(snap.needs_user_count, actualCount, `${ctx}: needs_user_count must match agents with needs_user === true`);
    for (const a of snap.agents) {
      eq(typeof a.needs_user, 'boolean', `${ctx}: agent ${a.id} must expose boolean needs_user`);
      eq(typeof a.needs_user_reason, 'string', `${ctx}: agent ${a.id} must expose string needs_user_reason`);
      if (a.needs_user) {
        ok(
          a.needs_user_reason.length > 0 && a.needs_user_reason.length <= 64,
          `${ctx}: agent ${a.id} needs_user_reason must be 1..64 chars, got "${a.needs_user_reason}"`
        );
        eq(/[\u2013\u2014]/.test(a.needs_user_reason), false, `${ctx}: needs_user_reason must have 0 long dashes`);
      } else {
        eq(a.needs_user_reason, '', `${ctx}: agent ${a.id} must have empty needs_user_reason when needs_user is false`);
      }
    }
  }

  it('(a) detects pending ask_question / approval / WAITING_FOR_USER with ETag updates, preserves across merges, and has zero false positives', () => {
    // 1. Live pending ask_question -> needs_user: true, needs_user_count >= 1 -> clears on answer & completion
    const convAsk = 'e3400001-1111-4222-8333-444455550001';
    writeTranscript(convAsk, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>/foxswarm Configure release target</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(52),
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [{ question: 'Which environment should we deploy to?', options: ['Staging', 'Production'] }],
            },
          },
        ],
      },
    ]);
    const snapAsk = core.buildLiveConversationSnapshot(convAsk);
    assertValidNeedsUserSchema(snapAsk, 'live ask_question');
    ok(snapAsk.needs_user_count >= 1, 'pending ask_question must set needs_user_count >= 1');
    const blockedLead = snapAsk.agents.find((a) => a.needs_user === true);
    ok(blockedLead, 'pending ask_question must flag an agent with needs_user: true');

    // Answering and finishing the turn clears needs_user cleanly and invalidates ETag
    writeTranscript(convAsk, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>/foxswarm Configure release target</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(52),
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [{ question: 'Which environment should we deploy to?', options: ['Staging', 'Production'] }],
            },
          },
        ],
      },
      { step_index: 3, type: 'GENERIC', created_at: iso(55), content: 'User answered: Staging' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(57), content: 'Release target configured for Staging.' },
    ]);
    const snapAskDone = core.buildLiveConversationSnapshot(convAsk);
    assertValidNeedsUserSchema(snapAskDone, 'answered ask_question');
    eq(snapAskDone.needs_user_count, 0, 'completed turn after answered ask_question must reset needs_user_count to 0');
    neq(snapAskDone.etag, snapAsk.etag, 'ETag must update when needs_user clears');

    // 2. Normal running tools (read_file, run_command) -> 0 false positives; WAITING_FOR_USER approval -> needs_user: true & ETag update
    const convPerm = 'e3400001-1111-4222-8333-444455550002';
    writeTranscript(convPerm, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>/foxswarm Audit auth module</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(52), tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }] },
    ]);
    const snapRead = core.buildLiveConversationSnapshot(convPerm);
    assertValidNeedsUserSchema(snapRead, 'normal read_file');
    eq(snapRead.status, 'running');
    eq(snapRead.needs_user_count, 0, 'normal in-flight read_file must NOT trigger needs_user');

    writeTranscript(convPerm, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>/foxswarm Audit auth module</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(53),
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --check ui/app.js', toolSummary: 'Syntax check' } }],
      },
    ]);
    const snapCmd = core.buildLiveConversationSnapshot(convPerm);
    assertValidNeedsUserSchema(snapCmd, 'normal run_command');
    eq(snapCmd.needs_user_count, 0, 'normal in-flight run_command must NOT trigger needs_user');

    writeTranscript(convPerm, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>/foxswarm Audit auth module</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(53),
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm publish', toolSummary: 'Publish package' } }],
      },
      {
        step_index: 3,
        type: 'WAITING_FOR_USER',
        status: 'WAITING_FOR_USER',
        created_at: iso(55),
        content: 'Awaiting user approval for command permission',
      },
    ]);
    const snapWait = core.buildLiveConversationSnapshot(convPerm);
    assertValidNeedsUserSchema(snapWait, 'WAITING_FOR_USER approval');
    ok(snapWait.needs_user_count >= 1, 'WAITING_FOR_USER / approval step must set needs_user_count >= 1');
    neq(snapWait.etag, snapCmd.etag, 'ETag must update when transitioning from normal tool to WAITING_FOR_USER');

    // 3. Prose mention of ask_question / WAITING_FOR_USER / approval on a completed turn -> ZERO false positives
    const convProse = 'e3400001-1111-4222-8333-444455550003';
    writeTranscript(convProse, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: '<USER_REQUEST>Add ask_question and WAITING_FOR_USER approval detection</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(45), content: 'Implemented ask_question, permission, and WAITING_FOR_USER checks cleanly.' },
    ]);
    const snapProse = core.buildLiveConversationSnapshot(convProse);
    assertValidNeedsUserSchema(snapProse, 'completed prose turn');
    eq(snapProse.needs_user_count, 0, 'completed turn mentioning ask_question or WAITING_FOR_USER must NOT false-trigger');

    // 4. Active tournament subagent blocked on ask_question -> preserved across continuous chat mergeContinuousAgents + ETag update
    const parentConv = 'e3400001-1111-4222-8333-444455550004';
    const subBlocked = 'e3400001-1111-4222-8333-444455550005';
    const subNormal = 'e3400001-1111-4222-8333-444455550006';
    const priorRun = '20261217_224000_v34_prior_done';
    const activeRun = '20261217_224500_v34_active_needs_user';

    writeEvents(priorRun, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: parentConv, raw_task: 'Prior completed sprint', active_studios: ['code_strategy'], target_score: 93 } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Orchestrator' } },
      { ts: iso(10), type: 'agent_finished', data: { agent_key: 's1_dir', stage_id: 'coordinator', role: 'Orchestrator', ok: true } },
      { ts: iso(14), type: 'round_judged', data: { round: 1, min_score: 95, avg_score: 95, verdicts: [{ judge: 'R1 · Tech', score: 95, blocking_issues: [] }] } },
      { ts: iso(16), type: 'run_finished', data: { best_min_score: 95 } },
    ]);
    const priorSnap = core.getRunSnapshot(priorRun);
    assertValidNeedsUserSchema(priorSnap, 'completed prior run');
    eq(priorSnap.needs_user_count, 0, 'completed tournament must have needs_user_count = 0');

    writeTranscript(subNormal, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(51), content: 'Build regular UI module' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(53), tool_calls: [{ name: 'read_file', args: { Path: 'ui/styles.css' } }] },
    ]);
    writeTranscript(subBlocked, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(51), content: 'Deploy release module' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(53), tool_calls: [{ name: 'read_file', args: { Path: 'package.json' } }] },
    ]);
    writeEvents(activeRun, [
      { ts: iso(50), type: 'run_started', data: { parent_conversation_id: parentConv, raw_task: 'Active needs-you sprint', active_studios: ['apps_web_ui'], target_score: 93 } },
      { ts: iso(51), type: 'agent_started', data: { agent_key: 's2_norm', stage_id: 'stage_2_compete_1', role: 'W1 · Normal Worker', conversation_id: subNormal } },
      { ts: iso(51), type: 'agent_started', data: { agent_key: 's2_blocked', stage_id: 'stage_2_compete_2', role: 'W2 · Blocked Worker', conversation_id: subBlocked } },
    ]);

    const chatBefore = core.getRunSnapshot(`chat_${parentConv}`);
    assertValidNeedsUserSchema(chatBefore, 'continuous chat before block');
    eq(chatBefore.needs_user_count, 0);

    writeTranscript(subBlocked, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(51), content: 'Deploy release module' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(56),
        tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Approve production key rotation?', options: ['Approve', 'Cancel'] }] } }],
      },
    ]);
    for (const rid of [activeRun, `chat_${parentConv}`]) {
      const snapBlocked = core.getRunSnapshot(rid);
      assertValidNeedsUserSchema(snapBlocked, `${rid} after subagent ask_question`);
      ok(snapBlocked.needs_user_count >= 1, `${rid} must propagate needs_user_count >= 1`);
      const agBlocked = snapBlocked.agents.find((a) => a.id === 's2_blocked');
      const agNorm = snapBlocked.agents.find((a) => a.id === 's2_norm');
      eq(agBlocked?.needs_user, true, `${rid} must mark blocked subagent needs_user: true`);
      eq(agNorm?.needs_user, false, `${rid} must keep normal sibling needs_user: false`);
      if (rid === `chat_${parentConv}`) {
        neq(snapBlocked.etag, chatBefore.etag, 'continuous chat ETag must update when needs_user_count changes');
      }
    }

    // 5. overlayLiveParentChat preserves live_lead needs_user & updates needs_user_count
    const convOverlay = 'e3400001-1111-4222-8333-444455550007';
    const ovRun = '20261217_224100_v34_overlay_done';
    writeEvents(ovRun, [
      { ts: iso(0), type: 'run_started', data: { parent_conversation_id: convOverlay, raw_task: 'Overlay base sprint', active_studios: ['code_strategy'], target_score: 93 } },
      { ts: iso(10), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }] } },
      { ts: iso(12), type: 'run_finished', data: { best_min_score: 96 } },
    ]);
    writeTranscript(convOverlay, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(52), content: '<USER_REQUEST>Apply follow-up migration</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(55),
        tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Run destructive migration?', options: ['Yes', 'No'] }] } }],
      },
    ]);
    const snapOv = core.getRunSnapshot(`chat_${convOverlay}`);
    assertValidNeedsUserSchema(snapOv, 'overlayLiveParentChat needs_user');
    ok(snapOv.needs_user_count >= 1, 'overlayLiveParentChat must expose needs_user_count >= 1');
    eq(snapOv.agents.find((a) => a.id === 'live_lead')?.needs_user, true, 'overlayLiveParentChat must mark live_lead needs_user: true');

    // 6. Direct detectAgentNeedsUser edge cases: terminal/cancel guard, multi-turn isolation, explicit waiting status & reason sanitization
    for (const terminalStatus of ['done', 'approved', 'cancelled', 'canceled']) {
      const termRes = core.detectAgentNeedsUser(
        [
          { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: 'Ship build' },
          {
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            created_at: iso(52),
            tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Old question?', options: ['Yes', 'No'] }] } }],
          },
        ],
        terminalStatus,
        'Waiting for user approval'
      );
      eq(termRes.needs_user, false, `terminal status "${terminalStatus}" must NEVER flag needs_user`);
      eq(termRes.needs_user_reason, '', `terminal status "${terminalStatus}" must return empty reason`);
    }

    const cancelStepRes = core.detectAgentNeedsUser(
      [
        { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: 'Run deploy' },
        { step_index: 2, type: 'GOAL_CANCELLED', created_at: iso(53), content: 'Tool execution was cancelled' },
      ],
      'running',
      ''
    );
    eq(cancelStepRes.needs_user, false, 'GOAL_CANCELLED trailing step must NOT flag needs_user');

    const multiTurnRes = core.detectAgentNeedsUser(
      [
        { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: 'Turn 1' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: iso(41),
          tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Stale turn 1 question?', options: ['A', 'B'] }] } }],
        },
        { step_index: 3, type: 'USER_INPUT', created_at: iso(50), content: 'Turn 2 fresh request' },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          created_at: iso(51),
          tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }],
        },
      ],
      'running',
      'Reading ui/app.js'
    );
    eq(multiTurnRes.needs_user, false, 'prior turn ask_question must NOT leak across a new USER_INPUT boundary');

    const longReasonRaw = `Approve production rollout ${String.fromCharCode(8212)} extra detailed confirmation prompt exceeding sixty four characters limit`;
    const waitStatusRes = core.detectAgentNeedsUser([], 'WAITING_FOR_USER', longReasonRaw);
    eq(waitStatusRes.needs_user, true, 'explicit WAITING_FOR_USER status with empty steps must flag needs_user');
    ok(
      waitStatusRes.needs_user_reason.length > 0 && waitStatusRes.needs_user_reason.length <= 64,
      `needs_user_reason must be 1..64 chars, got len=${waitStatusRes.needs_user_reason.length}`
    );
    eq(/[\u2013\u2014]/.test(waitStatusRes.needs_user_reason), false, 'detectAgentNeedsUser must strip em/en dashes from reason');
  });

  it('(b) verifies buildFocusIslandPayload needs_user #1 ranking and createBackgroundNotifier unfocused transition lifecycle in VM', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');

    // 1. VM behavioral test: buildFocusIslandPayload ranks needs_user #1 above newer running agents
    const buildFn = extractAppFunction(appJs, 'buildFocusIslandPayload');
    ok(buildFn, 'ui/app.js must define function buildFocusIslandPayload(...)');
    const islandParts = [];
    for (const helperName of ['stripLongDashes', 'isAgentActivelyRunning', 'isAgentSleeping', 'isAgentNeedsUser', 'shortName']) {
      const h = extractAppFunction(appJs, helperName);
      if (h) islandParts.push(h);
    }
    islandParts.push(buildFn, 'this.buildFocusIslandPayload = buildFocusIslandPayload;');
    const islandSb = {};
    runInNewContext(islandParts.join('\n'), islandSb, { filename: 'ui/app.js#v34-focus-island' });

    const tOld = '2026-12-17T22:50:10.000Z';
    const tNew = '2026-12-17T22:50:55.000Z';
    const mixedSnap = {
      status: 'running',
      needs_user_count: 1,
      live_bar: { active_agents_count: 3, elapsed_s: 92, headline_fr: 'Implementing v34' },
      goal_card: { title: 'Needs-You Priority', subtitle: 'Amber alert takes #1 slot' },
      agents: [
        { id: 'live_lead', raw_stage: 'coordinator', role: 'Orchestrator', status: 'running', updated_at: tNew, needs_user: false, needs_user_reason: '' },
        {
          id: 'w2_fast',
          raw_stage: 'stage_2_compete_2',
          role: 'W2 · Fast Worker',
          conversation_id: 'conv-fast',
          status: 'running',
          updated_at: tNew,
          needs_user: false,
          needs_user_reason: '',
          live_action_fr: 'Editing CSS tokens',
        },
        {
          id: 'w1_blocked',
          raw_stage: 'stage_2_compete_1',
          role: 'W1 · Release Worker',
          conversation_id: 'conv-blocked-1',
          status: 'running',
          updated_at: tOld,
          needs_user: true,
          needs_user_reason: 'Awaiting command approval',
          live_action_fr: 'Waiting for user approval',
        },
      ],
    };
    const pBlocked = islandSb.buildFocusIslandPayload(mixedSnap);
    eq(pBlocked.isLive, true, 'needs_user snapshot must keep Dynamic Island live');
    eq(pBlocked.agentId, 'w1_blocked', 'buildFocusIslandPayload must rank needs_user #1 ahead of newer running agents');
    eq(pBlocked.agent?.conversation_id, 'conv-blocked-1', '1-click Dynamic Island target must be the exact blocked agent');
    eq(
      Boolean(pBlocked.needsUser ?? pBlocked.needs_user ?? pBlocked.isNeedsYou ?? pBlocked.agent?.needs_user),
      true,
      'payload must reflect needs_user state'
    );

    // Even when 0 normal running agents exist and snapshot is paused/waiting, needs_user_count > 0 keeps island live/open
    const waitOnlySnap = {
      status: 'paused',
      needs_user_count: 1,
      agents: [
        {
          id: 'w_wait_only',
          raw_stage: 'stage_2_compete_1',
          role: 'W1 · Prompted Worker',
          conversation_id: 'conv-wait-only',
          status: 'paused',
          updated_at: tOld,
          needs_user: true,
          needs_user_reason: 'Question awaiting answer',
        },
        { id: 'w_done', raw_stage: 'stage_2_compete_2', role: 'W2 · Done', status: 'done', updated_at: tNew, needs_user: false, needs_user_reason: '' },
      ],
    };
    const pWaitOnly = islandSb.buildFocusIslandPayload(waitOnlySnap);
    eq(pWaitOnly.isLive, true, 'needs_user_count > 0 must keep #focusIslandShell open even when no normal agent is running');
    eq(pWaitOnly.agentId, 'w_wait_only');

    // Normal running snapshot (needs_user_count = 0) keeps latest running sub-agent #1
    const normalSnap = {
      status: 'running',
      needs_user_count: 0,
      agents: [
        { id: 'w1_early', raw_stage: 'stage_2_compete_1', role: 'W1 · Early', status: 'running', updated_at: tOld, needs_user: false, needs_user_reason: '' },
        { id: 'w2_latest', raw_stage: 'stage_2_compete_2', role: 'W2 · Latest', status: 'running', updated_at: tNew, needs_user: false, needs_user_reason: '' },
      ],
    };
    const pNormal = islandSb.buildFocusIslandPayload(normalSnap);
    eq(pNormal.isLive, true);
    eq(pNormal.agentId, 'w2_latest');
    eq(Boolean(pNormal.needsUser ?? pNormal.needs_user ?? pNormal.isNeedsYou), false);

    // 2. VM behavioral test: silent createBackgroundNotifier(opts) (unfocused document.title badges, 0 audio, 0 permission prompts)
    const notifierFn = extractAppFunction(appJs, 'createBackgroundNotifier');
    ok(notifierFn, 'ui/app.js must define pure factory function createBackgroundNotifier(opts)');
    const notifierParts = [];
    for (const helperName of ['stripLongDashes', 'shortName', 'isAgentNeedsUser']) {
      const h = extractAppFunction(appJs, helperName);
      if (h) notifierParts.push(h);
    }
    notifierParts.push(notifierFn, 'this.createBackgroundNotifier = createBackgroundNotifier;');

    function spawnNotifierHarness({ permission = 'granted', unfocused = true, noNotificationApi = false } = {}) {
      let isUnfocusedVal = unfocused;
      let audioCtxCreations = 0;
      let permRequestCalls = 0;
      let focusWinCalls = 0;
      const notifications = [];
      const winListeners = new Map();
      const docListeners = new Map();

      class MockNotification {
        constructor(title, options = {}) {
          this.title = title;
          this.options = options;
          this.onclick = null;
          notifications.push({ title, options, instance: this });
        }
        close() {
          this.closed = true;
        }
      }
      MockNotification.permission = permission;
      MockNotification.requestPermission = () => {
        permRequestCalls++;
        return Promise.resolve(MockNotification.permission);
      };

      class SpyAudioContext {
        constructor() {
          audioCtxCreations++;
          this.currentTime = 0;
          this.state = 'running';
          this.destination = {};
        }
        resume() {
          return Promise.resolve();
        }
        createOscillator() {
          audioCtxCreations++;
          return {
            type: 'sine',
            frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
            connect() {},
            start() {},
            stop() {},
          };
        }
        createGain() {
          return {
            gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
            connect() {},
          };
        }
      }

      const notifCtor = noNotificationApi ? undefined : MockNotification;
      const mockDoc = {
        title: 'FoxSwarm',
        get hidden() {
          return isUnfocusedVal;
        },
        hasFocus: () => !isUnfocusedVal,
        addEventListener(type, fn) {
          (docListeners.get(type) || docListeners.set(type, []).get(type)).push(fn);
        },
        removeEventListener() {},
      };
      const mockWin = {
        Notification: notifCtor,
        AudioContext: SpyAudioContext,
        webkitAudioContext: SpyAudioContext,
        document: mockDoc,
        focus() {
          focusWinCalls++;
        },
        addEventListener(type, fn) {
          (winListeners.get(type) || winListeners.set(type, []).get(type)).push(fn);
        },
        removeEventListener() {},
      };

      const sb = {
        window: mockWin,
        globalThis: mockWin,
        document: mockDoc,
        Notification: notifCtor,
        AudioContext: SpyAudioContext,
        webkitAudioContext: SpyAudioContext,
        console,
        setTimeout,
        clearTimeout,
      };
      runInNewContext(notifierParts.join('\n'), sb, { filename: 'ui/app.js#v35-silent-notifier' });

      const inst = sb.createBackgroundNotifier({
        isUnfocused: () => isUnfocusedVal,
        document: mockDoc,
        doc: mockDoc,
        Notification: notifCtor,
        NotificationCtor: notifCtor,
        baseTitle: 'FoxSwarm',
        getBaseTitle: () => 'FoxSwarm',
        cooldownMs: 0,
        throttleMs: 0,
      });

      const feedFn = ['onSnapshot', 'handleSnapshot', 'processSnapshot', 'update', 'push', 'observe', 'check', 'process', 'evaluate', 'ingest', 'tick', 'notify']
        .map((k) => (typeof inst?.[k] === 'function' ? inst[k].bind(inst) : null))
        .find(Boolean);
      ok(typeof feedFn === 'function', 'createBackgroundNotifier must return a snapshot processing method');

      const focusFn = ['onFocus', 'handleFocus', 'clearTitle', 'clearTitleBadge', 'clearBadge', 'restoreTitle', 'markFocused', 'focus']
        .map((k) => (typeof inst?.[k] === 'function' ? inst[k].bind(inst) : null))
        .find(Boolean);
      ok(
        typeof focusFn === 'function' || winListeners.has('focus') || docListeners.has('visibilitychange'),
        'createBackgroundNotifier must provide focus title restoration'
      );

      return {
        feed: (snap) => feedFn(snap),
        triggerFocus: () => {
          isUnfocusedVal = false;
          if (focusFn) focusFn();
          for (const fn of winListeners.get('focus') || []) fn();
          for (const fn of docListeners.get('visibilitychange') || []) fn();
        },
        setUnfocused: (v) => {
          isUnfocusedVal = Boolean(v);
        },
        setPermission: (p) => {
          MockNotification.permission = p;
        },
        get title() {
          return mockDoc.title;
        },
        get notifications() {
          return notifications;
        },
        get audioCtxCreations() {
          return audioCtxCreations;
        },
        get permRequestCalls() {
          return permRequestCalls;
        },
        get focusWinCalls() {
          return focusWinCalls;
        },
      };
    }

    // 2a. Suppresses initial boot hydration (even if unfocused + already needs_user or already done)
    const bootNeeds = spawnNotifierHarness({ permission: 'granted', unfocused: true });
    bootNeeds.feed({
      run_id: 'r_boot_need',
      etag: 'e0',
      status: 'running',
      needs_user_count: 1,
      goal_card: { title: 'Boot Hydration' },
      agents: [{ id: 'a_boot', role: 'W1 · Boot', conversation_id: 'c_boot', status: 'running', needs_user: true, needs_user_reason: 'Awaiting approval' }],
    });
    eq(bootNeeds.notifications.length, 0, 'initial hydration snapshot must NEVER dispatch Notification');
    eq(bootNeeds.audioCtxCreations, 0, 'silent notifier must NEVER instantiate AudioContext');
    eq(bootNeeds.title, 'FoxSwarm', 'initial hydration snapshot must NEVER modify document.title');
    eq(bootNeeds.permRequestCalls, 0, 'notifier must NEVER request Notification permission on boot');

    const bootDone = spawnNotifierHarness({ permission: 'granted', unfocused: true });
    bootDone.feed({
      run_id: 'r_boot_done',
      etag: 'e0',
      status: 'done',
      best_min_score: 96,
      needs_user_count: 0,
      goal_card: { title: 'Already Done' },
      agents: [{ id: 'a_done', role: 'W1 · Done', status: 'done', needs_user: false, needs_user_reason: '' }],
    });
    eq(bootDone.notifications.length, 0, 'booting into an already-done run must suppress notifications');
    eq(bootDone.audioCtxCreations, 0);
    eq(bootDone.title, 'FoxSwarm');

    // 2b. Fires silent document.title transition on new needs_user while unfocused, deduplicates repeat polls, restores title on focus
    const needH = spawnNotifierHarness({ permission: 'granted', unfocused: true });
    needH.feed({
      run_id: 'r_need',
      etag: 'e1',
      status: 'running',
      needs_user_count: 0,
      goal_card: { title: 'Live Sprint' },
      agents: [{ id: 'w1', role: 'W1 · Builder', conversation_id: 'c1', status: 'running', needs_user: false, needs_user_reason: '' }],
    });
    eq(needH.notifications.length, 0);
    eq(needH.title, 'FoxSwarm');

    const blockedSnap1 = {
      run_id: 'r_need',
      etag: 'e2',
      status: 'running',
      needs_user_count: 1,
      goal_card: { title: 'Live Sprint' },
      agents: [
        { id: 'w1', role: 'W1 · Builder', conversation_id: 'c1', status: 'running', needs_user: false, needs_user_reason: '' },
        { id: 'w2_need', role: 'W2 · Deployer', conversation_id: 'c2', status: 'running', needs_user: true, needs_user_reason: 'Awaiting command approval' },
      ],
    };
    needH.feed(blockedSnap1);
    ok(needH.notifications.length <= 1, 'optional passive Notification must fire at most once for a single needs_user transition');
    eq(needH.audioCtxCreations, 0, 'unfocused needs_user transition must stay 100% silent (0 AudioContext)');
    eq(needH.permRequestCalls, 0, 'notifier must NEVER call Notification.requestPermission()');
    neq(needH.title, 'FoxSwarm', 'unfocused needs_user alert must update document.title badge');
    ok(/needs\s*you/i.test(needH.title), `unfocused needs_user title badge must mention Needs you, got "${needH.title}"`);
    eq(/[\u2013\u2014]/.test(needH.title), false, 'document.title badge must have 0 em/en dashes');
    const notifAfterFirst = needH.notifications.length;

    // Repeat polls for the same needs_user agent must deduplicate
    needH.feed({ ...blockedSnap1, etag: 'e3' });
    needH.feed({ ...blockedSnap1, etag: 'e4' });
    eq(needH.notifications.length, notifAfterFirst, 'repeat polls for same needs_user agent must deduplicate');
    eq(needH.audioCtxCreations, 0, 'repeat polls must stay 100% silent');

    // Focus restores clean original document.title immediately
    needH.triggerFocus();
    eq(needH.title, 'FoxSwarm', 'focusing window must restore clean document.title immediately');

    // New needs_user while FOCUSED must stay completely silent
    needH.feed({
      run_id: 'r_need',
      etag: 'e5',
      status: 'running',
      needs_user_count: 2,
      goal_card: { title: 'Live Sprint' },
      agents: [
        ...blockedSnap1.agents,
        { id: 'w3_focused', role: 'W3 · Focused', conversation_id: 'c3', status: 'running', needs_user: true, needs_user_reason: 'Confirm port' },
      ],
    });
    eq(needH.notifications.length, notifAfterFirst, 'transitions while focused must NEVER fire background notifications');
    eq(needH.audioCtxCreations, 0, 'transitions while focused must stay silent');
    eq(needH.title, 'FoxSwarm', 'transitions while focused must NEVER badge document.title');

    // Unfocus again + another brand-new needs_user agent updates title silently
    needH.setUnfocused(true);
    needH.feed({
      run_id: 'r_need',
      etag: 'e6',
      status: 'running',
      needs_user_count: 3,
      goal_card: { title: 'Live Sprint' },
      agents: [
        ...blockedSnap1.agents,
        { id: 'w3_focused', role: 'W3 · Focused', conversation_id: 'c3', status: 'running', needs_user: true, needs_user_reason: 'Confirm port' },
        { id: 'w4_new', role: 'W4 · Reviewer', conversation_id: 'c4', status: 'running', needs_user: true, needs_user_reason: 'Approve diff' },
      ],
    });
    eq(needH.notifications.length, notifAfterFirst === 1 ? 2 : 0, 'distinct new needs_user agent while unfocused must stay consistent with passive Notification mode');
    eq(needH.audioCtxCreations, 0, 'distinct new needs_user alert must stay 100% silent');
    neq(needH.title, 'FoxSwarm');
    ok(/needs\s*you/i.test(needH.title), `re-unfocused needs_user title badge must mention Needs you, got "${needH.title}"`);
    if (needH.notifications.length > 0 && typeof needH.notifications.at(-1).instance.onclick === 'function') {
      needH.notifications.at(-1).instance.onclick();
      eq(needH.title, 'FoxSwarm', 'clicking passive Notification must clear document.title immediately');
    }

    // 2c. running -> done and running -> approved while unfocused set silent [Done] title badge once, deduplicate, and clear on focus
    for (const endStatus of ['done', 'approved']) {
      const doneH = spawnNotifierHarness({ permission: 'granted', unfocused: true });
      doneH.feed({
        run_id: `r_${endStatus}`,
        etag: 'e1',
        status: 'running',
        needs_user_count: 0,
        goal_card: { title: `Run ${endStatus}` },
        agents: [{ id: 'w1', role: 'W1 · Builder', status: 'running', needs_user: false, needs_user_reason: '' }],
      });
      doneH.feed({
        run_id: `r_${endStatus}`,
        etag: 'e2',
        status: endStatus,
        best_min_score: 96,
        current_run_jury_done: true,
        needs_user_count: 0,
        goal_card: { title: `Run ${endStatus}` },
        agents: [{ id: 'w1', role: 'W1 · Builder', status: 'done', needs_user: false, needs_user_reason: '' }],
      });
      ok(doneH.notifications.length <= 1, `running -> ${endStatus} while unfocused must fire at most 1 passive Notification`);
      eq(doneH.audioCtxCreations, 0, `running -> ${endStatus} while unfocused must stay 100% silent`);
      eq(doneH.permRequestCalls, 0);
      neq(doneH.title, 'FoxSwarm', `running -> ${endStatus} while unfocused must badge document.title`);
      ok(/done|approved/i.test(doneH.title), `running -> ${endStatus} title badge must indicate Done, got "${doneH.title}"`);
      const doneNotifCount = doneH.notifications.length;

      // Repeat poll deduplicates
      doneH.feed({
        run_id: `r_${endStatus}`,
        etag: 'e3',
        status: endStatus,
        best_min_score: 96,
        current_run_jury_done: true,
        needs_user_count: 0,
        goal_card: { title: `Run ${endStatus}` },
        agents: [{ id: 'w1', role: 'W1 · Builder', status: 'done', needs_user: false, needs_user_reason: '' }],
      });
      eq(doneH.notifications.length, doneNotifCount, `repeat ${endStatus} poll must deduplicate`);
      doneH.triggerFocus();
      eq(doneH.title, 'FoxSwarm', 'focus must restore clean document.title after completion');

      // Re-unfocusing and receiving another poll for the already-finished run must NOT re-badge
      doneH.setUnfocused(true);
      doneH.feed({
        run_id: `r_${endStatus}`,
        etag: 'e4',
        status: endStatus,
        best_min_score: 96,
        current_run_jury_done: true,
        needs_user_count: 0,
        goal_card: { title: `Run ${endStatus}` },
        agents: [{ id: 'w1', role: 'W1 · Builder', status: 'done', needs_user: false, needs_user_reason: '' }],
      });
      eq(doneH.title, 'FoxSwarm', `repeat ${endStatus} poll after focus must NOT re-badge document.title`);
      eq(doneH.notifications.length, doneNotifCount);
      eq(doneH.audioCtxCreations, 0);
    }

    // 2d. Cancelled transition and clean run_id switch stay completely silent (zero fake Done/Needs-you badge)
    const cancelH = spawnNotifierHarness({ permission: 'granted', unfocused: true });
    cancelH.feed({
      run_id: 'r_cancel',
      etag: 'e1',
      status: 'running',
      needs_user_count: 0,
      agents: [{ id: 'w1', role: 'W1', status: 'running', needs_user: false, needs_user_reason: '' }],
    });
    cancelH.feed({
      run_id: 'r_cancel',
      etag: 'e2',
      status: 'cancelled',
      needs_user_count: 0,
      agents: [{ id: 'w1', role: 'W1', status: 'cancelled', needs_user: false, needs_user_reason: '' }],
    });
    eq(cancelH.title, 'FoxSwarm', 'running -> cancelled must NOT badge document.title');
    eq(cancelH.notifications.length, 0, 'running -> cancelled must NOT fire passive Notification');
    eq(cancelH.audioCtxCreations, 0);

    // Switching to another already-completed run while unfocused re-hydrates silently
    cancelH.feed({
      run_id: 'r_other_done',
      etag: 'e1',
      status: 'done',
      best_min_score: 95,
      needs_user_count: 0,
      agents: [{ id: 'w2', role: 'W2', status: 'done', needs_user: false, needs_user_reason: '' }],
    });
    eq(cancelH.title, 'FoxSwarm', 'switching to a different run_id must re-hydrate silently');
    eq(cancelH.notifications.length, 0);
    eq(cancelH.audioCtxCreations, 0);

    // 2e. Permission gating: default, denied, and absent Notification API never prompt or throw, yet still update silent document.title
    for (const cfg of [
      { label: 'permission=default', permission: 'default', noNotificationApi: false },
      { label: 'permission=denied', permission: 'denied', noNotificationApi: false },
      { label: 'missing Notification API', permission: 'denied', noNotificationApi: true },
    ]) {
      const permH = spawnNotifierHarness({ permission: cfg.permission, unfocused: true, noNotificationApi: cfg.noNotificationApi });
      permH.feed({
        run_id: 'r_perm',
        etag: 'e1',
        status: 'running',
        needs_user_count: 0,
        agents: [{ id: 'w1', role: 'W1', status: 'running', needs_user: false, needs_user_reason: '' }],
      });
      permH.feed({
        run_id: 'r_perm',
        etag: 'e2',
        status: 'running',
        needs_user_count: 1,
        agents: [{ id: 'w2_p', role: 'W2', status: 'running', needs_user: true, needs_user_reason: 'Approve step' }],
      });
      eq(permH.notifications.length, 0, `${cfg.label}: Web Notification must NOT fire unless permission === granted`);
      eq(permH.permRequestCalls, 0, `${cfg.label}: notifier must NEVER call Notification.requestPermission()`);
      eq(permH.audioCtxCreations, 0, `${cfg.label}: notifier must NEVER instantiate AudioContext`);
      ok(permH.title !== 'FoxSwarm' && /needs\s*you/i.test(permH.title), `${cfg.label}: silent document.title badge must still update`);
      permH.triggerFocus();
      eq(permH.title, 'FoxSwarm', `${cfg.label}: focus must restore clean document.title`);

      permH.setUnfocused(true);
      permH.feed({
        run_id: 'r_perm',
        etag: 'e3',
        status: 'done',
        needs_user_count: 0,
        agents: [{ id: 'w2_p', role: 'W2', status: 'done', needs_user: false, needs_user_reason: '' }],
      });
      eq(permH.notifications.length, 0, `${cfg.label}: completion must NOT dispatch Notification`);
      eq(permH.audioCtxCreations, 0);
      ok(permH.title !== 'FoxSwarm' && /done/i.test(permH.title), `${cfg.label}: silent [Done] title badge must update`);
      permH.triggerFocus();
      eq(permH.title, 'FoxSwarm');
    }
  });

  it('(c) enforces zero search inputs, complete bell/sound removal, clean header pill, .is-needs-you, .row-needs-badge, enlarged #panel-overview mascots, bundle budget, 0 BOM, 0 long dashes & portable paths', () => {
    const [sh, css, appJs, graphJs, bridgeMjs, backendMjs, mcpMjs, bun, self] = [
      ['ui', 'shell.html'],
      ['ui', 'styles.css'],
      ['ui', 'app.js'],
      ['ui', 'graph.js'],
      ['ui', 'bridge_entry.mjs'],
      ['shared', 'backend_core.mjs'],
      ['mcp', 'foxswarm_app_server.mjs'],
      ['ui', 'foxswarm.html'],
      ['tests', 'backend_core.test.mjs'],
    ].map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));

    // 1. Strictly ZERO search bar / search input elements anywhere
    for (const [label, txt] of [
      ['ui/shell.html', sh],
      ['ui/styles.css', css],
      ['ui/app.js', appJs],
      ['ui/foxswarm.html', bun],
    ]) {
      eq(txt.includes('memberSearch'), false, `${label} must not contain #memberSearch`);
      eq(txt.includes('members-search'), false, `${label} must not contain .members-search`);
      eq(/type\s*=\s*["']search["']/i.test(txt), false, `${label} must not contain input[type="search"]`);
      eq(/input\s*\[\s*type\s*=\s*["']?search["']?\s*\]/i.test(txt), false, `${label} must not style input[type="search"]`);
    }
    eq(/<input\b[^>]*type\s*=\s*["']text["']/i.test(sh), false, 'ui/shell.html must not add any text search input');

    // 2. Bell & Sound Complete Removal Contract across UI sources and compiled bundle + uncluttered header right pill
    const forbiddenBellSoundTokens = [
      'notifyToggleBtn',
      'notify-btn',
      'playSoftNotificationChime',
      'playGentleWebAudioChime',
      'AudioContext',
      'webkitAudioContext',
      'createOscillator',
      'notifyEnabled',
      'requestPermission',
    ];
    for (const [label, txt] of [
      ['ui/shell.html', sh],
      ['ui/styles.css', css],
      ['ui/app.js', appJs],
      ['ui/foxswarm.html', bun],
    ]) {
      for (const tok of forbiddenBellSoundTokens) {
        eq(txt.includes(tok), false, `${label} must have ZERO occurrences of removed bell/sound token "${tok}"`);
      }
    }

    for (const [label, htmlDoc] of [
      ['ui/shell.html', sh],
      ['ui/foxswarm.html', bun],
    ]) {
      const hdrRightBody = extractDivByClass(htmlDoc, 'hdr-right') || extractDivByClass(htmlDoc, 'header-right');
      ok(hdrRightBody !== null, `${label} must define .hdr-right / .header-right container`);
      ok(
        (hdrRightBody.includes('id="livePill"') || hdrRightBody.includes('id="liveStatus"')) &&
          hdrRightBody.includes('live-pill'),
        `${label} header right container must contain the Live status pill`
      );
      eq(/<button\b/i.test(hdrRightBody), false, `${label} header right container must contain ONLY the Live status pill (zero buttons)`);
      eq(/<svg\b/i.test(hdrRightBody), false, `${label} header right container must contain ZERO bell/audio SVG icons`);
    }

    // Silent createBackgroundNotifier must remain exported on window.FoxSwarmUi
    for (const tok of ['createBackgroundNotifier', 'FoxSwarmUi']) {
      ok(appJs.includes(tok) && bun.includes(tok), `app.js & bundle must export ${tok}`);
    }

    // 3. Needs-you Dynamic Island & row badges (.is-needs-you, .row-needs-badge) + backend schema tokens
    for (const tok of ['needs_user', 'needs_user_reason', 'needs_user_count']) {
      ok(backendMjs.includes(tok), `shared/backend_core.mjs must include ${tok}`);
      ok(appJs.includes(tok) && bun.includes(tok), `app.js & bundle must include ${tok}`);
    }
    ok(css.includes('.is-needs-you') && bun.includes('.is-needs-you'), 'styles.css & bundle must define .is-needs-you');
    ok(css.includes('.row-needs-badge') && bun.includes('.row-needs-badge'), 'styles.css & bundle must define .row-needs-badge');
    ok(appJs.includes('row-needs-badge') && appJs.includes('Needs you'), 'app.js must render .row-needs-badge Needs you pill');
    ok(appJs.includes('is-needs-you') && bun.includes('row-needs-badge'), 'app.js & bundle must wire .is-needs-you and .row-needs-badge');
    ok(/\.row-needs-badge\s*\{[^}]*var\(--warn\)/s.test(css) || /\.is-needs-you[^{]*\{[^}]*var\(--warn\)/s.test(css), 'needs-you accents must use var(--warn)');
    eq(/transition\s*:\s*all\b/i.test(css), false, 'styles.css must contain zero transition: all');

    // 4. Enlarged Overview mascots scoped inside #panel-overview (52px/44px + 480px 48px/41px + 380px 44px/38px + compact 34px/28px)
    ok(
      hasCssRuleMatching(css, /#panel-overview\s+\.agent-row\b(?!\.is-compact)/, [
        /grid-template-columns\s*:\s*52px\s+minmax\(\s*0\s*,\s*1fr\s*\)\s+auto/,
      ]),
      '#panel-overview .agent-row must use 52px minmax(0, 1fr) auto'
    );
    ok(
      hasCssRuleMatching(css, /#panel-overview\s+\.row-tile\b(?!\.is-compact)(?![^,]*\b(?:img|video)\b)/, [
        /width\s*:\s*52px/,
        /height\s*:\s*52px/,
        /border-radius\s*:\s*13px/,
      ]),
      '#panel-overview .row-tile must be 52px x 52px with 13px border-radius'
    );
    ok(
      hasCssRuleMatching(css, /#panel-overview\s+\.row-tile\b(?!\.is-compact)(?:\s*>\s*|\s+)img\b/, [
        /width\s*:\s*44px/,
        /height\s*:\s*44px/,
      ]) &&
        hasCssRuleMatching(css, /#panel-overview\s+\.row-tile\b(?!\.is-compact)(?:\s*>\s*|\s+)video\b/, [
          /width\s*:\s*44px/,
          /height\s*:\s*44px/,
        ]),
      '#panel-overview .row-tile img, video must be 44px x 44px'
    );
    ok(
      hasCssRuleMatching(css, /#panel-overview\s+\.agent-row\.is-compact\b/, [
        /grid-template-columns\s*:\s*34px\s+minmax\(\s*0\s*,\s*1fr\s*\)\s+auto/,
      ]),
      '#panel-overview .agent-row.is-compact must use 34px minmax(0, 1fr) auto'
    );
    ok(
      hasCssRuleMatching(css, /#panel-overview\s+(?:\.agent-row\.is-compact\s+\.row-tile|\.row-tile\.is-compact)\b(?![^,]*\b(?:img|video)\b)/, [
        /width\s*:\s*34px/,
        /height\s*:\s*34px/,
      ]),
      '#panel-overview compact .row-tile must be 34px x 34px'
    );
    ok(
      hasCssRuleMatching(css, /#panel-overview\s+(?:\.agent-row\.is-compact\s+\.row-tile|\.row-tile\.is-compact)(?:\s*>\s*|\s+)img\b/, [
        /width\s*:\s*28px/,
        /height\s*:\s*28px/,
      ]),
      '#panel-overview compact sprite must be 28px x 28px'
    );

    const mq480 = collectCssMediaBlocks(css, 480);
    ok(
      mq480.includes('#panel-overview') &&
        /width\s*:\s*48px/.test(mq480) &&
        /height\s*:\s*48px/.test(mq480) &&
        /width\s*:\s*41px/.test(mq480) &&
        /height\s*:\s*41px/.test(mq480),
      '@media (max-width: 480px) must size #panel-overview tiles to 48px and sprites to 41px'
    );

    const mq380 = collectCssMediaBlocks(css, 380);
    ok(
      mq380.includes('#panel-overview') &&
        /width\s*:\s*44px/.test(mq380) &&
        /height\s*:\s*44px/.test(mq380) &&
        /width\s*:\s*38px/.test(mq380) &&
        /height\s*:\s*38px/.test(mq380),
      '@media (max-width: 380px) must size #panel-overview tiles to 44px and sprites to 38px'
    );
    ok(/#panel-overview\s+\.row-tile/.test(bun), 'compiled bundle must include enlarged #panel-overview .row-tile CSS');

    // 4b. Swarm Goal card visual parity (padding 12px 14px, radius 12px, 11px/0.04em eyebrow, 15px/1.35 title, 13px subtitle)
    ok(
      hasCssRuleMatching(css, /\.goal-card\b/, [/padding\s*:\s*12px\s+14px/, /border-radius\s*:\s*12px/]),
      '.goal-card must match Swarm 12px 14px padding and 12px radius'
    );
    ok(
      hasCssRuleMatching(css, /\.goal-eyebrow\b/, [/font-size\s*:\s*11px/, /letter-spacing\s*:\s*0?\.04em/]),
      '.goal-eyebrow must match Swarm 11px / 0.04em uppercase label'
    );
    ok(
      hasCssRuleMatching(css, /\.goal-title\b/, [/font-size\s*:\s*15px/, /line-height\s*:\s*1\.35/]),
      '.goal-title must match Swarm 15px / 1.35 title scale'
    );
    ok(
      hasCssRuleMatching(css, /\.goal-sub\b/, [/font-size\s*:\s*13px/, /line-height\s*:\s*1\.45/]),
      '.goal-sub must match Swarm 13px / 1.45 subtitle scale'
    );
    ok(sh.includes('id="focusNeedsCue"') && bun.includes('id="focusNeedsCue"'), 'dynamic #focusNeedsCue slot must exist for needs_user Open chat > hint');

    // 5. Bundle size < 4 MiB, 23 WebP sprites, 0 inline webm, 0 BOM, 0 em/en dashes & portable sidecarName check
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'compiled ui/foxswarm.html must stay < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23, 'compiled bundle must embed all 23 WebP sprites');
    eq((bun.match(/data:video\/webm/g) || []).length, 0, 'compiled bundle must embed 0 inline webm payloads');

    eq(sidecarName, 'foxswarm', `portable sidecarName expected foxswarm, got ${sidecarName}`);
    ok(existsSync(sidecarMainPath) && existsSync(sidecarJsonPath), `sidecars/${sidecarName}/main.mjs and sidecar.json must exist`);
    const sidecarCfg = JSON.parse(readFileSync(sidecarJsonPath, 'utf8'));
    eq(sidecarCfg.command, 'node', 'sidecar.json command must stay portable node');

    for (const rel of [
      ['ui', 'shell.html'],
      ['ui', 'styles.css'],
      ['ui', 'app.js'],
      ['ui', 'foxswarm.html'],
      ['shared', 'backend_core.mjs'],
      ['sidecars', sidecarName, 'main.mjs'],
      ['mcp', 'foxswarm_app_server.mjs'],
      ['ui', 'bridge_entry.mjs'],
      ['tests', 'backend_core.test.mjs'],
    ]) {
      const raw = readFileSync(join(pluginRoot, ...rel));
      eq(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel.join('/')} must have 0 UTF-8 BOM`);
    }

    const sidecarSrc = readFileSync(sidecarMainPath, 'utf8');
    const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
    for (const [label, txt] of [
      ['ui/shell.html', sh],
      ['ui/styles.css', css],
      ['ui/app.js', appJs],
      ['ui/graph.js', graphJs],
      ['ui/bridge_entry.mjs', bridgeMjs],
      ['shared/backend_core.mjs', backendMjs],
      [`sidecars/${sidecarName}/main.mjs`, sidecarSrc],
      ['mcp/foxswarm_app_server.mjs', mcpMjs],
      ['ui/foxswarm.html', bun],
    ]) {
      eq(/[\u2013\u2014]/.test(txt), false, `${label} must contain 0 em-dashes or en-dashes`);
      eq(personalPathRe.test(txt), false, `${label} must contain 0 hardcoded personal paths`);
    }
    eq(/[\u2013\u2014]/.test(self), false, 'tests/backend_core.test.mjs must contain 0 em-dashes or en-dashes');
  });
});

// FoxSwarm v36: Recovered by Integrator, incremental transcript reader & Sidecar SSE
describe('FoxSwarm v36: Recovered by Integrator, incremental transcript reader & Sidecar SSE', () => {
  const eq = assert.strictEqual, neq = assert.notStrictEqual, deq = assert.deepStrictEqual, ok = assert.ok;
  const t0 = Date.now() - 90000, iso = (s) => new Date(t0 + s * 1000).toISOString();
  const ev = (s, type, data) => ({ ts: iso(s), type, data });
  const ag = (agent_key, stage_id, role, extra = {}) => ({ agent_key, stage_id, role, ...extra });
  const writeRun = (id, evs) => {
    const dir = join(fakeRunsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return dir;
  };
  const taskFor = (tasks, key, sub) =>
    (tasks || []).find((t) => t.agent_id === key || t.id === key || String(t.id || '').includes(key) || String(t.title || '').includes(sub));

  const openSse = (port, path, ms = 5000) =>
    new Promise((resolve, reject) => {
      let done = false, closing = false, buf = '', onFrame = null;
      const events = [];
      const ct = setTimeout(() => { if (!done) { done = true; try { req.destroy(); } catch {} reject(new Error(`SSE timeout ${path}`)); } }, ms);
      ct.unref?.();
      const req = httpGet({ hostname: '127.0.0.1', port, path, agent: false, headers: { Accept: 'text/event-stream' } }, (res) => {
        clearTimeout(ct); res.setEncoding('utf8'); res.on('error', () => {});
        res.on('data', (c) => {
          buf += c;
          const parts = buf.split(/\r?\n\r?\n/);
          buf = parts.pop() || '';
          for (const blk of parts) {
            let event = 'message', data = '';
            for (const ln of blk.split(/\r?\n/)) {
              if (ln.startsWith('event:')) event = ln.slice(6).trim();
              else if (ln.startsWith('data:')) data += (data ? '\n' : '') + ln.slice(5).trimStart();
            }
            if (data || event !== 'message') { const it = { event, data }; events.push(it); onFrame?.(it); }
          }
        });
        done = true;
        resolve({
          statusCode: res.statusCode, headers: res.headers, events,
          waitFor(name, after = 0, waitMs = 5000) {
            const hit = events.filter((e) => e.event === name);
            if (hit.length > after) return Promise.resolve(hit[after]);
            return new Promise((r, j) => {
              const t = setTimeout(() => { onFrame = null; j(new Error(`SSE timeout "${name}"`)); }, waitMs);
              t.unref?.();
              onFrame = (it) => { if (it.event === name && events.filter((x) => x.event === name).length > after) { clearTimeout(t); onFrame = null; r(it); } };
            });
          },
          async close() {
            closing = true; onFrame = null;
            try { res.destroy(); req.destroy(); } catch {}
            await Promise.race([once(res, 'close').catch(() => {}), new Promise((r) => setTimeout(r, 120).unref?.())]);
          },
        });
      });
      req.on('error', (err) => { clearTimeout(ct); if (!done && !closing) { done = true; reject(err); } });
    });

  it('(a) projects stalled wave workers as Recovered by Integrator on Lead Integrator success and preserves real errors on failure/cancel', () => {
    const K1 = 'stage_2_compete_1', K2 = 'stage_2_compete_2', KS = 'stage_2_synth';
    const w1 = (x) => ag(K1, 'stage_2_compete', 'W1 · HealthyWorker', x);
    const w2 = (x) => ag(K2, 'stage_2_compete', 'W2 · StalledWorker', x);
    const syn = (x) => ag(KS, KS, 'Lead Integrator', x);
    const wave = (start) => [
      ev(0, 'run_started', { active_studios: ['code_strategy', 'apps_web_ui'], target_score: 93, ...start }),
      ev(2, 'agent_started', w1()), ev(2, 'agent_started', w2()),
      ev(18, 'agent_finished', w1({ ok: true, duration_s: 16 })),
      ev(20, 'agent_stalled', w2({ kind: 'stall', recovery_attempt: 0 })),
      ev(21, 'agent_finished', w2({ ok: false, stalled: true, duration_s: 0, error: 'Stalled with no progress' })),
    ];
    const chk = (snap, k, sub, st, rec) => { const t = taskFor(snap.tasks, k, sub); ok(t, k); deq([t.status, Boolean(t.recovered_by_integrator)], [st, rec]); return t; };

    const pConv = 'f3600001-1111-4222-8333-444455550001', okRun = '20261218_001000_v36_recovered_ok';
    const baseOk = [...wave({ parent_conversation_id: pConv, raw_task: 'v36 recovery' }), ev(24, 'agent_started', syn())];
    writeRun(okRun, baseOk);
    const s0 = core.getRunSnapshot(okRun);
    chk(s0, K2, 'StalledWorker', 'error', false);

    const midOk = [...baseOk, ev(45, 'agent_finished', syn({ ok: true, duration_s: 21 })), ev(46, 'agent_started', ag('stage_3_r1_judge', 'stage_3_r1_judge', 'R1 · Tech'))];
    writeRun(okRun, midOk);
    const s1 = core.getRunSnapshot(okRun);
    neq(s1.etag, s0.etag);
    eq(chk(s1, K2, 'StalledWorker', 'done', true).detail, 'Recovered by Integrator');
    chk(s1, K1, 'HealthyWorker', 'done', false); chk(s1, KS, 'Lead Integrator', 'done', false);

    writeRun(okRun, [...midOk, ev(60, 'round_judged', { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }] }), ev(62, 'run_finished', { best_min_score: 96 })]);
    for (const rid of [okRun, `chat_${pConv}`]) {
      const s = core.getRunSnapshot(rid);
      eq(chk(s, K2, 'StalledWorker', 'done', true).detail, 'Recovered by Integrator');
      chk(s, K1, 'HealthyWorker', 'done', false);
    }

    const failRun = '20261218_001100_v36_integrator_failed';
    const failBase = [...wave({ raw_task: 'Failed synth' }), ev(24, 'agent_started', syn()), ev(34, 'agent_finished', syn({ ok: false, duration_s: 10, error: 'Integration failed' }))];
    for (const evs of [failBase, [...failBase, ev(36, 'run_finished', { status: 'failed', ok: false, error: 'Integration failed' })]]) {
      writeRun(failRun, evs);
      const sf = core.getRunSnapshot(failRun);
      neq(chk(sf, K2, 'StalledWorker', 'error', false).detail, 'Recovered by Integrator');
      chk(sf, KS, 'Lead Integrator', 'error', false);
    }

    const cancelRun = '20261218_001200_v36_cancelled_error';
    writeRun(cancelRun, [...wave({ raw_task: 'Cancelled run' }), ev(25, 'run_finished', { status: 'cancelled' })]);
    const sc = core.getRunSnapshot(cancelRun);
    eq(sc.status, 'cancelled');
    neq(chk(sc, K2, 'StalledWorker', 'error', false).detail, 'Recovered by Integrator');
  });

  it('(b) reads >256KB transcripts incrementally on append (including partial lines) matching full parse and resets cleanly on truncate/replace', () => {
    const uid = (n) => `f3600002-1111-4222-8333-44445555000${n}`, cid = uid(1);
    const jl = (step_index, type, s, rest) => JSON.stringify({ step_index, type, created_at: iso(s), ...rest });
    const txPath = (id) => { const d = join(fakeBrainDir, id, '.system_generated', 'logs'); mkdirSync(d, { recursive: true }); return join(d, 'transcript.jsonl'); };
    const norm = (s) => ({
      status: s?.status, goal: [s?.goal_card?.title, s?.goal_card?.subtitle], tasks: s?.tasks, needs: s?.needs_user_count,
      agents: (s?.agents || []).map(({ conversation_id, updated_at, source_run_id, run_id, duration_s, ...r }) => r),
      posts: (s?.board_posts || []).map(({ id, author_conversation_id, ...r }) => r),
    });
    const parity = (n, text) => {
      const refId = uid(n);
      writeFileSync(txPath(refId), text, 'utf8');
      const snap = core.buildLiveConversationSnapshot(cid), tr = core.readAgentTranscript(cid, 60);
      deq(norm(snap), norm(core.buildLiveConversationSnapshot(refId)));
      deq(tr.events, core.readAgentTranscript(refId, 60).events);
      return { snap, tr };
    };
    const makeBig = (title, n, doneTxt = null) => {
      const lines = [jl(1, 'USER_INPUT', 1, { content: `<USER_REQUEST>/foxswarm ${title}</USER_REQUEST>` })], pad = 'a'.repeat(1750);
      for (let i = 0; i < n; i++) lines.push(jl(i + 2, 'PLANNER_RESPONSE', 2, { thinking: `Réseau vérifié ${i} ${pad}` }));
      lines.push(doneTxt ? jl(n + 2, 'PLANNER_RESPONSE', 10, { content: doneTxt }) : jl(n + 2, 'PLANNER_RESPONSE', 10, {
        tool_calls: [{ name: 'update_focus', args: { focus: '"Init >256KB"' } }, { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Head', status: 'done' }, { title: 'Delta', status: 'in_progress' }]) } }],
      }));
      return `${lines.join('\n')}\n`;
    };

    const file = txPath(cid), base = makeBig('Incremental reader', 175);
    ok(Buffer.byteLength(base, 'utf8') > 262144);
    writeFileSync(file, base, 'utf8');
    const s0 = core.buildLiveConversationSnapshot(cid);
    deq([s0.status, s0.goal_card.title.includes('Incremental reader'), core.readAgentTranscript(cid, 60).exists], ['running', true, true]);

    const d1 = `${jl(180, 'PLANNER_RESPONSE', 25, { tool_calls: [{ name: 'update_focus', args: { focus: '"Phase 2 delta"' } }, { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Head', status: 'done' }, { title: 'Delta', status: 'done' }]) } }] })}\n${jl(181, 'GENERIC', 26, { content: 'Ok.' })}\n`;
    appendFileSync(file, d1, 'utf8');
    const r1 = parity(2, base + d1);
    neq(r1.snap.etag, s0.etag); eq(r1.snap.goal_card.subtitle, 'Phase 2 delta');

    const fin = `${jl(182, 'PLANNER_RESPONSE', 35, { content: 'Partial line stitched.' })}\n`, cut = fin.indexOf('stitched');
    appendFileSync(file, fin.slice(0, cut), 'utf8');
    deq([core.buildLiveConversationSnapshot(cid).status, core.readAgentTranscript(cid, 60).exists], ['running', true]);
    appendFileSync(file, fin.slice(cut), 'utf8');
    const r2 = parity(3, base + d1 + fin);
    eq(r2.snap.status, 'paused'); ok(r2.tr.events.some((e) => String(e.text || '').includes('Partial line stitched.')));

    const small = `${jl(1, 'USER_INPUT', 50, { content: '<USER_REQUEST>/foxswarm Truncated</USER_REQUEST>' })}\n${jl(2, 'PLANNER_RESPONSE', 52, { content: 'Reset ok.' })}\n`;
    writeFileSync(file, small, 'utf8'); ok(statSync(file).size < 2048);
    const r3 = parity(4, small);
    ok(r3.snap.goal_card.title.includes('Truncated') && !r3.tr.events.some((e) => String(e.text || '').includes('Partial line')));

    const alpha = makeBig('Head Alpha', 175, 'Alpha marker.'), beta = makeBig('Head Beta', 185, 'Beta marker.');
    ok(Buffer.byteLength(beta, 'utf8') > Buffer.byteLength(alpha, 'utf8') && Buffer.byteLength(alpha, 'utf8') > 262144);
    writeFileSync(file, alpha, 'utf8');
    ok(core.buildLiveConversationSnapshot(cid).goal_card.title.includes('Head Alpha'));
    core.readAgentTranscript(cid, 60);
    writeFileSync(file, beta, 'utf8');
    const bump = new Date(Date.now() + 2000);
    utimesSync(file, bump, bump);
    const r4 = parity(5, beta);
    ok(r4.snap.goal_card.title.includes('Head Beta') && !r4.snap.goal_card.title.includes('Alpha'));
    ok(r4.tr.events.some((e) => String(e.text || '').includes('Beta marker.')) && !r4.tr.events.some((e) => String(e.text || '').includes('Alpha marker.')));
  });

  it('(c) serves live Sidecar GET /api/stream SSE with update push and clean zero-leak close', async () => {
    const sseRunId = '20261218_010000_v36_sse_stream_test';
    const sseDir = writeRun(sseRunId, [ev(0, 'run_started', { raw_task: 'Live SSE', active_studios: ['apps_web_ui'] }), ev(2, 'agent_started', ag('stage_2_compete_1', 'stage_2_compete', 'W1 · SSE'))]);
    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], { cwd: pluginRoot, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '', s1 = null, s2 = null, nudge = null;
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    try {
      await waitForSidecar(child, port, () => stderr);
      s1 = await openSse(port, `/api/stream?runId=${encodeURIComponent(sseRunId)}`);
      eq(s1.statusCode, 200);
      ok((s1.headers['content-type'] || '').toLowerCase().includes('text/event-stream') && (s1.headers['cache-control'] || '').toLowerCase().includes('no-cache'));
      await new Promise((r) => setTimeout(r, 180).unref?.());
      const before = s1.events.filter((e) => e.event === 'update').length;
      appendFileSync(join(sseDir, 'live_events.jsonl'), `${JSON.stringify(ev(10, 'agent_finished', ag('stage_2_compete_1', 'stage_2_compete', 'W1 · SSE', { ok: true, duration_s: 8 })))}\n`, 'utf8');
      nudge = setTimeout(() => { try { appendFileSync(join(sseDir, 'live_events.jsonl'), `${JSON.stringify(ev(12, 'run_finished', { best_min_score: 96 }))}\n`, 'utf8'); writeRun('20261218_010001_v36_sse_nudge', [ev(13, 'run_started', { raw_task: 'SSE nudge' })]); } catch {} }, 700);
      nudge.unref?.();
      eq((await s1.waitFor('update', before, 5000)).event, 'update');
      clearTimeout(nudge); nudge = null; await s1.close(); s1 = null;
      s2 = await openSse(port, '/api/stream');
      eq(s2.statusCode, 200); ok((s2.headers['content-type'] || '').toLowerCase().includes('text/event-stream'));
      await s2.close(); s2 = null;
      eq((await fetch(`http://127.0.0.1:${port}/api/runs`)).status, 200);
    } finally {
      if (nudge) clearTimeout(nudge); if (s1) await s1.close(); if (s2) await s2.close(); await stopChild(child);
    }
    ok(child.exitCode !== null || child.killed, 'Sidecar exited cleanly');
  });

  it('(d) enforces v36 CSS/JS/Sidecar/bundle invariants (zero bell/sound/search-bar, .is-recovered, subscribe/EventSource, < 4 MiB, 0 BOM, 0 long dashes)', () => {
    const files = [['ui', 'shell.html'], ['ui', 'styles.css'], ['ui', 'app.js'], ['ui', 'graph.js'], ['ui', 'bridge_entry.mjs'], ['shared', 'backend_core.mjs'], ['sidecars', sidecarName, 'main.mjs'], ['mcp', 'foxswarm_app_server.mjs'], ['ui', 'foxswarm.html'], ['tests', 'backend_core.test.mjs']];
    const srcs = files.map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));
    const [sh, css, appJs, , bridgeMjs, backendMjs, sidecarSrc, , bun] = srcs;
    const ban = ['notifyToggleBtn', 'notify-btn', 'playSoftNotificationChime', 'playGentleWebAudioChime', 'AudioContext', 'webkitAudioContext', 'createOscillator', 'notifyEnabled', 'requestPermission', 'memberSearch', 'members-search'];
    for (const txt of [sh, css, appJs, bun]) { for (const tok of ban) eq(txt.includes(tok), false, tok); eq(/type\s*=\s*["']search["']/i.test(txt), false); }
    for (const doc of [sh, bun]) {
      const m = /<div\b[^>]*class="[^"]*\b(?:hdr-right|header-right)\b[^"]*"[^>]*>/i.exec(doc); ok(m);
      let d = 1, end = -1; const re = /<\/?div\b[^>]*>/gi; re.lastIndex = m.index + m[0].length;
      for (let tm; (tm = re.exec(doc)); ) { d += tm[0].startsWith('</') ? -1 : tm[0].endsWith('/>') ? 0 : 1; if (d === 0) { end = tm.index; break; } }
      const h = end > -1 ? doc.slice(m.index + m[0].length, end) : '';
      ok(end > -1 && !/<button\b/i.test(h) && !/<svg\b/i.test(h));
    }
    ok(backendMjs.includes('recovered_by_integrator') && backendMjs.includes('Recovered by Integrator'));
    ok(backendMjs.includes('openSync') && backendMjs.includes('readSync') && /(?:262144|256\s*\*\s*1024)/.test(backendMjs));
    for (const tok of ['recovered_by_integrator', 'is-recovered', 'Recovered by Integrator', 'subscribe']) ok(appJs.includes(tok) && bun.includes(tok), tok);
    ok(/(?:\b8000\b|\b8_000\b)/.test(appJs) && /(?:\b8000\b|\b8_000\b)/.test(bun));
    ok(/\.task-row\.is-recovered\b/.test(css) && /\.task-row\.is-recovered\b/.test(bun) && !/transition\s*:\s*all\b/i.test(css));
    ok(sidecarSrc.includes('/api/stream') && sidecarSrc.includes('text/event-stream') && /no-cache/i.test(sidecarSrc));
    ok(/\bping\b/.test(sidecarSrc) && /\bupdate\b/.test(sidecarSrc) && /\bwatch\s*\(/.test(sidecarSrc) && /\.unref\b/.test(sidecarSrc) && /\.(?:on|once)\(\s*['"]close['"]/.test(sidecarSrc));
    for (const tok of ['subscribe', 'EventSource', '/api/stream']) ok(bridgeMjs.includes(tok) && bun.includes(tok));
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024);
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23);
    eq((bun.match(/data:video\/webm/g) || []).length, 0);
    const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
    files.forEach((rel, i) => {
      eq(readFileSync(join(pluginRoot, ...rel)).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel.join('/')} BOM`);
      eq(/[\u2013\u2014]/.test(srcs[i]), false, `${rel.join('/')} long dash`);
      if (i < 9) eq(personalPathRe.test(srcs[i]), false, `${rel.join('/')} personal path`);
    });
  });
});

// FoxSwarm v37: Solo mascot fix, Final Render viewer, scoped Jury chat & Island alert
describe('FoxSwarm v37: Solo mascot fix, Final Render viewer, scoped Jury chat & Island alert', () => {
  const eq = assert.strictEqual, neq = assert.notStrictEqual, ok = assert.ok;
  const baseMs = Date.now() - 120000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const ev = (s, type, data) => ({ ts: iso(s), type, data });
  const MINI_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const makeFakeMp4 = (size = 4096, seed = 1) => {
    const buf = Buffer.alloc(size);
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
    ]);
    ftyp.copy(buf, 0);
    for (let i = ftyp.length; i < size; i++) buf[i] = (i + seed * 17) & 0xff;
    return buf;
  };
  const writeRun = (id, evs) => {
    const dir = join(fakeRunsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return dir;
  };
  const scanJsBalancedEnd = (src, openIdx, openCh = '{', closeCh = '}') => {
    let depth = 0, i = openIdx, quote = null, lineComment = false, blockComment = false, inRegex = false, inRegexClass = false, prevSig = '';
    while (i < src.length) {
      const ch = src[i], next = src[i + 1];
      if (lineComment) { if (ch === '\n') lineComment = false; i++; continue; }
      if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i += 2; continue; } i++; continue; }
      if (inRegex) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inRegexClass = true;
        else if (ch === ']') inRegexClass = false;
        else if (ch === '/' && !inRegexClass) { inRegex = false; prevSig = '/'; }
        i++; continue;
      }
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) { quote = null; prevSig = ch; }
        i++; continue;
      }
      if (ch === '/' && next === '/') { lineComment = true; i += 2; continue; }
      if (ch === '/' && next === '*') { blockComment = true; i += 2; continue; }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prevSig)) { inRegex = true; inRegexClass = false; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
      if (ch === openCh) depth++;
      else if (ch === closeCh) { depth--; if (depth === 0) return i + 1; }
      if (!/\s/.test(ch)) prevSig = ch;
      i++;
    }
    return -1;
  };
  const extractAppFunction = (src, name) => {
    const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
    if (!m) return null;
    const afterParams = scanJsBalancedEnd(src, m.index + m[0].length - 1, '(', ')');
    if (afterParams === -1) return null;
    const openBrace = src.indexOf('{', afterParams);
    if (openBrace === -1) return null;
    const endIdx = scanJsBalancedEnd(src, openBrace, '{', '}');
    return endIdx > openBrace ? src.slice(m.index, endIdx) : null;
  };
  const collectTransitiveAppFns = (src, rootNames) => {
    const collected = new Map();
    const queue = [...rootNames];
    while (queue.length) {
      const name = queue.shift();
      if (collected.has(name)) continue;
      const code = extractAppFunction(src, name);
      if (!code) continue;
      collected.set(name, code);
      for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
        const callee = m[1];
        if (
          !collected.has(callee) &&
          callee !== name &&
          !/^(?:render|mount|bind|init|poll|fetch|open|setTab|schedule|apply|sync)/i.test(callee)
        ) {
          queue.push(callee);
        }
      }
    }
    return [...collected.values()].join('\n');
  };

  it('(a) keeps solo update_steps tasks on directeur/Orchestrator regardless of specialist keywords while preserving real sub-agent & tournament mascots', () => {
    // 1. Solo conversation (0 sub-agents): specialist keywords like fusionner/verifier MUST NEVER spawn octopus/owl mascots
    const soloConv = 'f3700001-1111-4222-8333-444455550001';
    const soloSteps = JSON.stringify([
      { title: 'Fusionner les patches et synthétiser la release', status: 'done' },
      { title: 'Vérifier les tests, auditer le code et valider avec le jury', status: 'in_progress' },
      { title: 'Designer la maquette UI et comparer A/B visuel', status: 'pending' },
      { title: 'Explorer le repo et implémenter le parser backend', status: 'pending' },
    ]);
    writeTranscript(soloConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(10), content: '<USER_REQUEST>/foxswarm Solo polish pass</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(12),
        tool_calls: [{ name: 'update_steps', args: { steps: soloSteps } }],
      },
    ]);
    const soloSnap = core.buildLiveConversationSnapshot(soloConv);
    ok(soloSnap && soloSnap.tasks.length === 4, 'solo snapshot must expose all 4 update_steps tasks');
    for (const task of soloSnap.tasks) {
      eq(task.mascot_key, 'directeur', `solo task "${task.title}" must stay directeur, got ${task.mascot_key}`);
      eq(task.agent_role, 'Orchestrator', `solo task "${task.title}" must stay Orchestrator, got ${task.agent_role}`);
      neq(task.mascot_key, 'fusionneur', 'solo task must never get fake octopus fusionneur mascot');
      neq(task.mascot_key, 'juge_tech', 'solo task must never get fake owl juge_tech mascot');
    }

    // 2. Solo follow-up overlaid onto a finished tournament (chat_<convId>) also keeps directeur/Orchestrator
    const ovConv = 'f3700001-1111-4222-8333-444455550002';
    const priorRunId = '20261218_131110_v37_prior_tourney';
    writeRun(priorRunId, [
      ev(0, 'run_started', { parent_conversation_id: ovConv, raw_task: 'Prior tournament', active_studios: ['code_strategy'] }),
      ev(2, 'agent_started', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' }),
      ev(8, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(12, 'round_judged', { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }] }),
      ev(14, 'run_finished', { best_min_score: 96 }),
    ]);
    writeTranscript(ovConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(40), content: '<USER_REQUEST>Quick solo follow-up</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(42),
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: 'Fusionner les deux helpers', status: 'in_progress' },
                { title: 'Vérifier la syntaxe finale', status: 'pending' },
              ]),
            },
          },
        ],
      },
    ]);
    const ovSnap = core.getRunSnapshot(`chat_${ovConv}`);
    ok(ovSnap && ovSnap.tasks.length === 2);
    eq(ovSnap.is_solo_turn, true);
    for (const task of ovSnap.tasks) {
      eq(task.mascot_key, 'directeur', `overlaid solo task "${task.title}" must stay directeur`);
      eq(task.agent_role, 'Orchestrator', `overlaid solo task "${task.title}" must stay Orchestrator`);
    }

    // 3. Mixed turn with 1 real sub-agent: matched step keeps real sub-agent mascot, unmatched Orchestrator steps stay directeur
    const mixConv = 'f3700001-1111-4222-8333-444455550003';
    writeTranscript(mixConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(50), content: '<USER_REQUEST>/foxswarm Audit & merge</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(52),
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: 'Fusionner les notes de cadrage', status: 'done' },
                { title: 'Inspecter shared/backend_core.mjs', status: 'in_progress' },
                { title: 'Vérifier la release finale', status: 'pending' },
              ]),
            },
          },
          {
            name: 'invoke_subagent',
            args: { Role: '"Codebase Researcher"', TypeName: '"research"', Prompt: '"Inspect backend_core.mjs"' },
          },
        ],
      },
    ]);
    const mixSnap = core.buildLiveConversationSnapshot(mixConv);
    eq(mixSnap.tasks.length, 3);
    eq(mixSnap.tasks[0].mascot_key, 'directeur', 'unmatched done step with Fusionner must stay directeur');
    eq(mixSnap.tasks[0].agent_role, 'Orchestrator');
    eq(mixSnap.tasks[1].mascot_key, 'ancrage', 'active step matched to real Codebase Researcher keeps ancrage');
    eq(mixSnap.tasks[2].mascot_key, 'directeur', 'unmatched pending step with Verifier must stay directeur');
    eq(mixSnap.tasks[2].agent_role, 'Orchestrator');

    // 4. Real tournament tracks & judges continue using their exact specialist mascots
    const tourRunId = '20261218_131120_v37_real_tourney_mascots';
    writeRun(tourRunId, [
      ev(0, 'run_started', { raw_task: 'Real tournament mascots check', active_studios: ['code_strategy'] }),
      ev(2, 'agent_started', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' }),
      ev(8, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(10, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' }),
    ]);
    const tourSnap = core.getRunSnapshot(tourRunId);
    const synthTask = tourSnap.tasks.find((t) => t.agent_id === 's2_synth' || t.id === 's2_synth' || String(t.title || '').includes('Lead Integrator'));
    const judgeTask = tourSnap.tasks.find((t) => t.agent_id === 's3_j1' || t.id === 's3_j1' || String(t.title || '').includes('Technical'));
    eq(synthTask?.mascot_key, 'fusionneur', 'real tournament Lead Integrator keeps fusionneur');
    eq(judgeTask?.mascot_key, 'juge_tech', 'real tournament Technical Judge keeps juge_tech');
  });

  it('(b) gates final_render strictly to visual deliverables and scopes jury_chat_open strictly to active visual Jury/Improver runs', () => {
    // 1. Pure-code run (both running in Jury stage AND finished): final_render MUST be null & jury_chat_open MUST be false
    const codeRunId = '20261218_131200_v37_pure_code_run';
    const codeDir = writeRun(codeRunId, [
      ev(0, 'run_started', { raw_task: 'Refactor parser engine', active_studios: ['code_strategy'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' }),
      ev(8, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(10, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' }),
    ]);
    writeFileSync(join(codeDir, 'summary.md'), '# Pure code output\n', 'utf8');
    writeFileSync(join(codeDir, 'metrics.json'), JSON.stringify({ passed: 42 }), 'utf8');

    const codeRunSnap = core.getRunSnapshot(codeRunId);
    eq(codeRunSnap.status, 'running');
    eq(codeRunSnap.final_render, null, 'pure-code running run must return final_render: null');
    eq(codeRunSnap.jury_chat_open, false, 'pure-code running run must return jury_chat_open: false');
    ok(Array.isArray(codeRunSnap.jury_notes), 'snapshot must expose jury_notes array');

    writeRun(codeRunId, [
      ev(0, 'run_started', { raw_task: 'Refactor parser engine', active_studios: ['code_strategy'], target_score: 93 }),
      ev(8, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(14, 'round_judged', { round: 1, min_score: 96, avg_score: 96, rendered_artifacts: [], verdicts: [{ judge: 'R1 · Tech', score: 96, blocking_issues: [] }] }),
      ev(16, 'run_finished', { best_min_score: 96 }),
    ]);
    const codeDoneSnap = core.getRunSnapshot(codeRunId);
    eq(codeDoneSnap.status, 'done');
    eq(codeDoneSnap.final_render, null, 'pure-code finished run must return final_render: null');
    eq(codeDoneSnap.jury_chat_open, false, 'pure-code finished run must return jury_chat_open: false');

    // Solo live conversation also has final_render: null & jury_chat_open: false
    const soloConv = 'f3700002-1111-4222-8333-444455550001';
    writeTranscript(soloConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(10), content: '<USER_REQUEST>/foxswarm Quick CLI tweak</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(12), tool_calls: [{ name: 'read_file', args: { Path: 'package.json' } }] },
    ]);
    const soloSnap = core.buildLiveConversationSnapshot(soloConv);
    eq(soloSnap.final_render, null, 'solo live snapshot must expose final_render: null');
    eq(soloSnap.jury_chat_open, false, 'solo live snapshot must expose jury_chat_open: false');

    // 2. Visual video run lifecycle: pre-Jury (closed) -> Jury running (open) -> Improver/R2 revision bump (open) -> Done (persists render, closes chat!)
    const vidConv = 'f3700002-1111-4222-8333-444455550002';
    const vidRunId = '20261218_131300_v37_visual_video_run';
    const vidDir = join(fakeRunsDir, vidRunId);
    mkdirSync(vidDir, { recursive: true });
    const mp4V1 = join(vidDir, 'final_promo_v1.mp4');
    const mp4V2 = join(vidDir, 'final_promo_v2.mp4');
    const heroDesktop = join(vidDir, 'hero_desktop_1440.png');
    const heroMobile = join(vidDir, 'hero_mobile_390.png');
    const proof1 = join(vidDir, 'intermediate_proof_1.png');
    const proof2 = join(vidDir, 'intermediate_proof_2.png');
    const proof3 = join(vidDir, 'intermediate_proof_3.png');
    writeFileSync(mp4V1, makeFakeMp4(4096, 1));
    for (const p of [heroDesktop, heroMobile, proof1, proof2, proof3]) writeFileSync(p, MINI_PNG);
    const allV1Visuals = [proof1, proof2, heroDesktop, mp4V1, heroMobile, proof3];

    // 2a. Pre-Jury build phase: jury_chat_open MUST remain false
    const preEvs = [
      ev(0, 'run_started', { parent_conversation_id: vidConv, raw_task: 'Launch trailer video', active_studios: ['video_motion', 'apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Motion Track' }),
    ];
    writeRun(vidRunId, preEvs);
    const preSnap = core.getRunSnapshot(vidRunId);
    eq(preSnap.jury_chat_open, false, 'pre-Jury build phase must keep jury_chat_open: false');

    // 2b. Jury-stage running with 6 visual deliverables: video prioritized, items <= 3, jury_chat_open: true
    const juryEvs = [
      ...preEvs,
      ev(10, 'agent_finished', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Motion Track', ok: true }),
      ev(12, 'agent_started', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' }),
      ev(20, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(21, 'final_render_ready', {
        round: 1,
        stage_id: 'stage_3_r1_judge',
        rendered_artifacts: allV1Visuals,
        artifacts: allV1Visuals,
        files: allV1Visuals,
        primary: mp4V1,
      }),
      ev(22, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' }),
    ];
    writeRun(vidRunId, juryEvs);
    let rev1 = '', etag1 = '';
    for (const rid of [vidRunId, `chat_${vidConv}`]) {
      const s = core.getRunSnapshot(rid);
      eq(s.status, 'running', `${rid} must be running`);
      ok(s.final_render && s.final_render.ready === true, `${rid} must expose final_render.ready: true`);
      eq(s.final_render.kind, 'video', `${rid} must prioritize video over screenshots`);
      ok(typeof s.final_render.revision === 'string' && s.final_render.revision.length > 0, `${rid} must expose non-empty revision`);
      ok(s.final_render.primary && typeof s.final_render.primary.id === 'string' && s.final_render.primary.id.length > 0);
      eq(s.final_render.primary.kind, 'video');
      eq(String(s.final_render.primary.ext || '').replace(/^\./, '').toLowerCase(), 'mp4');
      eq(s.final_render.primary.mime, 'video/mp4');
      ok(String(s.final_render.primary.name || '').includes('final_promo_v1.mp4'));
      ok(typeof s.final_render.primary.url_hint === 'string' && s.final_render.primary.url_hint.length > 0);
      ok(
        Array.isArray(s.final_render.items) && s.final_render.items.length >= 1 && s.final_render.items.length <= 6,
        `${rid} final_render.items must be capped at <= 6, got ${s.final_render.items?.length}`
      );
      eq(s.jury_chat_open, true, `${rid} running visual Jury stage must open jury_chat_open: true`);
      if (rid === vidRunId) { rev1 = s.final_render.revision; etag1 = s.etag; }
    }

    // 2c. Improver phase stays open; new round 2 video bumps final_render.revision & invalidates ETag
    const impEvs = [
      ...juryEvs,
      ev(30, 'round_judged', {
        round: 1,
        min_score: 88,
        avg_score: 88,
        rendered_artifacts: allV1Visuals,
        verdicts: [{ judge: 'R1 · Tech', score: 88, blocking_issues: ['Tighten easing'] }],
      }),
      ev(32, 'agent_started', { agent_key: 's3_imp1', stage_id: 'stage_3_r1_improve', role: 'R1 · Improver' }),
    ];
    writeRun(vidRunId, impEvs);
    const impSnap = core.getRunSnapshot(vidRunId);
    eq(impSnap.final_render?.ready, true);
    eq(impSnap.jury_chat_open, true, 'active visual Improver phase must keep jury_chat_open: true');

    writeFileSync(mp4V2, makeFakeMp4(5120, 2));
    const newerTime = new Date(Date.now() + 2500);
    utimesSync(mp4V2, newerTime, newerTime);
    const r2Evs = [
      ...impEvs,
      ev(42, 'agent_finished', { agent_key: 's3_imp1', stage_id: 'stage_3_r1_improve', role: 'R1 · Improver', ok: true }),
      ev(43, 'final_render_ready', {
        round: 2,
        stage_id: 'stage_3_r2_judge',
        rendered_artifacts: [mp4V2, heroDesktop],
        artifacts: [mp4V2, heroDesktop],
        files: [mp4V2, heroDesktop],
        primary: mp4V2,
      }),
      ev(44, 'agent_started', { agent_key: 's3_j2', stage_id: 'stage_3_r2_judge', role: 'R2 · Technical & Proof Judge' }),
    ];
    writeRun(vidRunId, r2Evs);
    const r2Snap = core.getRunSnapshot(vidRunId);
    eq(r2Snap.final_render?.ready, true);
    neq(r2Snap.final_render.revision, rev1, 'newer round 2 render must bump final_render.revision');
    neq(r2Snap.etag, etag1, 'final_render.revision change must invalidate ETag');
    eq(r2Snap.jury_chat_open, true);

    // 2d. Finished run: final_render.ready STAYS true, jury_chat_open FLIPS to false, ETag invalidates
    writeRun(vidRunId, [
      ...r2Evs,
      ev(52, 'round_judged', {
        round: 2,
        min_score: 96,
        avg_score: 96,
        rendered_artifacts: [mp4V2, heroDesktop],
        verdicts: [{ judge: 'R2 · Tech', score: 96, blocking_issues: [] }],
      }),
      ev(55, 'run_finished', { best_min_score: 96 }),
    ]);
    for (const rid of [vidRunId, `chat_${vidConv}`]) {
      const doneSnap = core.getRunSnapshot(rid);
      eq(doneSnap.status, 'done');
      ok(doneSnap.final_render && doneSnap.final_render.ready === true, `${rid} must keep final_render.ready: true after finish`);
      eq(doneSnap.final_render.kind, 'video');
      eq(doneSnap.jury_chat_open, false, `${rid} must flip jury_chat_open to false when finished`);
      if (rid === vidRunId) neq(doneSnap.etag, r2Snap.etag, 'finish transition must invalidate ETag');
    }

    // 3. Visual image-only run + cancelled & failed runs strictly close jury_chat_open
    const imgRunId = '20261218_131330_v37_visual_image_run';
    const imgDir = join(fakeRunsDir, imgRunId);
    mkdirSync(imgDir, { recursive: true });
    const imgFiles = ['hero_final_desktop.png', 'hero_final_mobile.png', 'proof_a.png', 'proof_b.png'].map((f) => {
      const full = join(imgDir, f);
      writeFileSync(full, MINI_PNG);
      return full;
    });
    const imgJuryEvs = [
      ev(0, 'run_started', { raw_task: 'Landing hero visual polish', active_studios: ['apps_web_ui'] }),
      ev(10, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(11, 'final_render_ready', { round: 1, rendered_artifacts: imgFiles, artifacts: imgFiles, files: imgFiles }),
      ev(12, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark' }),
    ];
    writeRun(imgRunId, imgJuryEvs);
    const imgSnap = core.getRunSnapshot(imgRunId);
    eq(imgSnap.final_render?.ready, true);
    eq(imgSnap.final_render?.kind, 'image');
    eq(imgSnap.final_render?.primary?.kind, 'image');
    eq(imgSnap.final_render?.primary?.mime, 'image/png');
    ok(imgSnap.final_render.items.length >= 1 && imgSnap.final_render.items.length <= 6);
    eq(imgSnap.jury_chat_open, true);

    writeRun(imgRunId, [...imgJuryEvs, ev(20, 'run_finished', { status: 'cancelled' })]);
    eq(core.getRunSnapshot(imgRunId).jury_chat_open, false, 'cancelled visual run must set jury_chat_open: false');

    const failRunId = '20261218_131340_v37_visual_failed_run';
    const failDir = join(fakeRunsDir, failRunId);
    mkdirSync(failDir, { recursive: true });
    const failPng = join(failDir, 'hero_final.png');
    writeFileSync(failPng, MINI_PNG);
    writeRun(failRunId, [
      ev(0, 'run_started', { raw_task: 'Failed visual run', active_studios: ['apps_web_ui'] }),
      ev(10, 'final_render_ready', { round: 1, rendered_artifacts: [failPng], artifacts: [failPng], files: [failPng] }),
      ev(15, 'run_finished', { status: 'failed', ok: false, error: 'Render failed' }),
    ]);
    eq(core.getRunSnapshot(failRunId).jury_chat_open, false, 'failed visual run must set jury_chat_open: false');
  });

  it('(c) streams .mp4 via Sidecar HTTP 206 Partial Content Range requests and enforces CSRF-protected POST/DELETE /api/jury-note with attachments, ETag invalidation & security rejections', async () => {
    const runId = '20261218_131500_v37_sidecar_http_test';
    const runDir = join(fakeRunsDir, runId);
    const safeWs = join(tmpRoot, 'v37_ws_safe');
    mkdirSync(runDir, { recursive: true });
    mkdirSync(safeWs, { recursive: true });

    const mp4Buf = makeFakeMp4(4096, 7);
    const mp4Path = join(runDir, 'final_promo.mp4');
    const evilSvgPath = join(runDir, 'evil_xss.svg');
    writeFileSync(mp4Path, mp4Buf);
    writeFileSync(evilSvgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

    writeRun(runId, [
      ev(0, 'run_started', { raw_task: 'Sidecar v37 HTTP 206 & Jury Notes', workspace_dir: safeWs, active_studios: ['video_motion', 'apps_web_ui'], target_score: 93 }),
      ev(10, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true }),
      ev(11, 'final_render_ready', { round: 1, rendered_artifacts: [mp4Path], artifacts: [mp4Path], files: [mp4Path], primary: mp4Path }),
      ev(12, 'round_judged', { round: 1, min_score: 89, avg_score: 89, rendered_artifacts: [mp4Path, evilSvgPath], verdicts: [{ judge: 'R1 · Tech', score: 89, blocking_issues: ['Refine intro'] }] }),
      ev(14, 'agent_started', { agent_key: 's3_imp1', stage_id: 'stage_3_r1_improve', role: 'R1 · Improver' }),
    ]);

    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      cwd: pluginRoot,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

    try {
      await waitForSidecar(child, port, () => stderr);
      const base = `http://127.0.0.1:${port}`;
      const sameOriginHeaders = {
        'Content-Type': 'application/json',
        Origin: base,
        Referer: `${base}/`,
        'Sec-Fetch-Site': 'same-origin',
        'X-FoxSwarm-CSRF': '1',
      };

      // 1. Snapshot exposes video final_render & open jury_chat_open
      const snap0Res = await fetch(`${base}/api/run?runId=${encodeURIComponent(runId)}`);
      eq(snap0Res.status, 200);
      const snap0 = await snap0Res.json();
      eq(snap0.final_render?.ready, true);
      eq(snap0.final_render?.kind, 'video');
      eq(snap0.jury_chat_open, true);
      const mp4Id = snap0.final_render.primary.id;
      ok(typeof mp4Id === 'string' && mp4Id.length > 0);
      const artUrl = `${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent(mp4Id)}`;

      // 2. Full GET + HTTP 206 Partial Content Range streaming (start, middle, open-ended tail, 416 out-of-range)
      const fullRes = await fetch(artUrl);
      eq(fullRes.status, 200);
      ok((fullRes.headers.get('content-type') || '').toLowerCase().includes('video/mp4'));
      eq((fullRes.headers.get('accept-ranges') || '').toLowerCase(), 'bytes');
      eq(fullRes.headers.get('content-length'), String(mp4Buf.length));
      ok(Buffer.from(await fullRes.arrayBuffer()).equals(mp4Buf), 'full mp4 GET must match file bytes');

      const r1 = await fetch(artUrl, { headers: { Range: 'bytes=0-511' } });
      eq(r1.status, 206, 'Range bytes=0-511 must return HTTP 206 Partial Content');
      eq((r1.headers.get('accept-ranges') || '').toLowerCase(), 'bytes');
      ok((r1.headers.get('content-type') || '').toLowerCase().includes('video/mp4'));
      eq(r1.headers.get('content-range'), 'bytes 0-511/4096');
      eq(r1.headers.get('content-length'), '512');
      ok(Buffer.from(await r1.arrayBuffer()).equals(mp4Buf.subarray(0, 512)));

      const r2 = await fetch(artUrl, { headers: { Range: 'bytes=1024-2047' } });
      eq(r2.status, 206, 'Mid-file Range must return HTTP 206');
      eq(r2.headers.get('content-range'), 'bytes 1024-2047/4096');
      eq(r2.headers.get('content-length'), '1024');
      ok(Buffer.from(await r2.arrayBuffer()).equals(mp4Buf.subarray(1024, 2048)));

      const r3 = await fetch(artUrl, { headers: { Range: 'bytes=3584-' } });
      eq(r3.status, 206, 'Open-ended Range must return HTTP 206');
      eq(r3.headers.get('content-range'), 'bytes 3584-4095/4096');
      eq(r3.headers.get('content-length'), '512');
      ok(Buffer.from(await r3.arrayBuffer()).equals(mp4Buf.subarray(3584, 4096)));

      const r416 = await fetch(artUrl, { headers: { Range: 'bytes=99999-100500' } });
      eq(r416.status, 416, 'Out-of-bounds Range must return HTTP 416');

      // 3. Path traversal, NTFS ADS & SVG protections on /api/artifact
      for (const badId of ['../../package.json', '..\\..\\package.json', 'final_promo.mp4:Zone.Identifier']) {
        const badRes = await fetch(`${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent(badId)}`);
        ok(badRes.status >= 400 && badRes.status < 500, `artifactId "${badId}" must fail with 4xx, got ${badRes.status}`);
      }
      const svgArt = (snap0.artifacts || []).find((a) => String(a.label || a.path || a.id || '').includes('evil_xss.svg'));
      const svgRes = await fetch(`${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent(svgArt ? svgArt.id : 'evil_xss.svg')}`);
      if (svgRes.status === 200) {
        ok((svgRes.headers.get('content-security-policy') || '').toLowerCase().includes('sandbox'));
        eq((svgRes.headers.get('x-content-type-options') || '').toLowerCase(), 'nosniff');
        ok((svgRes.headers.get('content-disposition') || '').toLowerCase().includes('attachment'));
      } else {
        ok(svgRes.status >= 400 && svgRes.status < 500, `active SVG must be blocked with 4xx, got ${svgRes.status}`);
      }

      // 4. CSRF/Origin & traversal/extension security checks on POST /api/jury-note
      const notesFile = join(runDir, 'jury_notes.jsonl');
      const attDir = join(runDir, 'jury_attachments');

      const csrfPost = await fetch(`${base}/api/jury-note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ runId, text: 'Cross-origin forged note' }),
      });
      eq(csrfPost.status, 403, 'cross-origin POST /api/jury-note must be rejected with 403');
      eq(existsSync(notesFile), false, 'blocked CSRF POST must not create jury_notes.jsonl');

      const crossSitePost = await fetch(`${base}/api/jury-note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.invalid', 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify({ runId, text: 'Cross-site forged note' }),
      });
      eq(crossSitePost.status, 403, 'Sec-Fetch-Site: cross-site POST must be rejected with 403');

      for (const badRunId of ['../../etc', '..\\..\\Windows', 'nonexistent_v37_run']) {
        const badRunRes = await fetch(`${base}/api/jury-note`, {
          method: 'POST',
          headers: sameOriginHeaders,
          body: JSON.stringify({ runId: badRunId, text: 'Invalid run target' }),
        });
        ok(badRunRes.status >= 400 && badRunRes.status < 500, `POST with runId "${badRunId}" must return 4xx, got ${badRunRes.status}`);
      }

      const badExtRes = await fetch(`${base}/api/jury-note`, {
        method: 'POST',
        headers: sameOriginHeaders,
        body: JSON.stringify({
          runId,
          text: '',
          attachments: [{ name: '../../payload.exe', mime: 'application/x-msdownload', dataBase64: Buffer.from('MZ90').toString('base64') }],
        }),
      });
      ok(badExtRes.status >= 400 && badExtRes.status < 500, `disallowed .exe attachment must return 4xx, got ${badExtRes.status}`);
      const leakedExe = existsSync(attDir) ? readdirSync(attDir).filter((f) => /\.exe$/i.test(f)) : [];
      eq(leakedExe.length, 0, 'disallowed .exe attachment must never be written to disk');

      // 5. Valid POST /api/jury-note persists JSONL + sanitized base64 PNG attachment + invalidates ETag
      const post1Res = await fetch(`${base}/api/jury-note`, {
        method: 'POST',
        headers: sameOriginHeaders,
        body: JSON.stringify({
          runId,
          text: 'Tighten intro easing at 00:14',
          timecode: '00:14',
          attachments: [{ name: '../frame 00_14.png', mime: 'image/png', dataBase64: MINI_PNG.toString('base64') }],
        }),
      });
      ok(post1Res.status === 200 || post1Res.status === 201, `valid POST /api/jury-note failed: ${post1Res.status}`);
      const post1Body = await post1Res.json();
      const note1 = post1Body.note || post1Body;
      ok(typeof note1.id === 'string' && note1.id.length > 0, 'created note must have id');
      eq(note1.status, 'queued');
      eq(note1.text, 'Tighten intro easing at 00:14');
      eq(note1.timecode, '00:14');
      ok(Array.isArray(note1.attachments) && note1.attachments.length === 1);

      ok(existsSync(notesFile), 'jury_notes.jsonl must be persisted on disk');
      ok(existsSync(attDir), 'jury_attachments/ directory must be created');
      const attFiles = readdirSync(attDir);
      eq(attFiles.length, 1, 'exactly 1 sanitized attachment file must exist');
      ok(attFiles[0].endsWith('.png') && !attFiles[0].includes('..'), `attachment filename must be sanitized: ${attFiles[0]}`);
      ok(readFileSync(join(attDir, attFiles[0])).equals(MINI_PNG), 'saved attachment bytes must match decoded base64 PNG');
      eq(existsSync(join(runDir, 'frame 00_14.png')), false, 'attachment traversal must never escape jury_attachments/');
      eq(existsSync(join(fakeRunsDir, 'frame 00_14.png')), false, 'attachment traversal must never escape run_dir');

      const snap1 = await (await fetch(`${base}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      neq(snap1.etag, snap0.etag, 'adding a Jury note must invalidate snapshot ETag');
      const snapNote1 = (snap1.jury_notes || []).find((n) => n.id === note1.id);
      ok(snapNote1 && snapNote1.status === 'queued' && snapNote1.attachments?.length === 1);
      const attArtId = snapNote1.attachments[0].artifact_id;
      ok(typeof attArtId === 'string' && attArtId.length > 0, 'attachment must expose artifact_id');
      const attFetch = await fetch(`${base}/api/artifact?runId=${encodeURIComponent(runId)}&artifactId=${encodeURIComponent(attArtId)}`);
      eq(attFetch.status, 200, 'persisted Jury attachment must be readable via /api/artifact');
      ok((attFetch.headers.get('content-type') || '').toLowerCase().includes('image/png'));
      ok(Buffer.from(await attFetch.arrayBuffer()).equals(MINI_PNG));

      // 6. CSRF-protected DELETE /api/jury-note (or POST /api/jury-note/delete): queued succeeds, non-queued rejected
      let usePostDelete = false;
      const sendDelete = async (rid, nid, headers) => {
        if (!usePostDelete) {
          const r = await fetch(`${base}/api/jury-note?runId=${encodeURIComponent(rid)}&noteId=${encodeURIComponent(nid)}`, {
            method: 'DELETE',
            headers,
            body: JSON.stringify({ runId: rid, noteId: nid }),
          });
          if (r.status !== 404 && r.status !== 405) return r;
          usePostDelete = true;
        }
        return fetch(`${base}/api/jury-note/delete`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ runId: rid, noteId: nid }),
        });
      };

      const csrfDel = await sendDelete(runId, note1.id, { 'Content-Type': 'application/json', Origin: 'https://evil.example' });
      eq(csrfDel.status, 403, 'cross-origin DELETE /api/jury-note must be rejected with 403');

      const post2Res = await fetch(`${base}/api/jury-note`, {
        method: 'POST',
        headers: sameOriginHeaders,
        body: JSON.stringify({ runId, text: 'Temporary queued note to delete' }),
      });
      ok(post2Res.status === 200 || post2Res.status === 201);
      const note2Body = await post2Res.json();
      const note2 = note2Body.note || note2Body;
      const snap2 = await (await fetch(`${base}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      eq(snap2.jury_notes.length, 2);

      const delQueuedRes = await sendDelete(runId, note2.id, sameOriginHeaders);
      ok(delQueuedRes.status === 200 || delQueuedRes.status === 204, `deleting queued note must succeed, got ${delQueuedRes.status}`);
      const snapAfterDel = await (await fetch(`${base}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      neq(snapAfterDel.etag, snap2.etag, 'deleting a queued note must invalidate ETag');
      eq(snapAfterDel.jury_notes.some((n) => n.id === note2.id), false, 'deleted queued note must disappear');
      eq(snapAfterDel.jury_notes.some((n) => n.id === note1.id), true, 'remaining note must stay intact');

      // Mark note1 as seen_by_jury on disk (simulating Python orchestrator pickup) -> DELETE MUST be rejected!
      const updatedLines = readFileSync(notesFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((ln) => {
          const obj = JSON.parse(ln);
          if (obj.id === note1.id) obj.status = 'seen_by_jury';
          return JSON.stringify(obj);
        });
      writeFileSync(notesFile, `${updatedLines.join('\n')}\n`, 'utf8');
      const bump = new Date(Date.now() + 1500);
      utimesSync(notesFile, bump, bump);

      const snapSeen = await (await fetch(`${base}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      eq(snapSeen.jury_notes.find((n) => n.id === note1.id)?.status, 'seen_by_jury');
      neq(snapSeen.etag, snapAfterDel.etag, 'status change to seen_by_jury must invalidate ETag');

      const delNonQueued = await sendDelete(runId, note1.id, sameOriginHeaders);
      ok(delNonQueued.status >= 400 && delNonQueued.status < 500, `deleting non-queued note must fail with 4xx, got ${delNonQueued.status}`);
      const snapAfterReject = await (await fetch(`${base}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      eq(snapAfterReject.jury_notes.some((n) => n.id === note1.id), true, 'non-queued note must remain intact after rejected delete');
    } finally {
      await stopChild(child);
    }
    ok(child.exitCode !== null || child.killed, 'Sidecar exited cleanly');
  });

  it('(d) prioritizes Needs-you > Final render ready > normal running in buildFocusIslandPayload with revision acknowledgment and enforces v37 static/bundle invariants', () => {
    const files = [
      ['ui', 'shell.html'],
      ['ui', 'styles.css'],
      ['ui', 'app.js'],
      ['ui', 'graph.js'],
      ['ui', 'bridge_entry.mjs'],
      ['shared', 'backend_core.mjs'],
      ['sidecars', sidecarName, 'main.mjs'],
      ['mcp', 'foxswarm_app_server.mjs'],
      ['ui', 'foxswarm.html'],
      ['skills', 'foxswarm', 'scripts', 'foxswarm_core.py'],
      ['skills', 'foxswarm', 'scripts', 'foxswarm_workflow.py'],
      ['tests', 'backend_core.test.mjs'],
    ];
    const srcs = files.map((p) => readFileSync(join(pluginRoot, ...p), 'utf8'));
    const [sh, css, appJs, , bridgeMjs, backendMjs, sidecarSrc, mcpSrc, bun, pyCore, pyWf] = srcs;

    // 1. VM behavioral test: buildFocusIslandPayload priority (Needs-you > Final render ready > normal running) & revision acknowledgment
    const buildFn = extractAppFunction(appJs, 'buildFocusIslandPayload');
    ok(buildFn, 'ui/app.js must define function buildFocusIslandPayload(...)');
    const vmCode = `${collectTransitiveAppFns(appJs, ['buildFocusIslandPayload', 'resolveFocusTitleText'])}\nthis.buildFocusIslandPayload = buildFocusIslandPayload;`;
    const islandSb = {
      state: { seenFinalRenderRev: '', tab: 'overview', activeTab: 'overview' },
      VALID_MASCOT_KEYS: new Set([
        'directeur', 'studios', 'ancrage', 'codeur', 'designer', 'visuel_ab',
        'fusionneur', 'juge_tech', 'juge_mondial', 'juge_design', 'avocat_diable', 'repos',
      ]),
      window: {},
      document: {},
      console,
    };
    runInNewContext(vmCode, islandSb, { filename: 'ui/app.js#v37-focus-island' });

    const paramStr = (buildFn.match(/function\s+buildFocusIslandPayload\s*\(([^)]*)\)/)?.[1] || '').trim();
    const params = paramStr ? paramStr.split(',').map((s) => s.trim().replace(/=.*$/, '').trim()) : [];
    const usesRunKey = /seenFinalRenderRev[\s\S]{0,160}run_id|run_id[\s\S]{0,160}seenFinalRenderRev/.test(vmCode);
    const ackKeyFor = (rid, rev, payload) => {
      const explicit = payload && (payload.renderRevision || payload.finalRenderRev || payload.render_revision || payload.revision);
      if (typeof explicit === 'string' && explicit.length > 0 && explicit.includes(rev)) return explicit;
      return usesRunKey ? `${rid}:${rev}` : rev;
    };
    const callIsland = (snap, seenKey = '') => {
      islandSb.state.seenFinalRenderRev = seenKey;
      if (params.length >= 2) {
        const p2 = params[1];
        if (/^(?:opt|cfg|ctx|st|state)/i.test(p2) || p2.startsWith('{')) {
          return islandSb.buildFocusIslandPayload(snap, {
            seenFinalRenderRev: seenKey,
            seenRev: seenKey,
            activeTab: 'overview',
            tab: 'overview',
          });
        }
        return islandSb.buildFocusIslandPayload(snap, seenKey);
      }
      return islandSb.buildFocusIslandPayload(snap);
    };
    const isRenderReady = (p) =>
      Boolean(
        p &&
          (p.isRenderReady ||
            p.renderReady ||
            p.finalRenderReady ||
            p.render_ready ||
            p.mode === 'render_ready' ||
            p.kind === 'render_ready' ||
            p.targetTab === 'jury' ||
            p.jumpToJury)
      );
    const isNeedsUser = (p) =>
      Boolean(p && (p.needsUser || p.needs_user || p.isNeedsYou || p.agent?.needs_user));

    const tOld = '2026-12-18T13:10:10.000Z';
    const tNew = '2026-12-18T13:10:55.000Z';
    const makeFinalRender = (rev) => ({
      ready: true,
      kind: 'video',
      revision: rev,
      primary: { id: `vid_${rev}`, name: 'final_promo.mp4', kind: 'video', ext: '.mp4', url_hint: `/api/artifact?runId=r_v37&artifactId=vid_${rev}`, mime: 'video/mp4' },
      items: [{ id: `vid_${rev}`, name: 'final_promo.mp4', kind: 'video', ext: '.mp4', url_hint: `/api/artifact?runId=r_v37&artifactId=vid_${rev}`, mime: 'video/mp4' }],
    });

    // Priority #1: Needs-you MUST beat unacknowledged Final render ready
    const pNeeds = callIsland({
      run_id: 'r_v37',
      status: 'running',
      needs_user_count: 1,
      final_render: makeFinalRender('rev-1'),
      agents: [
        { id: 'w2_fast', raw_stage: 'stage_2_compete_2', role: 'W2 · Fast', status: 'running', updated_at: tNew, needs_user: false, needs_user_reason: '' },
        { id: 'w1_blocked', raw_stage: 'stage_2_compete_1', role: 'W1 · Blocked', conversation_id: 'conv-blk', status: 'running', updated_at: tOld, needs_user: true, needs_user_reason: 'Awaiting command approval' },
      ],
    }, '');
    eq(pNeeds.isLive, true);
    eq(isNeedsUser(pNeeds), true, 'Needs-you must win Priority #1 over Final render ready');
    eq(pNeeds.agentId, 'w1_blocked');
    eq(isRenderReady(pNeeds), false, 'Needs-you must suppress Final render ready flag');

    // Priority #2: Unacknowledged Final render ready MUST beat normal running agent
    const runningWithRender = {
      run_id: 'r_v37',
      status: 'running',
      needs_user_count: 0,
      final_render: makeFinalRender('rev-1'),
      agents: [
        { id: 'w1_early', raw_stage: 'stage_2_compete_1', role: 'W1 · Early', status: 'running', updated_at: tOld, needs_user: false, needs_user_reason: '' },
        { id: 'w2_latest', raw_stage: 'stage_2_compete_2', role: 'W2 · Latest', status: 'running', updated_at: tNew, needs_user: false, needs_user_reason: '', live_action_fr: 'Polishing Jury pass' },
      ],
    };
    const pRender = callIsland(runningWithRender, '');
    eq(pRender.isLive, true);
    eq(isRenderReady(pRender), true, 'unacknowledged Final render ready must win Priority #2 over normal running');
    eq(isNeedsUser(pRender), false);
    const renderCopy = [pRender.title, pRender.actionTitle, pRender.compactLabel, pRender.detail, pRender.meta, pRender.clock].filter(Boolean).join(' ');
    ok(/final render ready|render ready/i.test(renderCopy), `Final render ready payload copy missing expected cue, got "${renderCopy}"`);
    eq(pRender.compactLabel, 'Render ready', 'Option C compact label must be crisp "Render ready"');
    eq(pRender.compactCountText, '', 'Option C render-ready mode must never show a nested badge pill');
    eq(pRender.actionTitle, 'Final render ready', 'Option C expanded title must be "Final render ready"');
    ok(/Jury stage/.test(pRender.clock || ''), `Option C expanded clock footer must include Jury stage, got "${pRender.clock}"`);
    eq(/[\u2013\u2014]/.test(renderCopy), false, 'Final render ready payload copy must contain 0 long dashes');

    // Priority #3: Once rev-1 is acknowledged, Dynamic Island falls back cleanly to normal running agent
    const ackRev1 = ackKeyFor('r_v37', 'rev-1', pRender);
    const pAcked = callIsland(runningWithRender, ackRev1);
    eq(pAcked.isLive, true);
    eq(isRenderReady(pAcked), false, 'acknowledged revision rev-1 must clear Final render ready state');
    eq(pAcked.agentId, 'w2_latest', 'after acknowledging rev-1, Dynamic Island must resume normal running agent');

    // Newer unacknowledged revision rev-2 re-triggers Final render ready
    const pNewRev = callIsland({ ...runningWithRender, final_render: makeFinalRender('rev-2') }, ackRev1);
    eq(pNewRev.isLive, true);
    eq(isRenderReady(pNewRev), true, 'newer revision rev-2 must trigger Final render ready again');

    // Cancelled snapshot stays non-live
    const pCancel = callIsland({ ...runningWithRender, status: 'cancelled' }, '');
    eq(pCancel.isLive, false, 'cancelled run must keep Dynamic Island closed');

    // 2. Static UI, CSS, Backend, Sidecar, MCP, Bridge, Python & Bundle invariants
    const uiCombined = `${sh}\n${appJs}`;
    for (const tok of [
      'juryFinalRender',
      'juryFinalVideo',
      'juryFinalImg',
      'renderLightbox',
      'juryChatBox',
      'juryNotesList',
      'juryAttachBtn',
      'juryAttachInput',
      'juryPinTimeBtn',
      'juryNoteInput',
      'jurySendBtn',
      'is-render-ready',
      'seenFinalRenderRev',
      'focusActionLink',
      'focus-action-sep',
      'Render ready',
      'Final render ready',
      'Open Jury',
    ]) {
      ok(uiCombined.includes(tok) && bun.includes(tok), `UI sources & bundle must include "${tok}"`);
    }
    eq(appJs.includes('Review in Jury >') || bun.includes('Review in Jury >'), false, 'nested HTML pill text "Review in Jury >" must be removed');
    ok(css.includes('.is-render-ready') && bun.includes('.is-render-ready'), 'styles.css & bundle must define .is-render-ready');
    eq(/transition\s*:\s*all\b/i.test(css), false, 'styles.css must contain 0 transition: all');
    ok(appJs.includes('const FOCUS_HOVER_INTENT_MS = 180;'), '180ms hover-intent preserved');
    ok(/#focusIslandShell\.is-open\s*\+\s*#mainPanels\s*\{[^}]*padding-top\s*:\s*14px/s.test(css), '14px symmetry preserved');
    ok(/\.focus-island\s*\{[^}]*contain\s*:\s*layout\s+style/s.test(css), '0px CLS containment preserved');

    // Zero Copy relaunch button, zero bell/sound, zero search bar
    for (const [label, txt] of [['ui/shell.html', sh], ['ui/styles.css', css], ['ui/app.js', appJs], ['ui/foxswarm.html', bun]]) {
      eq(/copy\s+relaunch/i.test(txt), false, `${label} must contain 0 Copy relaunch button`);
      eq(/type\s*=\s*["']search["']/i.test(txt), false, `${label} must contain 0 search inputs`);
      for (const banned of ['notifyToggleBtn', 'notify-btn', 'playSoftNotificationChime', 'playGentleWebAudioChime', 'AudioContext', 'webkitAudioContext', 'createOscillator', 'notifyEnabled', 'requestPermission', 'memberSearch', 'members-search']) {
        eq(txt.includes(banned), false, `${label} must contain 0 "${banned}"`);
      }
    }
    for (const doc of [sh, bun]) {
      const m = /<div\b[^>]*class="[^"]*\b(?:hdr-right|header-right)\b[^"]*"[^>]*>/i.exec(doc);
      ok(m, 'header right container must exist');
      let d = 1, end = -1;
      const re = /<\/?div\b[^>]*>/gi;
      re.lastIndex = m.index + m[0].length;
      for (let tm; (tm = re.exec(doc)); ) {
        d += tm[0].startsWith('</') ? -1 : tm[0].endsWith('/>') ? 0 : 1;
        if (d === 0) { end = tm.index; break; }
      }
      const h = end > -1 ? doc.slice(m.index + m[0].length, end) : '';
      ok(end > -1 && !/<button\b/i.test(h) && !/<svg\b/i.test(h), 'header right pill must have 0 buttons & 0 bell SVGs');
    }

    // Cross-module v37 contract hooks
    for (const tok of ['final_render', 'jury_notes', 'jury_chat_open']) ok(backendMjs.includes(tok), `backend_core.mjs missing ${tok}`);
    ok(
      sidecarSrc.includes('/api/jury-note') &&
        /accept-ranges/i.test(sidecarSrc) &&
        /content-range/i.test(sidecarSrc) &&
        /\b206\b/.test(sidecarSrc),
      'sidecar main.mjs must implement /api/jury-note and HTTP 206 Range streaming'
    );
    for (const tok of ['foxswarm_send_jury_note', 'foxswarm_delete_jury_note', 'stream_only']) ok(mcpSrc.includes(tok), `mcp server missing ${tok}`);
    for (const tok of ['sendJuryNote', 'deleteJuryNote']) ok(bridgeMjs.includes(tok) && bun.includes(tok), `bridge_entry & bundle missing ${tok}`);
    for (const tok of ['def load_jury_notes(', 'def mark_jury_notes_status(', 'def format_jury_notes_block(']) ok(pyCore.includes(tok), `foxswarm_core.py missing ${tok}`);
    for (const tok of ['final_render_ready', 'jury_notes']) ok(pyWf.includes(tok), `foxswarm_workflow.py missing ${tok}`);

    // Bundle budget, 23 WebP, 0 inline webm, 0 BOM, 0 long dashes, 0 personal paths
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'compiled ui/foxswarm.html must stay < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23, 'compiled bundle must embed 23 WebP sprites');
    eq((bun.match(/data:video\/webm/g) || []).length, 0, 'compiled bundle must embed 0 inline webm');

    const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
    files.forEach((rel, i) => {
      eq(readFileSync(join(pluginRoot, ...rel)).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel.join('/')} must have 0 UTF-8 BOM`);
      eq(/[\u2013\u2014]/.test(srcs[i]), false, `${rel.join('/')} must have 0 em/en dashes`);
      if (i < files.length - 1) eq(personalPathRe.test(srcs[i]), false, `${rel.join('/')} must have 0 hardcoded personal paths`);
    });
  });
});

// FoxSwarm v38: Focused 1-Specialist + 2-Judge Jury mode & SKILL.md parity
describe('FoxSwarm v38: Focused 1-Specialist + 2-Judge Jury mode & SKILL.md parity', () => {
  const eq = assert.strictEqual, ok = assert.ok;
  const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
  const extractPyDef = (src, name) => {
    const m = new RegExp(`^def\\s+${name}\\s*\\(`, 'm').exec(src);
    if (!m) return '';
    const next = src.slice(m.index + m[0].length).search(/\n(?:def|async def|class)\s+/);
    return next === -1 ? src.slice(m.index) : src.slice(m.index, m.index + m[0].length + next);
  };
  it('(a) enforces Systematic Jury Rule, Focused 1-Specialist + 2-Judge Jury mode, and hygiene in SKILL.md', () => {
    const skillRaw = readFileSync(join(pluginRoot, 'skills', 'foxswarm', 'SKILL.md'));
    const skillMd = skillRaw.toString('utf8');
    eq(skillRaw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
    eq(/[\u2013\u2014]/.test(skillMd), false);
    eq(personalPathRe.test(skillMd), false);
    ok(skillMd.trimEnd().split(/\r?\n/).length < 95);
    const expectedUri = 'sidecar://foxswarm/foxswarm/';
    ok(skillMd.includes(`[Open FoxSwarm](${expectedUri})`));
    ok(/Systematic Jury Rule/i.test(skillMd));
    ok(/1 Specialist \+ 2 Independent Judges/i.test(skillMd));
    ok(/execution_mode\s*=\s*["']focused["']|"execution_mode"\s*:\s*"focused"/i.test(skillMd));
    ok(/execution_mode.*auto/i.test(skillMd) && /never force ["']?compete["']?/i.test(skillMd));
    ok(/2 to 50\+/i.test(skillMd));
    ok(/pure verbal Q&A/i.test(skillMd) && /Git\/PR/i.test(skillMd));
    ok(/Focused Fast-Start/i.test(skillMd));
    ok(skillMd.includes('tracks/track_1.md') && skillMd.includes('champion_r1.md') && skillMd.includes('tracks/track_X.md'));
  });
  it('(b) verifies foxswarm_core.py and foxswarm_workflow.py focused-mode contracts and focused run snapshot support', () => {
    const coreRaw = readFileSync(join(pluginRoot, 'skills', 'foxswarm', 'scripts', 'foxswarm_core.py'));
    const wfRaw = readFileSync(join(pluginRoot, 'skills', 'foxswarm', 'scripts', 'foxswarm_workflow.py'));
    const coreSrc = coreRaw.toString('utf8'), wfSrc = wfRaw.toString('utf8');
    for (const [raw, txt] of [[coreRaw, coreSrc], [wfRaw, wfSrc]]) {
      eq(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
      eq(/[\u2013\u2014]/.test(txt), false);
      eq(personalPathRe.test(txt), false);
    }
    const resolveDef = extractPyDef(coreSrc, 'resolve_execution_mode');
    ok(resolveDef.length > 0 && /['"]focused['"]/.test(resolveDef));
    const sharpenDef = extractPyDef(coreSrc, 'is_request_already_sharpened') || extractPyDef(coreSrc, 'is_brief_already_sharpened');
    ok(sharpenDef.length > 0 && /focused|==\s*1|>=\s*1|<\s*1/.test(sharpenDef));
    ok(/(?:^def\s+is_brief_already_sharpened\s*\(|^is_brief_already_sharpened\s*=\s*is_request_already_sharpened\b)/m.test(coreSrc));
    ok(/resolve_execution_mode\s*\(/.test(wfSrc) && /['"]focused['"]/.test(wfSrc));
    ok(/fast_start_enabled/.test(wfSrc) && /write_champion_deliverable_file|champion_r1\.md/.test(wfSrc) && /final_render_ready/.test(wfSrc));
    const runId = '20261218_141000_v38_focused_mode_run', runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const baseMs = Date.now() - 45000, iso = (s) => new Date(baseMs + s * 1000).toISOString();
    const events = [
      { ts: iso(0), type: 'run_started', data: { raw_task: 'Focused single-component CSS polish', execution_mode: 'focused', active_studios: ['apps_web_ui'], target_score: 93 } },
      { ts: iso(2), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'Focused Specialist · UI Polish' } },
      { ts: iso(12), type: 'agent_finished', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'Focused Specialist · UI Polish', ok: true, duration_s: 10 } },
      { ts: iso(14), type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' } },
      { ts: iso(14), type: 'agent_started', data: { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge' } },
      { ts: iso(22), type: 'agent_finished', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge', ok: true, duration_s: 8 } },
      { ts: iso(23), type: 'agent_finished', data: { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge', ok: true, duration_s: 9 } },
      { ts: iso(24), type: 'round_judged', data: { round: 1, min_score: 95, avg_score: 96, verdicts: [{ judge: 'R1 · Technical & Proof Judge', score: 95, score_engineering: 96, score_design: 95, score_polish: 95, blocking_issues: [] }, { judge: 'R1 · World Benchmark Judge', score: 97, score_engineering: 97, score_design: 96, score_polish: 97, blocking_issues: [] }] } },
      { ts: iso(25), type: 'run_finished', data: { best_min_score: 95 } },
    ];
    writeFileSync(join(runDir, 'live_events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    const snap = core.getRunSnapshot(runId);
    ok(snap); eq(snap.status, 'done'); eq(snap.best_min_score, 95);
    ok(snap.agents.some((a) => a.id === 's2_c1'));
    ok(snap.agents.filter((a) => String(a.raw_stage || '').includes('judge')).length >= 2);
    eq(snap.agents.some((a) => a.raw_stage === 'stage_2_synth'), false);
    if (sidecarName === 'foxswarm') {
      for (const rel of [['README.md'], ['CHANGELOG.md'], ['docs', 'ARCHITECTURE.md']]) {
        const raw = readFileSync(join(pluginRoot, ...rel)), txt = raw.toString('utf8');
        eq(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
        eq(/[\u2013\u2014]/.test(txt), false); eq(personalPathRe.test(txt), false);
        ok(/focused/i.test(txt) && /final render/i.test(txt) && /jury/i.test(txt));
      }
    }
  });
});

// FoxSwarm v39: Focused Mode visual/UI compat, cancel->relaunch reset, light/dark token parity & dead-code hygiene
describe('FoxSwarm v39: Focused Mode visual/UI compat, cancel->relaunch reset, light/dark token parity & dead-code hygiene', () => {
  const eq = assert.strictEqual, neq = assert.notStrictEqual, deq = assert.deepStrictEqual, ok = assert.ok;
  const baseMs = Date.now() - 150000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const ev = (s, type, data) => ({ ts: iso(s), type, data });
  const MINI_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
  const writeRun = (id, evs) => {
    const dir = join(fakeRunsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return dir;
  };
  const scanBalanced = (src, openIdx, openCh = '{', closeCh = '}') => {
    let depth = 0, i = openIdx, quote = null, lineC = false, blockC = false, inRe = false, inCls = false, prev = '';
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1];
      if (lineC) { if (ch === '\n') lineC = false; i++; continue; }
      if (blockC) { if (ch === '*' && nx === '/') { blockC = false; i += 2; continue; } i++; continue; }
      if (inRe) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inCls = true; else if (ch === ']') inCls = false; else if (ch === '/' && !inCls) { inRe = false; prev = '/'; }
        i++; continue;
      }
      if (quote) { if (ch === '\\') { i += 2; continue; } if (ch === quote) { quote = null; prev = ch; } i++; continue; }
      if (ch === '/' && nx === '/') { lineC = true; i += 2; continue; }
      if (ch === '/' && nx === '*') { blockC = true; i += 2; continue; }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prev)) { inRe = true; inCls = false; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
      if (ch === openCh) depth++; else if (ch === closeCh) { depth--; if (depth === 0) return i + 1; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    return -1;
  };
  const loadIslandFn = (appJs) => {
    const pickFn = (name) => {
      const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(appJs);
      if (!m) return null;
      const pEnd = scanBalanced(appJs, m.index + m[0].length - 1, '(', ')');
      if (pEnd === -1) return null;
      const ob = appJs.indexOf('{', pEnd);
      if (ob === -1) return null;
      const end = scanBalanced(appJs, ob, '{', '}');
      return end > ob ? appJs.slice(m.index, end) : null;
    };
    const seen = new Map(), q = ['buildFocusIslandPayload', 'resolveFocusTitleText'];
    while (q.length) {
      const n = q.shift();
      if (seen.has(n)) continue;
      const code = pickFn(n);
      if (!code) continue;
      seen.set(n, code);
      for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
        const c = m[1];
        if (!seen.has(c) && c !== n && !/^(?:render|mount|bind|init|poll|fetch|open|setTab|schedule|apply|sync)/i.test(c)) q.push(c);
      }
    }
    const sb = {
      state: { seenFinalRenderRev: '', tab: 'overview', activeTab: 'overview' },
      VALID_MASCOT_KEYS: new Set(['directeur', 'studios', 'ancrage', 'codeur', 'designer', 'visuel_ab', 'fusionneur', 'juge_tech', 'juge_mondial', 'juge_design', 'avocat_diable', 'repos']),
      window: {}, document: {}, console,
    };
    runInNewContext(`${[...seen.values()].join('\n')}\nthis.buildFocusIslandPayload = buildFocusIslandPayload;`, sb, { filename: 'ui/app.js#v39-island' });
    return (snap, seenRev = '') => { sb.state.seenFinalRenderRev = seenRev; return sb.buildFocusIslandPayload(snap); };
  };
  const extractCssRuleBodies = (css, selectorRe) => {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = [];
    for (let m; (m = selectorRe.exec(clean)); ) {
      const ob = m.index + m[0].length - 1;
      let d = 1, i = ob + 1;
      while (i < clean.length && d > 0) { if (clean[i] === '{') d++; else if (clean[i] === '}') d--; i++; }
      out.push(clean.slice(ob + 1, i - 1));
    }
    return out.join('\n');
  };

  it('(a) supports Focused Mode visual runs (0 stage_2_synth) across snapshot, phase_timings, Dynamic Island & Graph VM', () => {
    const focConv = 'f3900001-1111-4222-8333-444455550001';
    const focRunId = '20261218_144500_v39_focused_visual_run';
    const focDir = join(fakeRunsDir, focRunId);
    mkdirSync(focDir, { recursive: true });
    const img1 = join(focDir, 'focused_hero_1440.png'), img2 = join(focDir, 'focused_hero_390.png');
    writeFileSync(img1, MINI_PNG); writeFileSync(img2, MINI_PNG);
    const liveEvs = [
      ev(0, 'run_started', { parent_conversation_id: focConv, raw_task: 'Focused modal visual polish', goal_title: 'Focused Modal Visual Polish', goal_subtitle: 'Tighten modal contrast and states', execution_mode: 'focused', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'Focused Specialist · Modal Polish' }),
      ev(16, 'agent_finished', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'Focused Specialist · Modal Polish', ok: true, duration_s: 14 }),
      ev(17, 'final_render_ready', { round: 1, stage_id: 'stage_3_r1_judge', rendered_artifacts: [img1, img2], artifacts: [img1, img2], files: [img1, img2], primary: img1 }),
      ev(18, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' }),
      ev(18, 'agent_started', { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge' }),
    ];
    writeRun(focRunId, liveEvs);
    const runSnap = core.getRunSnapshot(focRunId), chatSnap = core.getRunSnapshot(`chat_${focConv}`);
    for (const s of [runSnap, chatSnap]) {
      eq(s.status, 'running');
      eq(s.agents.some((a) => a.raw_stage === 'stage_2_synth'), false);
      eq(s.agents.some((a) => String(a.raw_stage || '').startsWith('stage_2_semi')), false);
      eq(s.agents.filter((a) => String(a.raw_stage || '').includes('judge')).length, 2);
      eq(s.final_render?.ready, true); eq(s.final_render?.kind, 'image'); eq(s.jury_chat_open, true);
    }
    const callIsland = loadIslandFn(readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8'));
    const pRender = callIsland(runSnap, '');
    eq(pRender.isLive, true); eq(Boolean(pRender.renderReady), true); eq(pRender.compactLabel, 'Render ready');
    const pAck = callIsland(runSnap, pRender.renderRevision || `${runSnap.run_id}:${runSnap.final_render.revision}`);
    eq(pAck.isLive, true); eq(Boolean(pAck.renderReady), false);
    ok(pAck.agentId === 's3_j1' || pAck.agentId === 's3_j2');

    const no = () => {}, one = () => 1, hit = (n, s) => (s[0] === '[' ? n._a.has(s.slice(1, -1)) : n.classList.contains(s.slice(1)));
    const mkEl = (id = '') => {
      const cs = new Set(), _a = new Map(), _e = new Map();
      return {
        id, dataset: {}, _a, _e, children: [], innerHTML: '', disabled: false, style: { setProperty: no }, getBoundingClientRect: () => ({}), focus: no, remove: no,
        classList: { add: (...x) => x.forEach((c) => cs.add(c)), remove: (...x) => x.forEach((c) => cs.delete(c)), contains: (c) => cs.has(c), toggle: (c, f = !cs.has(c)) => (f ? cs.add(c) : cs.delete(c), !!f) },
        setAttribute(k, v) { _a.set(k, `${v}`); if (k === 'data-graph-scope') this.dataset.graphScope = `${v}`; if (/^(src|value|max)$/.test(k)) this[k] = `${v}`; },
        getAttribute(k) { return (k === 'src' && this.src) || _a.get(k) || null; },
        appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
        querySelectorAll(s) { return this.children.filter((c) => hit(c, s)); }, querySelector(s) { return this.children.find((c) => hit(c, s)) || null; },
        addEventListener(t, f) { (_e.get(t) || _e.set(t, []).get(t)).push(f); },
        click() { for (let c = this; c; c = c.parentElement) (c._e.get('click') || []).forEach((f) => f({ type: 'click', target: this, preventDefault: no, stopPropagation: no })); },
        closest(s) { for (let c = this; c; c = c.parentElement) if (hit(c, s)) return c; return null; },
      };
    };
    const els = {}, E = (id) => (els[id] ||= mkEl(id));
    [['panel-graph', 'panel', 'is-active'], ['gScopeControl', 'seg-control', 'graph-scope-seg', 'hidden'], ['graphEmptyNote', 'hidden'], ['graphMessageCard', 'hidden']].forEach(([k, ...c]) => E(k).classList.add(...c));
    E('graphStage').appendChild(E('arenaGraphSvg'));
    [['gScopeCurrent', 'current', 'true'], ['gScopeHistory', 'history', 'false']].forEach(([k, v, p]) => { const b = E(k); b.setAttribute('data-graph-scope', v); b.setAttribute('aria-pressed', p); E('gScopeControl').appendChild(b); });
    const gWin = { ARENA_MASCOTS: { repos: 'r', directeur_sleep: 'ds' }, matchMedia: () => ({ matches: false }) };
    runInNewContext(readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8'), {
      window: gWin, globalThis: gWin, console, getComputedStyle: () => ({ paddingLeft: 8, paddingRight: 8 }),
      document: { activeElement: null, getElementById: E, createElement: mkEl },
      requestAnimationFrame: one, setTimeout: one, cancelAnimationFrame: no, clearTimeout: no, setInterval: one, clearInterval: no,
    }, { filename: 'ui/graph.js#v39-focused' });
    const gCtrl = gWin.ArenaGraph.create({ getMascot: (a, slp) => ({ key: `${a?.id || 'm'}${slp ? '_s' : ''}`, src: slp ? 's.webp' : 'a.webp', tile: '#111', shortRole: 'A' }), shortName: (s) => String(s || 'A'), isSleeping: (a, s) => s?.status === 'cancelled' || a?.status !== 'running', explainMessage: (a) => a?.detail_fr || 'Work' });
    for (const sw of [270, 390, 1380]) {
      E('graphStage').clientWidth = sw;
      for (const viewBtn of ['gViewSteps', 'gViewNetwork']) {
        E(viewBtn).click();
        gCtrl.update({ ...runSnap, etag: `v39_${viewBtn}_${sw}` });
        const html = E('arenaGraphSvg').innerHTML, w = +E('arenaGraphSvg').getAttribute('width');
        ok(w > 0 && !/\bNaN\b|Infinity/.test(html), `Focused ${viewBtn} ${sw}px invalid SVG`);
        const boxes = [...html.matchAll(/\bg-node-box\b[^"]*"[^>]*\bx="([-\d.]+)"[^>]*\by="([-\d.]+)"[^>]*\bwidth="([-\d.]+)"[^>]*\bheight="([-\d.]+)"/g)];
        ok(boxes.length >= 3);
        if (viewBtn === 'gViewSteps') {
          eq(html.includes('data-g-col-title="champion"'), false, 'Focused Mode Steps must not render ghost Champion lane');
        }
        for (const b of boxes) { const x = +b[1], bw = +b[3]; ok(x >= -0.5 && x + bw <= w + 0.5); }
      }
    }
    gCtrl.destroy();

    writeRun(focRunId, [
      ...liveEvs,
      ev(27, 'agent_finished', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge', ok: true, duration_s: 9 }),
      ev(29, 'agent_finished', { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge', ok: true, duration_s: 11 }),
      ev(30, 'round_judged', { round: 1, min_score: 96, avg_score: 97, rendered_artifacts: [img1, img2], verdicts: [{ judge: 'R1 · Technical & Proof Judge', score: 96, score_engineering: 97, score_design: 95, score_polish: 96, blocking_issues: [] }, { judge: 'R1 · World Benchmark Judge', score: 98, score_engineering: 98, score_design: 98, score_polish: 97, blocking_issues: [] }] }),
      ev(31, 'run_finished', { best_min_score: 96 }),
    ]);
    const doneSnap = core.getRunSnapshot(`chat_${focConv}`);
    deq([doneSnap.status, doneSnap.best_min_score, doneSnap.current_run_jury_done, doneSnap.hide_overview_score, doneSnap.final_render?.ready, doneSnap.jury_chat_open], ['done', 96, true, false, true, false]);
    const phaseIds = (doneSnap.phase_timings || []).map((p) => p.id);
    ok(phaseIds.includes('builders') && phaseIds.includes('jury'));
    eq(phaseIds.includes('integrator'), false); eq(phaseIds.includes('groups'), false);
    ok(doneSnap.phase_timings.every((p) => Number.isFinite(p.duration_s) && p.duration_s >= 0));
  });

  it('(b) cleanly resets final_render, jury_notes, jury_chat_open, needs_user, phase_timings & Dynamic Island on cancel -> relaunch', () => {
    const conv = 'f3900002-1111-4222-8333-444455550001', subBlocked = 'f3900002-1111-4222-8333-444455550002';
    const r1 = '20261218_144600_v39_cancel_visual_r1', r2 = '20261218_144700_v39_relaunch_clean_r2';
    const r1Dir = join(fakeRunsDir, r1); mkdirSync(r1Dir, { recursive: true });
    const r1Png = join(r1Dir, 'r1_render.png'); writeFileSync(r1Png, MINI_PNG);
    writeTranscript(subBlocked, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(10), content: 'Review render' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(12), tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Approve layout?', options: ['Yes', 'No'] }] } }] },
    ]);
    const r1Base = [
      ev(0, 'run_started', { parent_conversation_id: conv, raw_task: 'Visual sprint R1', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Visual' }),
      ev(4, 'agent_finished', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Visual', ok: true, duration_s: 2 }),
      ev(6, 'final_render_ready', { round: 1, stage_id: 'stage_3_r1_judge', rendered_artifacts: [r1Png], artifacts: [r1Png], files: [r1Png], primary: r1Png }),
      ev(8, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Judge', conversation_id: subBlocked }),
    ];
    writeRun(r1, r1Base);
    writeFileSync(join(r1Dir, 'jury_notes.jsonl'), `${JSON.stringify({ id: 'n_r1_1', ts: iso(14), text: 'Stale R1 feedback', status: 'queued', attachments: [] })}\n`, 'utf8');
    const sActive = core.getRunSnapshot(`chat_${conv}`);
    deq([sActive.status, sActive.final_render?.ready, sActive.jury_chat_open, sActive.jury_notes.length], ['running', true, true, 1]);
    ok(sActive.needs_user_count >= 1);

    writeRun(r1, [...r1Base, ev(20, 'run_finished', { status: 'cancelled' })]);
    const sCan = core.getRunSnapshot(`chat_${conv}`);
    deq([sCan.status, sCan.jury_chat_open, sCan.needs_user_count, sCan.live_bar.active_agents_count, sCan.agents.some((a) => a.status === 'running')], ['cancelled', false, 0, 0, false]);
    neq(sCan.etag, sActive.etag);

    writeRun(r2, [
      ev(35, 'run_started', { parent_conversation_id: conv, raw_task: 'Clean relaunch after cancel', goal_title: 'Clean Relaunch After Cancel', execution_mode: 'focused', active_studios: ['code_strategy'], target_score: 93 }),
      ev(37, 'agent_started', { agent_key: 's2_r2', stage_id: 'stage_2_compete_1', role: 'Focused Specialist · Clean Reset' }),
    ]);
    const sRel = core.getRunSnapshot(`chat_${conv}`);
    deq([sRel.status, sRel.latest_run_id, sRel.runs_count, sRel.final_render, sRel.jury_chat_open, (sRel.jury_notes || []).length, sRel.needs_user_count, sRel.best_min_score, sRel.current_run_jury_done], ['running', r2, 2, null, false, 0, 0, null, false]);
    deq(sRel.phase_timings, []); neq(sRel.etag, sCan.etag);
    eq(sRel.agents.find((a) => a.id === 's2_r2')?.status, 'running');
    eq(sRel.agents.find((a) => a.id === 's2_c1')?.is_historical, true);
    eq(sRel.agents.find((a) => a.id === 's3_j1')?.is_historical, true);
    const callIsland = loadIslandFn(readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8'));
    eq(callIsland(sCan).isLive, false);
    const pRel = callIsland(sRel);
    deq([pRel.isLive, Boolean(pRel.renderReady), Boolean(pRel.needsUser || pRel.isNeedsYou), pRel.agentId], [true, false, false, 's2_r2']);
  });

  it('(c) enforces dark & light CSS host token parity (--ar-bg, --ar-card, --ar-fg, --ar-muted, --ok, --warn, --bad) and motion/hover guards across styles.css & bundle', () => {
    const css = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const bunCss = (readFileSync(bundleHtmlPath, 'utf8').match(/<style>([\s\S]*?)<\/style>/i) || ['', ''])[1];
    ok(bunCss.length > 1000, 'compiled bundle must embed styles.css');
    const coreTokens = ['--ar-bg', '--ar-card', '--ar-fg', '--ar-muted', '--ok', '--warn', '--bad'];
    for (const [label, sheet] of [['ui/styles.css', css], ['ui/foxswarm.html', bunCss]]) {
      const darkRoot = extractCssRuleBodies(sheet, /(?:^|[}\s]):root(?:\s*,\s*[^{]*dark[^{]*)?\s*\{/gi);
      const lightRoot = [
        extractCssRuleBodies(sheet, /(?:^|[}\s,])(?:html|:root)?\s*\[data-theme\s*=\s*["']light["']\](?:\s*,\s*(?:html|:root)?\s*\[data-theme\s*=\s*["']light["']\])*\s*\{/gi),
        extractCssRuleBodies(sheet, /@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)\s*\{/gi),
      ].join('\n');
      ok(darkRoot.length > 0 && lightRoot.length > 0, `${label} missing dark or light token root`);
      for (const tok of coreTokens) {
        const declRe = new RegExp(`${tok}\\s*:`), lightDarkRe = new RegExp(`${tok}\\s*:[^;]*light-dark\\s*\\(`);
        ok(declRe.test(darkRoot), `${label} dark :root missing ${tok}`);
        ok(declRe.test(lightRoot) || lightDarkRe.test(darkRoot), `${label} light theme missing ${tok}`);
      }
      eq(/transition\s*:\s*all\b/i.test(sheet), false);
      ok(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i.test(sheet));
      ok(/@media\s*\(\s*hover\s*:\s*hover\s*\)/i.test(sheet));
    }
  });

  it('(d) enforces dead-code, leftover asset, manifest version parity, banned UI & public CI/docs hygiene', () => {
    const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
    const plugin = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    const skillMd = readFileSync(join(pluginRoot, 'skills', 'foxswarm', 'SKILL.md'), 'utf8');
    const skillVer = (skillMd.match(/^\s*version:\s*["']?([^"'\r\n]+)["']?/m) || [])[1] || '';
    ok(pkg.version && plugin.version && skillVer);
    eq(pkg.version, plugin.version); eq(pkg.version, skillVer);
    ok(String(pkg.scripts?.monitor || '').includes(`sidecars/${sidecarName}/main.mjs`));

    const assetsTop = readdirSync(join(pluginRoot, 'assets'));
    eq(assetsTop.filter((f) => /\.png$/i.test(f)).length, 0, 'assets/ must have 0 stray PNGs');
    ok(assetsTop.includes('logo.svg'));
    for (const dirRel of [['ui'], ['shared'], ['mcp'], ['tests'], ['skills', 'foxswarm', 'scripts'], ['sidecars', sidecarName]]) {
      const entries = readdirSync(join(pluginRoot, ...dirRel));
      eq(entries.filter((f) => /\.(?:bak|orig|tmp)$/i.test(f)).length, 0);
      if (dirRel.at(-1) === 'scripts') eq(entries.includes('arena_core.py'), false);
    }
    for (const [label, txt] of [['ui/app.js', readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8')], ['ui/foxswarm.html', readFileSync(bundleHtmlPath, 'utf8')]]) {
      eq(txt.includes('+ Follow-up:'), false, `${label} must have 0 + Follow-up:`);
      eq(/copy\s+relaunch/i.test(txt), false, `${label} must have 0 Copy relaunch`);
      eq(txt.includes('Review in Jury >'), false, `${label} must have 0 Review in Jury >`);
    }
    if (sidecarName === 'foxswarm') {
      const ciRaw = readFileSync(join(pluginRoot, '.github', 'workflows', 'ci.yml')), ciTxt = ciRaw.toString('utf8');
      eq(ciRaw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
      eq(/[\u2013\u2014]/.test(ciTxt), false); eq(personalPathRe.test(ciTxt), false);
      eq(/Stage\s+4/i.test(readFileSync(join(pluginRoot, 'docs', 'ARCHITECTURE.md'), 'utf8')), false);
      ok(readFileSync(join(pluginRoot, 'README.md'), 'utf8').includes('5-lane'));
    }
  });

  it('(e) hardens backend epochId fold safety, specialist/improver routing, data-URI charset notes & 50+ agent board cap', () => {
    // 1. Specialist & Improver mascot/stage classification
    eq(core.inferMascotKey('Surgical Improver', 'stage_3_r1_improve'), 'codeur');
    eq(core.inferMascotKey('R1 · Technical Judge', 'stage_3_r1_judge'), 'juge_tech');

    // 2. Data-URI with charset parameter in Jury attachment + ETag invalidation
    const noteRunId = '20261218_144800_v39_charset_note';
    const noteRunPath = join(fakeRunsDir, noteRunId);
    mkdirSync(noteRunPath, { recursive: true });
    const notePreviewPng = join(noteRunPath, 'layout_preview.png');
    writeFileSync(notePreviewPng, MINI_PNG);
    const noteDir = writeRun(noteRunId, [
      ev(0, 'run_started', { raw_task: 'Charset note test', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_spec', stage_id: 'stage_2_specialist', role: 'Focused Specialist · Layout' }),
      ev(4, 'agent_finished', { agent_key: 's2_spec', stage_id: 'stage_2_specialist', role: 'Focused Specialist · Layout', ok: true, duration_s: 2 }),
      ev(5, 'final_render_ready', { round: 1, stage_id: 'stage_3_r1_judge', rendered_artifacts: [notePreviewPng], artifacts: [notePreviewPng], files: [notePreviewPng], primary: notePreviewPng }),
      ev(6, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Engineering Judge' }),
    ]);
    const snapBefore = core.getRunSnapshot(noteRunId);
    const specAg = snapBefore.agents.find((a) => a.id === 's2_spec');
    eq(specAg?.stage_id, 's2_tournoi');
    ok((snapBefore.phase_timings || []).some((p) => p.id === 'builders'));
    const addRes = core.addJuryNote(noteRunId, {
      text: 'Check header padding',
      attachments: [{ name: 'notes.txt', mime: 'text/plain', dataBase64: `data:text/plain;charset=utf-8;base64,${Buffer.from('hello foxswarm').toString('base64')}` }],
    });
    eq(addRes.ok, true);
    const snapAfter = core.getRunSnapshot(noteRunId);
    neq(snapAfter.etag, snapBefore.etag);

    // 3. Large >256KB transcript returns positive monotonic epochId
    const bigConv = 'f3900003-1111-4222-8333-444455550003';
    const bigTrDir = join(fakeBrainDir, bigConv, '.system_generated', 'logs');
    mkdirSync(bigTrDir, { recursive: true });
    const bigTrPath = join(bigTrDir, 'transcript.jsonl');
    const pad = 'x'.repeat(1024);
    const lines = [];
    for (let i = 1; i <= 280; i++) {
      lines.push(JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', created_at: iso(i), content: `step ${i} ${pad}` }));
    }
    writeFileSync(bigTrPath, `${lines.join('\n')}\n`, 'utf8');
    const rInc = core.readTranscriptStepsIncremental(bigTrPath);
    eq(rInc.exists, true);
    ok(rInc.epochId > 0, 'large transcript must carry positive epochId');
  });
});

// FoxSwarm v1.2.0: Option C Needs-you, smooth Jury bars, incremental delta, SSE Watcher Hub & version parity
describe('FoxSwarm v1.2.0: Option C Needs-you, smooth Jury bars, incremental delta, SSE Watcher Hub & version parity', () => {
  const eq = assert.strictEqual, neq = assert.notStrictEqual, deq = assert.deepStrictEqual, ok = assert.ok;
  const baseMs = Date.now() - 120000, iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const ev = (s, type, data) => ({ ts: iso(s), type, data });
  const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
  const writeRun = (id, evs) => {
    const dir = join(fakeRunsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return dir;
  };
  const scanEnd = (src, openIdx, o = '{', c = '}') => {
    let d = 0, i = openIdx, q = null, lc = false, bc = false, re = false, cls = false, prev = '';
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1];
      if (lc) { if (ch === '\n') lc = false; i++; continue; }
      if (bc) { if (ch === '*' && nx === '/') { bc = false; i += 2; continue; } i++; continue; }
      if (re) { if (ch === '\\') { i += 2; continue; } if (ch === '[') cls = true; else if (ch === ']') cls = false; else if (ch === '/' && !cls) { re = false; prev = '/'; } i++; continue; }
      if (q) { if (ch === '\\') { i += 2; continue; } if (ch === q) { q = null; prev = ch; } i++; continue; }
      if (ch === '/' && nx === '/') { lc = true; i += 2; continue; }
      if (ch === '/' && nx === '*') { bc = true; i += 2; continue; }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prev)) { re = true; cls = false; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; i++; continue; }
      if (ch === o) d++; else if (ch === c) { d--; if (d === 0) return i + 1; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    return -1;
  };
  const extractAppBundle = (appJs, roots) => {
    const pick = (name) => {
      const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(appJs);
      if (!m) return null;
      const pEnd = scanEnd(appJs, m.index + m[0].length - 1, '(', ')');
      const ob = pEnd > -1 ? appJs.indexOf('{', pEnd) : -1;
      const end = ob > -1 ? scanEnd(appJs, ob, '{', '}') : -1;
      return end > ob ? appJs.slice(m.index, end) : null;
    };
    const seen = new Map(), q = [...roots];
    while (q.length) {
      const n = q.shift();
      if (seen.has(n)) continue;
      const code = pick(n);
      if (!code) continue;
      seen.set(n, code);
      for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
        const c = m[1];
        if (!seen.has(c) && c !== n && !/^(?:render|mount|bind|init|poll|fetch|open|setTab|schedule|apply|sync)/i.test(c)) q.push(c);
      }
    }
    return [...seen.values()].join('\n');
  };
  const openSse = (port, path, ms = 5000) => new Promise((resolve, reject) => {
    let done = false, closing = false, buf = '', onFrame = null;
    const events = [];
    const ct = setTimeout(() => { if (!done) { done = true; try { req.destroy(); } catch {} reject(new Error(`SSE timeout ${path}`)); } }, ms);
    ct.unref?.();
    const req = httpGet({ hostname: '127.0.0.1', port, path, agent: false, headers: { Accept: 'text/event-stream' } }, (res) => {
      clearTimeout(ct); res.setEncoding('utf8'); res.on('error', () => {});
      res.on('data', (c) => {
        buf += c;
        const parts = buf.split(/\r?\n\r?\n/); buf = parts.pop() || '';
        for (const blk of parts) {
          let event = 'message', data = '';
          for (const ln of blk.split(/\r?\n/)) {
            if (ln.startsWith('event:')) event = ln.slice(6).trim();
            else if (ln.startsWith('data:')) data += (data ? '\n' : '') + ln.slice(5).trimStart();
          }
          if (data || event !== 'message') { const it = { event, data }; events.push(it); onFrame?.(it); }
        }
      });
      done = true;
      resolve({
        statusCode: res.statusCode, headers: res.headers, events,
        waitFor(name, after = 0, waitMs = 5000) {
          const hit = events.filter((e) => e.event === name);
          if (hit.length > after) return Promise.resolve(hit[after]);
          return new Promise((r, j) => {
            const t = setTimeout(() => { onFrame = null; j(new Error(`SSE timeout "${name}"`)); }, waitMs);
            t.unref?.();
            onFrame = (it) => { if (it.event === name && events.filter((x) => x.event === name).length > after) { clearTimeout(t); onFrame = null; r(it); } };
          });
        },
        async close() {
          closing = true; onFrame = null;
          try { res.destroy(); req.destroy(); } catch {}
          await Promise.race([once(res, 'close').catch(() => {}), new Promise((r) => setTimeout(r, 120).unref?.())]);
        },
      });
    });
    req.on('error', (err) => { clearTimeout(ct); if (!done && !closing) { done = true; reject(err); } });
  });

  it('(a) enforces Option C Needs-you zero-pill parity across shell.html, styles.css, app.js VM & compiled bundle', () => {
    const sh = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const css = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bun = readFileSync(bundleHtmlPath, 'utf8');
    ok(sh.includes('<span id="focusActionLabelText">Jury</span>') && bun.includes('id="focusActionLabelText"'));
    eq(/#focusIsland\.is-needs-you:not\(\.is-expanded\)\s*\{[^}]*264px/s.test(css), false, 'Needs-you must inherit native 220px width');
    eq(/#focusIsland\.is-render-ready:not\(\.is-expanded\)\s*\{[^}]*232px/s.test(css), false, 'Render-ready must inherit native 220px width');
    eq(/#focusIsland\.is-needs-you\s*\{[^}]*border-color/s.test(css), false, 'Needs-you must keep monochrome island border');
    eq(/#focusIsland\.is-needs-you\s+\.focus-rail/s.test(css), false, 'Needs-you must keep monochrome rail');
    ok(css.includes('#focusIsland.is-needs-you:not(.is-expanded) .focus-action-link') && css.includes('#focusIsland.is-needs-you .focus-live-dot'));
    const mkNode = () => {
      const cls = new Set(), attrs = new Map();
      return {
        dataset: {}, style: {}, textContent: '', innerHTML: '',
        classList: { add: (...xs) => xs.forEach((c) => cls.add(c)), remove: (...xs) => xs.forEach((c) => cls.delete(c)), contains: (c) => cls.has(c), toggle: (c, f = !cls.has(c)) => (f ? cls.add(c) : cls.delete(c), !!f) },
        setAttribute: (k, v) => attrs.set(k, String(v)), removeAttribute: (k) => attrs.delete(k), getAttribute: (k) => attrs.get(k) ?? null,
      };
    };
    const dom = Object.fromEntries(['focusIsland', 'focusTile', 'focusTitle', 'focusMeta', 'focusDetail', 'focusActiveBadge', 'focusActionLabelText', 'focusClock', 'focusNeedsCue'].map((id) => [id, mkNode()]));
    dom.focusActionLabelText.textContent = 'Jury';
    const sb = {
      $: (id) => dom[id] || null, state: { seenFinalRenderRev: '', focusExpanded: false }, window: {}, document: {}, console,
      VALID_MASCOT_KEYS: new Set(['directeur', 'studios', 'ancrage', 'codeur', 'designer', 'visuel_ab', 'fusionneur', 'juge_tech', 'juge_mondial', 'juge_design', 'avocat_diable', 'repos']),
      applyFocusCrossfade: () => {}, syncVisibleVideos: () => {},
    };
    runInNewContext(`${extractAppBundle(appJs, ['buildFocusIslandPayload', 'commitFocusIslandPayload', 'resolveFocusTitleText', 'mascotMediaHtml'])}\nObject.assign(this, { buildFocusIslandPayload, commitFocusIslandPayload });`, sb, { filename: 'ui/app.js#v120-island' });
    const fr = { ready: true, kind: 'video', revision: 'rev-1', primary: { id: 'v1', name: 'promo.mp4' }, items: [{ id: 'v1', name: 'promo.mp4' }] };
    const p1 = sb.buildFocusIslandPayload({ run_id: 'r120', status: 'running', needs_user_count: 1, final_render: fr, agents: [{ id: 'w1', role: 'W1 · Build', status: 'running', needs_user: true, needs_user_reason: 'Approve deploy' }] });
    deq([p1.needsUser, p1.renderReady, p1.compactCountText, p1.compactLabel, p1.actionTitle], [true, false, '', 'Needs you', 'Approve deploy']);
    ok(p1.clock.includes('Action needed'));
    sb.commitFocusIslandPayload(p1, { instant: true });
    deq([dom.focusIsland.classList.contains('is-needs-you'), dom.focusIsland.classList.contains('is-render-ready'), dom.focusActionLabelText.textContent, dom.focusActiveBadge.textContent], [true, false, 'Chat', '']);
    ok(dom.focusNeedsCue.innerHTML.includes('Open chat') && dom.focusNeedsCue.innerHTML.includes('<svg'));
    const pMulti = sb.buildFocusIslandPayload({ run_id: 'r120', status: 'running', needs_user_count: 3, agents: [{ id: 'w1', role: 'W1', status: 'running', needs_user: true, needs_user_reason: '' }] });
    deq([pMulti.compactCountText, pMulti.compactLabel, pMulti.actionTitle], ['', 'Needs you · 3', 'Action needed']);
    const pReady = sb.buildFocusIslandPayload({ run_id: 'r120', status: 'running', needs_user_count: 0, final_render: fr, agents: [{ id: 'w1', role: 'W1', status: 'running', needs_user: false }] });
    sb.commitFocusIslandPayload(pReady, { instant: true });
    deq([dom.focusIsland.classList.contains('is-needs-you'), dom.focusIsland.classList.contains('is-render-ready'), dom.focusActionLabelText.textContent], [false, true, 'Jury']);
    ok(dom.focusNeedsCue.innerHTML.includes('Open Jury') && dom.focusNeedsCue.innerHTML.includes('<svg'));
  });

  it('(b) patches #juryCurveCard in place across rounds preserving .jq-score-val & .jq-pillar-fill node identity and honoring reduced motion', () => {
    const css = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    ok(/\.jq-pillar-fill\s*\{[^}]*transition\s*:\s*transform\s+366ms\s+var\(--score-spring\)/s.test(css));
    ok(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)[\s\S]*\.jq-pillar-fill/s.test(css));
    const mkEl = (clsInit = []) => {
      const cls = new Set(clsInit), attrs = new Map();
      return {
        dataset: {}, style: {}, textContent: '', innerHTML: '', removed: false,
        classList: { add: (...xs) => xs.forEach((c) => cls.add(c)), remove: (...xs) => xs.forEach((c) => cls.delete(c)), contains: (c) => cls.has(c), toggle: (c, f = !cls.has(c)) => (f ? cls.add(c) : cls.delete(c), !!f) },
        setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: (k) => attrs.get(k) ?? null, remove() { this.removed = true; },
      };
    };
    let htmlWrites = 0, nodes = null, timingsNode = null;
    const cardEl = {
      dataset: {},
      set innerHTML(v) {
        htmlWrites++; this._html = v; timingsNode = v.includes('jq-timings') ? mkEl(['jq-timings']) : null;
        const mkPillar = (key) => {
          const lbl = mkEl(['jq-pillar-lbl']), fill = mkEl(['jq-pillar-fill']), val = mkEl(['jq-pillar-val']);
          return { dataset: { pillar: key }, getAttribute: (k) => (k === 'data-pillar' ? key : null), querySelector: (s) => (s === '.jq-pillar-fill' ? fill : s === '.jq-pillar-val' ? val : s === '.jq-pillar-lbl' ? lbl : null), _fill: fill, _val: val };
        };
        nodes = { scoreBox: mkEl(['jq-score']), scoreVal: mkEl(['jq-score-val']), evo: mkEl(['jq-evo']), pillars: ['engineering', 'design', 'polish'].map(mkPillar) };
      },
      get innerHTML() { return this._html || ''; },
      querySelector(s) { if (!nodes) return null; if (s === '.jq-score-val') return nodes.scoreVal; if (s === '.jq-score') return nodes.scoreBox; if (s === '.jq-evo') return nodes.evo; if (s === '.jq-timings') return timingsNode && !timingsNode.removed ? timingsNode : null; return null; },
      querySelectorAll(s) { return s === '.jq-pillar' && nodes ? nodes.pillars : []; },
      appendChild(el) { timingsNode = el; return el; },
    };
    let rafQueue = [], nowMs = 0;
    const sb = {
      window: {}, document: { createElement: () => mkEl() }, console, performance: { now: () => nowMs },
      requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; }, cancelAnimationFrame: () => {},
    };
    runInNewContext(`${extractAppBundle(appJs, ['computeJuryQualityModel', 'renderJuryQualityCardHtml', 'patchJuryQualityCardInPlace', 'animateJuryScoreEl', 'renderJuryQualityCard'])}\nObject.assign(this, { computeJuryQualityModel, patchJuryQualityCardInPlace });`, sb, { filename: 'ui/app.js#v120-jury-patch' });
    const m0 = sb.computeJuryQualityModel([], [], 93, null, null, { runId: 'r_a', juryPending: true });
    eq(sb.patchJuryQualityCardInPlace(cardEl, m0, { reducedMotion: true }), false);
    eq(htmlWrites, 1);
    const origScore = nodes.scoreVal, origFills = nodes.pillars.map((p) => p._fill);
    const m1 = sb.computeJuryQualityModel([{ round: 1, min_score: 88 }], [{ judge: 'R1 · Tech', score: 88, score_engineering: 90, score_design: 85, score_polish: 88, blocking_issues: ['Fix pad'] }], 93, 88, null, { runId: 'r_a', phaseTimings: [{ id: 'jury', label: 'Jury', duration_s: 12 }] });
    eq(sb.patchJuryQualityCardInPlace(cardEl, m1, { reducedMotion: true }), true);
    eq(htmlWrites, 1); eq(nodes.scoreVal, origScore);
    deq(origFills.map((f) => f.style.transform), ['scaleX(0.900)', 'scaleX(0.850)', 'scaleX(0.880)']);
    eq(origScore.textContent, '88'); ok(timingsNode && timingsNode.innerHTML.includes('Jury'));
    const m2 = sb.computeJuryQualityModel([{ round: 1, min_score: 88 }, { round: 2, min_score: 96 }], [{ judge: 'R2 · Tech', score: 96, score_engineering: 97, score_design: 95, score_polish: 96, blocking_issues: [] }], 93, 96, null, { runId: 'r_a' });
    rafQueue = []; nowMs = 0;
    eq(sb.patchJuryQualityCardInPlace(cardEl, m2, { reducedMotion: false }), true);
    eq(htmlWrites, 1); ok(rafQueue.length > 0, 'animated mode must schedule RAF score interpolation');
    nowMs = 400; rafQueue.shift()(nowMs);
    deq([origScore.textContent, origScore.classList.contains('is-ok'), ...origFills.map((f) => f.style.transform)], ['96', true, 'scaleX(0.970)', 'scaleX(0.950)', 'scaleX(0.960)']);
    ok(nodes.evo.innerHTML.includes('88') && nodes.evo.innerHTML.includes('96') && nodes.evo.innerHTML.includes('(+8)'));
    const mOther = sb.computeJuryQualityModel([], [], 93, null, null, { runId: 'r_b', juryPending: true });
    eq(sb.patchJuryQualityCardInPlace(cardEl, mOther, { reducedMotion: true }), false);
    eq(htmlWrites, 2);
  });

  it('(c) round-trips computeSnapshotDelta/applySnapshotDelta and validates Sidecar /api/run?sinceEtag= fallback', async () => {
    eq(typeof core.computeSnapshotDelta, 'function', 'backend_core must export computeSnapshotDelta');
    eq(typeof core.applySnapshotDelta, 'function', 'backend_core must export applySnapshotDelta');
    const runId = '20261218_152900_v120_delta_roundtrip';
    const runDir = writeRun(runId, [
      ev(0, 'run_started', { raw_task: 'Delta snapshot test', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Delta' }),
    ]);
    const s1 = core.getRunSnapshot(runId);
    appendFileSync(join(runDir, 'live_events.jsonl'), `${JSON.stringify(ev(10, 'agent_finished', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Delta', ok: true, duration_s: 8 }))}\n`, 'utf8');
    const s2 = core.getRunSnapshot(runId);
    eq(core.computeSnapshotDelta(null, s2), null);
    eq(core.computeSnapshotDelta({ ...s1, run_id: 'different_run' }, s2), null);
    const delta = core.computeSnapshotDelta(s1, s2);
    ok(delta && delta.delta === true && delta.base_etag === s1.etag && delta.etag === s2.etag && delta.patch && typeof delta.patch === 'object');
    deq(core.applySnapshotDelta(s1, delta), s2);
    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], { cwd: pluginRoot, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = ''; child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    try {
      await waitForSidecar(child, port, () => stderr);
      const full1 = await (await fetch(`http://127.0.0.1:${port}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      appendFileSync(join(runDir, 'live_events.jsonl'), `${JSON.stringify(ev(15, 'run_finished', { best_min_score: 95 }))}\n`, 'utf8');
      const incRes = await (await fetch(`http://127.0.0.1:${port}/api/run?runId=${encodeURIComponent(runId)}&sinceEtag=${encodeURIComponent(full1.etag)}`)).json();
      const full2 = await (await fetch(`http://127.0.0.1:${port}/api/run?runId=${encodeURIComponent(runId)}`)).json();
      if (incRes.delta === true) {
        eq(incRes.base_etag, full1.etag); eq(incRes.etag, full2.etag);
        deq(core.applySnapshotDelta(full1, incRes), full2);
      } else {
        eq(incRes.etag, full2.etag);
      }
      const missRes = await (await fetch(`http://127.0.0.1:${port}/api/run?runId=${encodeURIComponent(runId)}&sinceEtag=stale_mismatch_etag`)).json();
      eq(missRes.delta, undefined); eq(missRes.etag, full2.etag); ok(Array.isArray(missRes.agents));
    } finally { await stopChild(child); }
    const bridgeSrc = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    ok(bridgeSrc.includes('sinceEtag') && /applySnapshotDelta|delta/.test(bridgeSrc));
  });

  it('(d) fans out updates across concurrent SSE subscribers via Shared SSE Watcher Hub without breaking remaining client on close', async () => {
    const hubRunId = '20261218_152910_v120_sse_hub_test';
    const hubDir = writeRun(hubRunId, [ev(0, 'run_started', { raw_task: 'Shared SSE Hub', active_studios: ['code_strategy'] })]);
    const port = await findFreePort();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], { cwd: pluginRoot, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '', s1 = null, s2 = null;
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    try {
      await waitForSidecar(child, port, () => stderr);
      s1 = await openSse(port, `/api/stream?runId=${encodeURIComponent(hubRunId)}`);
      s2 = await openSse(port, `/api/stream?runId=${encodeURIComponent(hubRunId)}`);
      deq([s1.statusCode, s2.statusCode], [200, 200]);
      await new Promise((r) => setTimeout(r, 180).unref?.());
      const b1 = s1.events.filter((e) => e.event === 'update').length;
      const b2 = s2.events.filter((e) => e.event === 'update').length;
      appendFileSync(join(hubDir, 'live_events.jsonl'), `${JSON.stringify(ev(5, 'agent_started', { agent_key: 's2_h1', stage_id: 'stage_2_compete_1', role: 'W1 · Hub' }))}\n`, 'utf8');
      await Promise.all([s1.waitFor('update', b1, 5000), s2.waitFor('update', b2, 5000)]);
      await s1.close(); s1 = null;
      const b2After = s2.events.filter((e) => e.event === 'update').length;
      appendFileSync(join(hubDir, 'live_events.jsonl'), `${JSON.stringify(ev(12, 'run_finished', { best_min_score: 96 }))}\n`, 'utf8');
      eq((await s2.waitFor('update', b2After, 5000)).event, 'update');
      await s2.close(); s2 = null;
      eq((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    } finally {
      if (s1) await s1.close(); if (s2) await s2.close(); await stopChild(child);
    }
    ok(child.exitCode !== null || child.killed);
  });

  it('(e) enforces unified 1.4.0 version parity across manifests, SKILL.md, MCP, bridge, bundle & public docs', () => {
    const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
    const plugin = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    const skillMd = readFileSync(join(pluginRoot, 'skills', 'foxswarm', 'SKILL.md'), 'utf8');
    const mcpSrc = readFileSync(mcpServerPath, 'utf8');
    const bridgeSrc = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const bun = readFileSync(bundleHtmlPath, 'utf8');
    const skillVer = (skillMd.match(/^\s*version:\s*["']?([^"'\r\n]+)["']?/m) || [])[1] || '';
    deq([plugin.version, pkg.version, skillVer], ['1.4.0', '1.4.0', '1.4.0']);
    ok(skillMd.trimEnd().split(/\r?\n/).length < 95);
    ok(mcpSrc.includes('1.4.0') && bridgeSrc.includes('1.4.0') && bun.includes('1.4.0'));
    ok(bun.includes('focusActionLabelText') && bun.includes('patchJuryQualityCardInPlace'));
    if (sidecarName === 'foxswarm') {
      const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8');
      const arch = readFileSync(join(pluginRoot, 'docs', 'ARCHITECTURE.md'), 'utf8');
      const chg = readFileSync(join(pluginRoot, 'CHANGELOG.md'), 'utf8');
      ok(readme.includes('v1.4.0') && arch.includes('v1.4.0') && chg.includes('## [1.4.0]'));
      for (const txt of [readme, arch, chg]) {
        eq(/[\u2013\u2014]/.test(txt), false);
        eq(personalPathRe.test(txt), false);
      }
    }
  });

  it('(f) enforces README/Overview hygiene, 4-domain accelerators, relative link resolution & manifest version alignment', () => {
    const plugin = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
    const readmeRaw = readFileSync(join(pluginRoot, 'README.md'));
    const readme = readmeRaw.toString('utf8');
    eq(plugin.version, '1.4.0');
    eq(pkg.version, plugin.version);
    ok(readme.includes(`v${plugin.version}`), `README.md must reference v${plugin.version} matching plugin.json`);

    const auditedRelPaths = [
      ['README.md'],
      ['plugin.json'],
      ['package.json'],
      ['skills', 'foxswarm', 'SKILL.md'],
      ['CHANGELOG.md'],
      ['CONTRIBUTING.md'],
      ['SECURITY.md'],
      ['docs', 'ARCHITECTURE.md'],
      ['docs', 'BENCHMARKS.md'],
      ['docs', 'WORKFLOW_STAGES.md'],
      ['docs', 'TROUBLESHOOTING.md'],
    ];
    const bannedRefs = [
      /\borcaslicer\b/i,
      /\bopenscad\b/i,
      /\bgodot-mcp\b/i,
      /\bgoogle-flow\b/i,
      /\bgame-feel\b/i,
      /`cad`/i,
      /isolated\s+`?share`?\s+workspaces?/i,
      /Swarm-Grade\s+Markdown\s+Sub-Agent\s+Briefs/i,
      /Markdown\s+Sub-Agent\s+Briefs/i,
      /\bArena\s+Studio\b/i,
      /\bmax-quality-arena\b/i,
    ];
    for (const segs of auditedRelPaths) {
      const abs = join(pluginRoot, ...segs);
      if (!existsSync(abs)) continue;
      const raw = readFileSync(abs);
      const txt = raw.toString('utf8');
      const relLabel = segs.join('/');
      eq(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${relLabel} must not have UTF-8 BOM`);
      eq(/[\u2013\u2014]/.test(txt), false, `${relLabel} must contain 0 em/en dashes`);
      eq(personalPathRe.test(txt), false, `${relLabel} must contain 0 personal paths`);
      if (relLabel === 'README.md' || relLabel === 'plugin.json' || relLabel === 'package.json' || relLabel.startsWith('docs/')) {
        for (const re of bannedRefs) {
          eq(re.test(txt), false, `${relLabel} must not match stale pattern ${re}`);
        }
      }
    }

    for (const domain of ['**Web, UI & Design**', '**Engineering & Codebases**', '**Video, Motion & Audio**', '**3D & Interactive WebGL**']) {
      ok(readme.includes(domain), `README.md missing curated accelerator domain ${domain}`);
    }
    eq(/\|\s*\*\*Mobile\b/i.test(readme), false, 'README.md must not include a Mobile accelerator row');
    eq(/\|\s*\*\*Backend\s*&\s*Cloud\b/i.test(readme), false, 'README.md must not include a Backend & Cloud accelerator row');

    const linkFiles = [
      join(pluginRoot, 'README.md'),
      ...['ARCHITECTURE.md', 'BENCHMARKS.md', 'WORKFLOW_STAGES.md', 'TROUBLESHOOTING.md'].map((n) => join(pluginRoot, 'docs', n)).filter((p) => existsSync(p)),
    ];
    for (const mdPath of linkFiles) {
      const stripped = readFileSync(mdPath, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\r\n]+`/g, '');
      for (const m of stripped.matchAll(/\[[^\]]*\]\(([^)\s]+)[^)]*\)/g)) {
        const href = m[1].trim();
        if (/^(?:https?:|mailto:|sidecar:|#)/i.test(href)) continue;
        const target = href.split('#')[0].split('?')[0];
        if (!target) continue;
        ok(existsSync(join(dirname(mdPath), target)), `Broken relative link "${href}" in ${mdPath}`);
      }
      for (const m of stripped.matchAll(/\bsrc="([^"]+)"/gi)) {
        const src = m[1].trim();
        if (/^(?:https?:|data:)/i.test(src)) continue;
        const target = src.split('#')[0].split('?')[0];
        ok(existsSync(join(dirname(mdPath), target)), `Broken local image/media src "${src}" in ${mdPath}`);
      }
    }
  });
});

// FoxSwarm v1.2.1: Immediate live Jury readiness signal & smooth collapse-reveal invariants
describe('FoxSwarm v1.2.1: Immediate live Jury readiness signal & smooth collapse-reveal invariants', () => {
  const eq = assert.strictEqual;
  const neq = assert.notStrictEqual;
  const deq = assert.deepStrictEqual;
  const ok = assert.ok;
  const baseMs = Date.now() - 120000;
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const ev = (s, type, data) => ({ ts: iso(s), type, data });
  const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;

  const writeRun = (id, evs) => {
    const dir = join(fakeRunsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'live_events.jsonl'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return dir;
  };

  const scanBalanced = (src, openIdx, openCh = '{', closeCh = '}') => {
    let depth = 0, i = openIdx, quote = null, lc = false, bc = false, inRe = false, inCls = false, prev = '';
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1];
      if (lc) { if (ch === '\n') lc = false; i++; continue; }
      if (bc) { if (ch === '*' && nx === '/') { bc = false; i += 2; continue; } i++; continue; }
      if (inRe) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inCls = true;
        else if (ch === ']') inCls = false;
        else if (ch === '/' && !inCls) { inRe = false; prev = '/'; }
        i++; continue;
      }
      if (quote) { if (ch === '\\') { i += 2; continue; } if (ch === quote) { quote = null; prev = ch; } i++; continue; }
      if (ch === '/' && nx === '/') { lc = true; i += 2; continue; }
      if (ch === '/' && nx === '*') { bc = true; i += 2; continue; }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prev)) { inRe = true; inCls = false; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
      if (ch === openCh) depth++;
      else if (ch === closeCh) { depth--; if (depth === 0) return i + 1; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    return -1;
  };

  const extractAppBundle = (appJs, roots) => {
    const pick = (name) => {
      const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(appJs);
      if (!m) return null;
      const pEnd = scanBalanced(appJs, m.index + m[0].length - 1, '(', ')');
      const ob = pEnd > -1 ? appJs.indexOf('{', pEnd) : -1;
      const end = ob > -1 ? scanBalanced(appJs, ob, '{', '}') : -1;
      return end > ob ? appJs.slice(m.index, end) : null;
    };
    const seen = new Map();
    const q = [...roots];
    while (q.length) {
      const n = q.shift();
      if (seen.has(n)) continue;
      const code = pick(n);
      if (!code) continue;
      seen.set(n, code);
      for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
        const c = m[1];
        if (!seen.has(c) && c !== n && !/^(?:render|mount|bind|init|poll|fetch|open|setTab|schedule|apply|sync)/i.test(c)) {
          q.push(c);
        }
      }
    }
    return [...seen.values()].join('\n');
  };

  const scanCssBalanced = (cssText, openIdx) => {
    let depth = 0, i = openIdx, quote = null, bc = false;
    while (i < cssText.length) {
      const ch = cssText[i], nx = cssText[i + 1];
      if (bc) { if (ch === '*' && nx === '/') { bc = false; i += 2; continue; } i++; continue; }
      if (quote) { if (ch === '\\') { i += 2; continue; } if (ch === quote) quote = null; i++; continue; }
      if (ch === '/' && nx === '*') { bc = true; i += 2; continue; }
      if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    return -1;
  };

  const hasCssRule = (cssText, selectorRe, propRegexes) => {
    const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    for (let m; (m = ruleRe.exec(clean)); ) {
      if (!selectorRe.test(m[1])) continue;
      if (propRegexes.every((pr) => pr.test(m[2]))) return true;
    }
    return false;
  };

  it('(a) flips snap.jury.current_run_ready true immediately when Round 1 Jury finishes while status === running (all judges done, round_judged/round_completed, Improver Round 2, and streaming Orchestrator) with ETag invalidation', () => {
    const conv = 'f1210001-1111-4222-8333-444455550001';
    const runId = '20261218_175500_v121_live_jury_ready';

    // 1. Pre-Jury build phase + active Round 1 judges (0/2 done) + partial Round 1 (1/2 done): strictly false
    const preEvs = [
      ev(0, 'run_started', { parent_conversation_id: conv, raw_task: 'Immediate Jury reveal test', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Motion Track' }),
      ev(8, 'agent_finished', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Motion Track', ok: true, duration_s: 6 }),
      ev(10, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' }),
      ev(10, 'agent_started', { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge' }),
    ];
    writeRun(runId, preEvs);
    const snapActiveJury = core.getRunSnapshot(runId);
    eq(snapActiveJury.status, 'running');
    eq(snapActiveJury.jury?.current_run_ready, false, 'active 0/2 Jury must keep jury.current_run_ready false');
    eq(snapActiveJury.best_min_score, null);
    eq(snapActiveJury.hide_overview_score, true);
    eq(core.getRunSnapshot(`chat_${conv}`).jury?.current_run_ready, false);

    // Only 1 of 2 judges finishes with partial score -> still NOT ready!
    const partialEvs = [
      ...preEvs,
      ev(15, 'agent_finished', {
        agent_key: 's3_j1',
        stage_id: 'stage_3_r1_judge',
        role: 'R1 · Technical & Proof Judge',
        ok: true,
        duration_s: 5,
        judge_partial: { judge: 'R1 · Technical & Proof Judge', score: 95, blocking_issues: [] },
      }),
    ];
    writeRun(runId, partialEvs);
    const snapPartial = core.getRunSnapshot(runId);
    eq(snapPartial.status, 'running');
    eq(snapPartial.jury?.current_run_ready, false, 'partial 1/2 judge must keep jury.current_run_ready false');
    eq(snapPartial.jury?.judges_total, 2);
    eq(snapPartial.jury?.judges_done, 1);
    eq(snapPartial.best_min_score, null);
    neq(snapPartial.etag, snapActiveJury.etag, 'judge partial completion must invalidate ETag');

    // 2. Both current-run judges finish with numeric scores BEFORE round_judged arrives -> flips true immediately while running!
    const allJudgesDoneEvs = [
      ...partialEvs,
      ev(18, 'agent_finished', {
        agent_key: 's3_j2',
        stage_id: 'stage_3_r1_judge',
        role: 'R1 · World Benchmark Judge',
        ok: true,
        duration_s: 8,
        judge_partial: { judge: 'R1 · World Benchmark Judge', score: 91, blocking_issues: ['Tighten margin'] },
      }),
    ];
    writeRun(runId, allJudgesDoneEvs);
    const snapAllJudges = core.getRunSnapshot(runId);
    const chatAllJudges = core.getRunSnapshot(`chat_${conv}`);
    for (const s of [snapAllJudges, chatAllJudges]) {
      eq(s.status, 'running', 'run is still running before round_judged/run_finished');
      eq(s.jury?.current_run_ready, true, 'all current-run judges finishing with numeric scores must flip jury.current_run_ready true');
      eq(s.jury?.latest_round_score, 91);
      eq(s.jury?.judges_total, 2);
      eq(s.jury?.judges_done, 2);
      eq(s.best_min_score, 91);
      eq(s.current_run_jury_done, true);
      eq(s.hide_overview_score, false);
    }
    neq(snapAllJudges.etag, snapPartial.etag, 'final judge completion flipping current_run_ready must invalidate ETag');

    // Incremental snapshot delta losslessly round-trips false -> true readiness flip
    const deltaReady = core.computeSnapshotDelta(snapPartial, snapAllJudges);
    ok(deltaReady && deltaReady.delta === true, 'delta must encode readiness flip cleanly');
    deq(core.applySnapshotDelta(snapPartial, deltaReady), snapAllJudges);

    // 3. Round 1 round_judged + Improver Round 2 running -> stays true while status === running!
    const r1ImpEvs = [
      ...allJudgesDoneEvs,
      ev(20, 'round_judged', {
        round: 1,
        min_score: 88,
        avg_score: 90,
        verdicts: [
          { judge: 'R1 · Technical & Proof Judge', score: 92, blocking_issues: [] },
          { judge: 'R1 · World Benchmark Judge', score: 88, blocking_issues: ['Tighten spacing'] },
        ],
      }),
      ev(22, 'agent_started', { agent_key: 's3_imp1', stage_id: 'stage_3_r1_improve', role: 'R1 · Surgical Improver' }),
    ];
    writeRun(runId, r1ImpEvs);
    const snapImprover = core.getRunSnapshot(runId);
    const chatImprover = core.getRunSnapshot(`chat_${conv}`);
    for (const s of [snapImprover, chatImprover]) {
      eq(s.status, 'running', 'Improver Round 2 must keep status === running');
      eq(s.jury?.current_run_ready, true, 'Improver Round 2 after Round 1 Jury must keep jury.current_run_ready true');
      eq(s.jury?.completed_rounds, 1);
      eq(s.jury?.latest_round_score, 88);
      eq(s.best_min_score, 88);
      eq(s.hide_overview_score, false);
    }
    neq(snapImprover.etag, snapAllJudges.etag, 'round_judged must invalidate ETag');

    // 4. Round 2 finishes via round_completed while run is STILL running -> updates score & ETag immediately!
    const r2CompletedEvs = [
      ...r1ImpEvs,
      ev(30, 'agent_finished', { agent_key: 's3_imp1', stage_id: 'stage_3_r1_improve', role: 'R1 · Surgical Improver', ok: true, duration_s: 8 }),
      ev(36, 'round_completed', {
        round: 2,
        min_score: 96,
        avg_score: 96.5,
        verdicts: [
          { judge: 'R2 · Technical & Proof Judge', score: 97, blocking_issues: [] },
          { judge: 'R2 · World Benchmark Judge', score: 96, blocking_issues: [] },
        ],
      }),
    ];
    writeRun(runId, r2CompletedEvs);
    const snapR2 = core.getRunSnapshot(runId);
    eq(snapR2.status, 'running');
    eq(snapR2.jury?.current_run_ready, true, 'round_completed must expose jury.current_run_ready true');
    eq(snapR2.jury?.completed_rounds, 2);
    eq(snapR2.jury?.latest_round_score, 96);
    eq(snapR2.best_min_score, 96);
    neq(snapR2.etag, snapImprover.etag, 'round_completed must invalidate ETag');

    // 5. Workflow finishes while parent Orchestrator is STILL streaming its final answer (same turn, no new USER_INPUT)
    writeRun(runId, [...r2CompletedEvs, ev(40, 'run_finished', { best_min_score: 96, best_avg_score: 96.5 })]);
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-5), content: '/foxswarm Immediate Jury reveal test' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(45), tool_calls: [{ name: 'read_file', args: { Path: 'shared/backend_core.mjs' } }] },
    ]);
    const snapOrchStreaming = core.getRunSnapshot(`chat_${conv}`);
    eq(snapOrchStreaming.status, 'running', 'parent Orchestrator streaming final answer keeps status === running');
    eq(snapOrchStreaming.jury?.current_run_ready, true, 'streaming Orchestrator on same turn MUST keep jury.current_run_ready true');
    eq(snapOrchStreaming.current_run_jury_done, true);
    eq(snapOrchStreaming.hide_overview_score, false);
    eq(snapOrchStreaming.best_min_score, 96);

    // 6. Cancelled with no current-run verdict, failed run & solo live conversation are strictly false
    const cancelRunId = '20261218_175520_v121_cancel_no_verdict';
    writeRun(cancelRunId, [
      ev(0, 'run_started', { raw_task: 'Cancelled before Jury', active_studios: ['code_strategy'] }),
      ev(2, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Track' }),
      ev(6, 'run_finished', { status: 'cancelled' }),
    ]);
    const snapCancel = core.getRunSnapshot(cancelRunId);
    eq(snapCancel.status, 'cancelled');
    eq(snapCancel.jury?.current_run_ready, false, 'cancelled run with no current-run verdict must be false');
    eq(snapCancel.hide_overview_score, true);

    const failRunId = '20261218_175530_v121_failed_run';
    writeRun(failRunId, [
      ev(0, 'run_started', { raw_task: 'Failed run', active_studios: ['code_strategy'] }),
      ev(6, 'run_finished', { status: 'failed', ok: false }),
    ]);
    eq(core.getRunSnapshot(failRunId).jury?.current_run_ready, false, 'failed run must keep jury.current_run_ready false');

    const soloConv = 'f1210001-1111-4222-8333-444455550009';
    writeTranscript(soloConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(10), content: '/foxswarm Quick solo edit' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(12), tool_calls: [{ name: 'read_file', args: { Path: 'package.json' } }] },
    ]);
    eq(core.buildLiveConversationSnapshot(soloConv).jury?.current_run_ready, false, 'solo live snapshot must keep jury.current_run_ready false');
  });

  it('(b) keeps snap.jury.current_run_ready strictly false on new follow-up requests until new Jury finishes and verifies canShowOverviewHero VM contract', () => {
    const conv = 'f1210002-1111-4222-8333-444455550001';
    const r1 = '20261218_175600_v121_followup_r1';
    const r2 = '20261218_175700_v121_followup_r2';

    writeRun(r1, [
      ev(0, 'run_started', { parent_conversation_id: conv, raw_task: 'First scored run', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(8, 'round_judged', { round: 1, min_score: 97, avg_score: 97, verdicts: [{ judge: 'R1 · Tech', score: 97, blocking_issues: [] }] }),
      ev(10, 'run_finished', { best_min_score: 97 }),
    ]);
    const doneR1 = core.getRunSnapshot(`chat_${conv}`);
    eq(doneR1.jury?.current_run_ready, true);
    eq(doneR1.best_min_score, 97);

    // 1. Plain follow-up request starts -> clears current-run readiness immediately and archives Run 1
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-2), content: '/foxswarm First scored run' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(11), content: 'Completed at 97/100.' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(25), content: 'Now check light theme contrast' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(26), tool_calls: [{ name: 'read_file', args: { Path: 'ui/styles.css' } }] },
    ]);
    const plainActive = core.getRunSnapshot(`chat_${conv}`);
    eq(plainActive.status, 'running');
    eq(plainActive.jury?.current_run_ready, false, 'new plain follow-up must reset jury.current_run_ready to false');
    eq(plainActive.best_min_score, null);
    eq(plainActive.hide_overview_score, true);
    eq(plainActive.previous_jury_runs?.[0]?.min_score, 97);

    // Even after plain unjudged follow-up finishes -> stays false (never resurrects Run 1's 97)
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-2), content: '/foxswarm First scored run' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(11), content: 'Completed at 97/100.' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(25), content: 'Now check light theme contrast' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(30), content: 'Light theme contrast verified.' },
    ]);
    const plainDone = core.getRunSnapshot(`chat_${conv}`);
    eq(plainDone.jury?.current_run_ready, false, 'finished unjudged follow-up must keep jury.current_run_ready false');
    eq(plainDone.best_min_score, null);

    // 2. Explicit new /foxswarm launch -> jury_pending_new_run === true and jury.current_run_ready === false
    writeTranscript(conv, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(-2), content: '/foxswarm First scored run' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(11), content: 'Completed at 97/100.' },
      { step_index: 3, type: 'USER_INPUT', created_at: iso(40), content: '/foxswarm Polish all modal reveals' },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(42), tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }] },
    ]);
    const launchPending = core.getRunSnapshot(`chat_${conv}`);
    eq(launchPending.jury_pending_new_run, true);
    eq(launchPending.jury?.current_run_ready, false, 'pending new /foxswarm launch must keep jury.current_run_ready false');
    eq(launchPending.best_min_score, null);

    // 3. New Run 2 starts (Tracks + 1/2 judge partial) -> STILL jury_pending_new_run === true & current_run_ready === false
    const r2Pre = [
      ev(50, 'run_started', { parent_conversation_id: conv, raw_task: 'Polish all modal reveals', active_studios: ['apps_web_ui'], target_score: 93 }),
      ev(52, 'agent_started', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Modal Motion' }),
      ev(58, 'agent_finished', { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Modal Motion', ok: true }),
      ev(60, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Tech Judge' }),
      ev(60, 'agent_started', { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · Design Judge' }),
      ev(64, 'agent_finished', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Tech Judge', ok: true, judge_partial: { judge: 'R1 · Tech Judge', score: 95 } }),
    ];
    writeRun(r2, r2Pre);
    const r2Pending = core.getRunSnapshot(`chat_${conv}`);
    eq(r2Pending.status, 'running');
    eq(r2Pending.jury_pending_new_run, true);
    eq(r2Pending.jury?.current_run_ready, false, 'new Run 2 with only 1/2 judge done must keep jury.current_run_ready false');
    eq(r2Pending.best_min_score, null, 'must never leak Run 1 score 97 into Run 2');
    eq(r2Pending.previous_jury_runs?.[0]?.min_score, 97);

    // 4. New Run 2 Round 1 completes (94/100) while Run 2 is STILL running -> immediately flips true with Run 2's 94!
    writeRun(r2, [
      ...r2Pre,
      ev(68, 'agent_finished', { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · Design Judge', ok: true, judge_partial: { judge: 'R1 · Design Judge', score: 94 } }),
      ev(69, 'round_completed', {
        round: 1,
        min_score: 94,
        avg_score: 94.5,
        verdicts: [
          { judge: 'R1 · Tech Judge', score: 95, blocking_issues: [] },
          { judge: 'R1 · Design Judge', score: 94, blocking_issues: [] },
        ],
      }),
    ]);
    const r2Ready = core.getRunSnapshot(`chat_${conv}`);
    eq(r2Ready.status, 'running');
    eq(r2Ready.jury_pending_new_run, false);
    eq(r2Ready.jury?.current_run_ready, true, 'Run 2 Round 1 completion must immediately flip jury.current_run_ready true while running');
    eq(r2Ready.best_min_score, 94, 'must expose Run 2 score 94 (never stale Run 1 score 97)');
    eq(r2Ready.hide_overview_score, false);
    neq(r2Ready.etag, r2Pending.etag);

    // 5. Behavioral VM check of ui/app.js canShowOverviewHero against both real snapshots and edge inputs
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const vmSrc = `${extractAppBundle(appJs, ['canShowOverviewHero'])}\nthis.canShowOverviewHero = canShowOverviewHero;`;
    const sb = { console, window: {}, document: {} };
    runInNewContext(vmSrc, sb, { filename: 'ui/app.js#v121-hero-ready' });
    eq(typeof sb.canShowOverviewHero, 'function', 'ui/app.js must define canShowOverviewHero');
    eq(sb.canShowOverviewHero(r2Pending), false, 'real pending Run 2 snapshot must hide Overview hero');
    eq(sb.canShowOverviewHero(r2Ready), true, 'real running Run 2 snapshot with jury.current_run_ready === true must show Overview hero');
    eq(sb.canShowOverviewHero(plainActive), false, 'real plain follow-up snapshot must hide Overview hero');
    eq(
      sb.canShowOverviewHero({ status: 'running', best_min_score: 88, jury: { current_run_ready: true }, jury_pending_new_run: false }),
      true,
      'synthetic running snapshot with jury.current_run_ready === true must show Overview hero'
    );
    eq(
      sb.canShowOverviewHero({ status: 'running', best_min_score: 88, jury: { current_run_ready: false }, jury_pending_new_run: false }),
      false,
      'synthetic running snapshot with jury.current_run_ready === false must hide Overview hero'
    );
    eq(
      sb.canShowOverviewHero({ status: 'running', jury: { current_run_ready: true, latest_round_score: 94 }, jury_pending_new_run: false }),
      true,
      'synthetic running snapshot with jury.latest_round_score and jury.current_run_ready === true must show Overview hero'
    );
    eq(
      sb.canShowOverviewHero({ status: 'running', best_min_score: 88, jury: { current_run_ready: true }, jury_pending_new_run: true }),
      false,
      'jury_pending_new_run === true must always suppress Overview hero'
    );
  });

  it('(c) enforces Collapse-Reveal Wrapper static & compiled-bundle invariants (#heroCardShell.hero-collapse, #juryFinalRenderShell, #juryChatShell, zero transition: all, prefers-reduced-motion)', () => {
    const files = [
      ['ui', 'shell.html'],
      ['ui', 'styles.css'],
      ['ui', 'app.js'],
      ['shared', 'backend_core.mjs'],
      ['ui', 'foxswarm.html'],
      ['tests', 'backend_core.test.mjs'],
    ];
    const raws = files.map((rel) => readFileSync(join(pluginRoot, ...rel)));
    const [sh, css, appJs, backendMjs, bun] = raws.map((b) => b.toString('utf8'));
    const bunCss = (bun.match(/<style>([\s\S]*?)<\/style>/i) || ['', ''])[1];

    // 1. HTML & compiled bundle Collapse-Reveal Wrapper structure
    for (const [label, doc] of [['ui/shell.html', sh], ['ui/foxswarm.html', bun]]) {
      ok(doc.includes('id="heroCardShell"') && doc.includes('hero-collapse') && doc.includes('hero-collapse-pad'), `${label} missing #heroCardShell.hero-collapse / .hero-collapse-pad`);
      ok(doc.includes('id="heroCard"'), `${label} must preserve inner #heroCard`);
      ok(doc.indexOf('id="heroCardShell"') < doc.indexOf('id="heroCard"'), `${label} #heroCardShell must wrap #heroCard`);

      const heroTag = doc.match(/<[a-z0-9-]+\b[^>]*\bid="heroCard"[^>]*>/i);
      ok(heroTag, `${label} missing opening tag for #heroCard`);
      eq(/\bclass="[^"]*\bhidden\b/i.test(heroTag[0]), false, `${label} #heroCard must not rely on display:none .hidden class`);

      ok(doc.includes('id="juryFinalRenderShell"') && doc.includes('id="juryFinalRender"'), `${label} missing #juryFinalRenderShell / #juryFinalRender`);
      ok(doc.indexOf('id="juryFinalRenderShell"') < doc.indexOf('id="juryFinalRender"'), `${label} #juryFinalRenderShell must wrap #juryFinalRender`);

      ok(doc.includes('id="juryChatShell"') && doc.includes('id="juryChatBox"'), `${label} missing #juryChatShell / #juryChatBox`);
      ok(doc.indexOf('id="juryChatShell"') < doc.indexOf('id="juryChatBox"'), `${label} #juryChatShell must wrap #juryChatBox`);
    }

    // 2. CSS zero-gap 0fr <-> 1fr grid reveal, zero transition: all, prefers-reduced-motion: reduce & 366ms Jury bars
    for (const [label, sheet] of [['ui/styles.css', css], ['ui/foxswarm.html', bunCss]]) {
      ok(sheet.includes('.hero-collapse') && sheet.includes('.hero-collapse-pad'), `${label} missing .hero-collapse / .hero-collapse-pad rules`);
      ok(
        hasCssRule(sheet, /(?:\.hero-collapse|#heroCardShell|\.reveal-collapse)(?!-)(?!\.is-open)\b/, [/grid-template-rows\s*:\s*0fr/]),
        `${label} collapse wrapper must collapse via grid-template-rows: 0fr`
      );
      ok(
        hasCssRule(sheet, /(?:\.hero-collapse|#heroCardShell|\.reveal-collapse)\.is-open\b/, [/grid-template-rows\s*:\s*1fr/]),
        `${label} collapse wrapper .is-open must expand via grid-template-rows: 1fr`
      );
      eq(/transition\s*:\s*all\b/i.test(sheet), false, `${label} must contain 0 transition: all`);
      ok(/\.jq-pillar-fill\s*\{[^}]*transition\s*:\s*transform\s+366ms\s+var\(--score-spring\)/s.test(sheet), `${label} must preserve 366ms Jury bar transitions`);

      const rmRe = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/gi;
      const rmBodies = [];
      for (let m; (m = rmRe.exec(sheet)); ) {
        const ob = m.index + m[0].length - 1;
        const end = scanCssBalanced(sheet, ob);
        if (end > ob) rmBodies.push(sheet.slice(ob + 1, end - 1));
      }
      const rmJoined = rmBodies.join('\n');
      ok(rmJoined.length > 0, `${label} must define @media (prefers-reduced-motion: reduce)`);
      ok(/transition\s*:\s*none|transition-duration\s*:\s*0/i.test(rmJoined), `${label} prefers-reduced-motion must disable transitions`);
    }

    // 3. Backend & UI wiring tokens
    ok(backendMjs.includes('current_run_ready'), 'shared/backend_core.mjs must expose current_run_ready');
    for (const tok of ['current_run_ready', 'heroCardShell', 'juryFinalRenderShell', 'juryChatShell', 'is-open', 'aria-hidden', 'inert']) {
      ok(appJs.includes(tok) && bun.includes(tok), `ui/app.js & bundle missing required token "${tok}"`);
    }

    // 4. Bundle budget & zero-regression hygiene (0 BOM, 0 em/en dashes, 0 personal paths)
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'compiled ui/foxswarm.html must stay < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23, 'bundle must embed 23 WebP sprites');
    eq((bun.match(/data:video\/webm/g) || []).length, 0, 'bundle must embed 0 inline webm');
    files.forEach((rel, i) => {
      const label = rel.join('/');
      const txt = raws[i].toString('utf8');
      eq(raws[i].subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${label} must have 0 UTF-8 BOM`);
      eq(/[\u2013\u2014]/.test(txt), false, `${label} must have 0 em/en dashes`);
      if (label !== 'tests/backend_core.test.mjs') {
        eq(personalPathRe.test(txt), false, `${label} must have 0 personal paths`);
      }
    });

    // 5. Keyboard shortcuts (1-4) for monitor tab switching and title hints
    for (const [id, title] of [
      ['tab-overview', 'Overview (1)'],
      ['tab-members', 'Members (2)'],
      ['tab-graph', 'Graph (3)'],
      ['tab-jury', 'Jury (4)'],
    ]) {
      ok(sh.includes(`id="${id}"`) && sh.includes(`title="${title}"`), `ui/shell.html must include ${title} on #${id}`);
      ok(bun.includes(`id="${id}"`) && bun.includes(`title="${title}"`), `ui/foxswarm.html must include ${title} on #${id}`);
    }
    for (const tok of ["'1': 'overview'", "'2': 'members'", "'3': 'graph'", "'4': 'jury'", '[contenteditable="true"]', 'state.lightboxOpen']) {
      ok(appJs.includes(tok) && bun.includes(tok), `ui/app.js & bundle missing tab shortcut token "${tok}"`);
    }
  });
});

// =========================================================================
// GOAL card phase groups & clickable task mascot jump
// =========================================================================
describe('GOAL card phase groups & clickable mascot jump', () => {
  const { equal: eq, notEqual: neq, deepEqual: deq, ok } = assert;
  const bundleHtmlPath = join(pluginRoot, 'ui', 'foxswarm.html');

  function scanCssBalanced(cssText, openIdx) {
    let depth = 0;
    let inComment = false;
    let quote = '';
    for (let i = openIdx; i < cssText.length; i++) {
      const ch = cssText[i];
      const next = cssText[i + 1];
      if (inComment) {
        if (ch === '*' && next === '/') { inComment = false; i++; }
        continue;
      }
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '/' && next === '*') { inComment = true; i++; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }

  function hasCssRule(cssText, selectorRe, propRegexes) {
    const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (let m; (m = re.exec(clean)); ) {
      if (!selectorRe.test(m[1])) continue;
      if (propRegexes.every((pr) => pr.test(m[2]))) return true;
    }
    return false;
  }

  function loadGoalCardHarness() {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const nodes = new Map();
    const listeners = new Map();

    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add: (...cls) => cls.forEach((c) => c && set.add(c)),
        remove: (...cls) => cls.forEach((c) => set.delete(c)),
        toggle: (c, force) => {
          if (force === true) { set.add(c); return true; }
          if (force === false) { set.delete(c); return false; }
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        },
        contains: (c) => set.has(c),
        toString: () => Array.from(set).join(' '),
      };
    };

    const makeEl = (id, initCls = []) => ({
      id,
      innerHTML: '',
      textContent: '',
      style: {},
      dataset: {},
      attrs: new Map(),
      classList: makeClassList(initCls),
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
      removeAttribute(k) { this.attrs.delete(k); },
      addEventListener() {},
      removeEventListener() {},
      appendChild() {},
      removeChild() {},
      remove() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      matches() { return false; },
      focus() {},
      blur() {},
    });

    for (const id of [
      'goalCard', 'goalCardShell', 'tasksToggleBtn', 'tasksCollapse',
      'agentGroups', 'membersList', 'juryList', 'juryTimeline', 'juryCurveCard',
      'juryHistoryBubble', 'juryChatList', 'heroCard', 'heroCardShell',
      'juryFinalRender', 'juryFinalRenderShell', 'juryChatBox', 'juryChatShell',
    ]) {
      nodes.set(id, makeEl(id, id === 'goalCardShell' ? ['is-open'] : []));
    }

    const doc = {
      documentElement: makeEl('html'),
      body: makeEl('body'),
      hidden: false,
      title: 'FoxSwarm',
      activeElement: null,
      getElementById: (id) => nodes.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
    };

    const win = {
      location: { search: '', href: 'http://127.0.0.1/' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (fn) => { fn(0); return 1; },
      cancelAnimationFrame() {},
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
      getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '', color: '' }),
      scrollTo() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };

    const patched = appJs
      .replace(
        /\r?\n  boot\(\);\r?\n\}\)\(\);\s*$/,
        '\n  window.__testHooks = { state, renderGoalCard, setTab };\n})();\n'
      );
    ok(patched.includes('window.__testHooks'), 'must locate boot() hook inside ui/app.js');

    const sandbox = {
      window: win,
      document: doc,
      console,
      navigator: { userAgent: 'node-test' },
      location: win.location,
      matchMedia: win.matchMedia,
      localStorage: win.localStorage,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      setInterval: win.setInterval,
      clearInterval: win.clearInterval,
      getComputedStyle: win.getComputedStyle,
      CSS: { escape: (s) => String(s) },
      ResizeObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      URLSearchParams,
      URL,
      Intl,
      Date,
      Math,
      JSON,
      Map,
      Set,
      RegExp,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Error,
      Promise,
    };
    win.window = win;
    win.document = doc;
    runInNewContext(patched, sandbox, { filename: 'ui/app.js#goal-phase-groups' });

    const fireClick = (attrs) => {
      const target = {
        closest(sel) {
          const m = sel.match(/^\[([a-z0-9-]+)\]$/i);
          if (m && Object.prototype.hasOwnProperty.call(attrs, m[1])) return target;
          return null;
        },
        getAttribute(k) {
          return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
        },
        matches() { return false; },
      };
      for (const fn of listeners.get('click') || []) {
        fn({ target, detail: 1, preventDefault() {}, stopPropagation() {} });
      }
    };

    return {
      ui: win.FoxSwarmUi,
      hooks: win.__testHooks,
      nodes,
      fireClick,
    };
  }

  it('(a) groups multi-phase runs in canonical order with done/total counters and improver-before-jury precedence', () => {
    const { ui, hooks, nodes } = loadGoalCardHarness();
    const snap = {
      status: 'running',
      goal_card: { title: 'Goal Phase Groups', subtitle: 'Multi-phase integration', is_pending: false },
      agents: [
        { id: 'live_lead', role: 'Orchestrator', raw_stage: 'coordinator', status: 'running' },
        { id: 's2_w1', role: 'W1 \u00b7 Phase Logic', stage_id: 'stage_2_compete_1', raw_stage: 'stage_2_compete', status: 'done' },
        { id: 's2_w2', role: 'W2 \u00b7 Phase Styles', stage_id: 'stage_2_compete_2', raw_stage: 'stage_2_compete', status: 'done' },
        { id: 's2_g1', role: 'G1 \u00b7 Group Synth', stage_id: 'stage_2_semi_1', raw_stage: 'stage_2_semi', status: 'done' },
        { id: 's2_imp', role: 'Champion Improver', stage_id: 'stage_3_improve', raw_stage: 'stage_3_improve', status: 'in_progress' },
        { id: 's3_j1', role: 'Technical & Proof Judge', stage_id: 'stage_3_r1_judge', raw_stage: 'stage_3', status: 'pending' },
      ],
      jury: {
        judges: [
          { id: 'judge_design_ext', role: 'Design & Skills Judge' },
        ],
      },
      tasks: [
        { title: 'Review visual proof', status: 'pending', agent_role: 'Technical & Proof Judge' },
        { title: 'Polish goal spacing', status: 'in_progress', agent_role: 'Champion Improver', stage_id: 'stage_3_improve' },
        { title: 'Brief parallel tracks', status: 'done', agent_role: 'Orchestrator' },
        { title: 'Group synth review', status: 'done', agent_role: 'G1 \u00b7 Group Synth', stage_id: 'stage_2_semi_1' },
        { title: 'W2 \u00b7 Styles patch', status: 'done', agent_role: 'W2 \u00b7 Phase Styles' },
        { title: 'W1 \u00b7 Logic patch', status: 'done', agent_role: 'W1 \u00b7 Phase Logic' },
        { title: 'Explicit jury audit', status: 'pending', phase_key: 'stage_3', judge_id: 'judge_design_ext' },
      ],
    };

    const grouped = ui.groupGoalTasksByPhase(snap.tasks, snap, true);
    eq(grouped.grouped, true, '5 distinct phases must enable grouping');
    deq(Array.from(grouped.phases.map((p) => p.key)), ['prep', 'builders', 'groups', 'champion', 'jury'], 'must keep canonical order');
    deq(Array.from(grouped.phases.map((p) => p.label)), ['Prep', 'Builders', 'Groups', 'Champion', 'Jury'], 'must use canonical labels');
    deq(Array.from(grouped.phases.map((p) => `${p.done}/${p.total}`)), ['1/1', '2/2', '1/1', '0/1', '0/2'], 'must compute tabular counts');
    deq(Array.from(grouped.phases.map((p) => p.isDone)), [true, true, true, false, false], 'must set isDone only when complete');

    // Improver must classify under champion, never jury (v37 rule)
    eq(ui.classifyTaskPhase({ title: 'Polish', stage_id: 'stage_3_improve', agent_role: 'Champion Improver' }), 'champion');

    hooks.state.tasksOpen = true;
    hooks.state.snap = snap;
    hooks.renderGoalCard(snap);
    const html = nodes.get('goalCard').innerHTML;
    ok(html.includes('<ul class="tasks-list">'), 'must preserve ul.tasks-list');
    eq((html.match(/class="task-phase-head/g) || []).length, 5, 'must render 5 phase mini-headers');
    ok(html.includes('<li class="task-phase-head is-done" role="presentation" data-phase="builders"><span class="task-phase-title">Builders</span><span class="task-phase-count tnum">2/2</span></li>'));
    ok(html.includes('<li class="task-phase-head" role="presentation" data-phase="champion"><span class="task-phase-title">Champion</span><span class="task-phase-count tnum">0/1</span></li>'));
    // Every direct child of <ul class="tasks-list"> must be an <li>
    const ulMatch = html.match(/<ul class="tasks-list">([\s\S]*?)<\/ul>/);
    ok(ulMatch, 'must render closing ul.tasks-list');
    const strippedLis = ulMatch[1].replace(/<li\b[\s\S]*?<\/li>/g, '').trim();
    eq(strippedLis, '', 'ul.tasks-list must contain only <li> direct children');
  });

  it('(b) falls back to a flat list with zero phase headers on single-phase and 1-task runs', () => {
    const { ui, hooks, nodes } = loadGoalCardHarness();
    const oneTaskSnap = {
      status: 'running',
      goal_card: { title: 'Quick fix', subtitle: 'Single step', is_pending: false },
      agents: [],
      tasks: [{ title: 'Update copy', status: 'in_progress', agent_role: 'Lead' }],
    };
    const oneRes = ui.groupGoalTasksByPhase(oneTaskSnap.tasks, oneTaskSnap, true);
    eq(oneRes.grouped, false, '1-task run must stay ungrouped');
    hooks.state.tasksOpen = true;
    hooks.renderGoalCard(oneTaskSnap);
    eq(nodes.get('goalCard').innerHTML.includes('task-phase-head'), false, '1-task run must render zero phase headers');

    const singlePhaseSnap = {
      status: 'done',
      goal_card: { title: 'Prep-only run', subtitle: 'Two prep tasks', is_pending: false },
      agents: [],
      tasks: [
        { title: 'Inspect brief', status: 'done', agent_role: 'Director' },
        { title: 'Plan edits', status: 'done', agent_role: 'Architect' },
      ],
    };
    const singleRes = ui.groupGoalTasksByPhase(singlePhaseSnap.tasks, singlePhaseSnap, false);
    eq(singleRes.grouped, false, 'single-phase run must stay ungrouped');
    eq(singleRes.phases.length, 1);
    hooks.renderGoalCard(singlePhaseSnap);
    const html = nodes.get('goalCard').innerHTML;
    eq(html.includes('task-phase-head'), false, 'single-phase run must render zero phase headers');
    eq((html.match(/class="task-item task-row/g) || []).length, 2, 'single-phase run must render both task rows');
  });

  it('(c) resolves real agent/judge targets accurately, excludes planned/ambiguous entries, and guards non-numeric data-click-judge IDs', () => {
    const { ui, hooks, nodes, fireClick } = loadGoalCardHarness();
    const baseSnap = {
      status: 'running',
      goal_card: { title: 'Mascot targets', subtitle: 'Jump verification', is_pending: false },
      agents: [
        { id: 'w1_real', role: 'W1 \u00b7 UI Designer', raw_stage: 'stage_2_compete', status: 'running' },
        { id: 'w2_plan', role: 'W2 \u00b7 Planned Builder', raw_stage: 'stage_2_compete', is_planned: true, status: 'pending' },
      ],
      jury: {
        judges: [
          { id: 'judge_design_1', role: 'Design & Skills Judge' },
          { id: 'judge_planned_1', role: 'Devil\'s Advocate', is_planned: true },
        ],
      },
      verdicts: [
        { id: 'judge_design_1', judge: 'Design & Skills Judge', score: 94 },
      ],
      tasks: [
        { title: 'Polish layout', status: 'in_progress', agent_role: 'UI Design' },
        { title: 'W1 \u00b7 Card check', status: 'done', agent_role: 'Builder' },
        { title: 'Waiting track', status: 'pending', agent_role: 'W2 \u00b7 Planned Builder' },
        { title: 'Design audit', status: 'pending', agent_role: 'Design Judge' },
        { title: 'Devil check', status: 'pending', agent_role: 'Devil\'s Advocate' },
        { title: 'Solo step', status: 'done', agent_role: 'Agent' },
      ],
    };

    // UI Design must NOT falsely match Design & Skills Judge
    const uiTarget = ui.resolveTaskAgentTarget(baseSnap.tasks[0], baseSnap);
    ok(uiTarget && uiTarget.attr === 'data-click-agent' && uiTarget.id === 'w1_real', 'UI Design must match W1 UI Designer, never Design Judge');

    // Track prefix V/W matching
    const w1Target = ui.resolveTaskAgentTarget(baseSnap.tasks[1], baseSnap);
    ok(w1Target && w1Target.attr === 'data-click-agent' && w1Target.id === 'w1_real', 'W1 title prefix must match w1_real');

    // Planned agent and planned judge excluded
    eq(ui.resolveTaskAgentTarget(baseSnap.tasks[2], baseSnap), null, 'planned agent must resolve to null');
    eq(ui.resolveTaskAgentTarget(baseSnap.tasks[4], baseSnap), null, 'planned judge must resolve to null');
    eq(ui.resolveTaskAgentTarget(baseSnap.tasks[5], baseSnap), null, 'generic solo role must resolve to null');

    // Real judge from snap.jury.judges resolves to data-click-judge
    const jTarget = ui.resolveTaskAgentTarget(baseSnap.tasks[3], baseSnap);
    ok(jTarget && jTarget.attr === 'data-click-judge' && jTarget.id === 'judge_design_1', 'Design Judge must resolve to snap.jury.judges string ID');

    hooks.state.tasksOpen = true;
    hooks.state.snap = baseSnap;
    hooks.renderGoalCard(baseSnap);
    const html = nodes.get('goalCard').innerHTML;
    ok(
      html.includes('<button type="button" class="task-mascot task-mascot-btn" data-click-agent="w1_real" aria-label="Open W1 \u00b7 UI Designer chat" title="W1 \u00b7 UI Designer - Open chat"'),
      'real agent must render accessible task-mascot-btn button with open chat title'
    );
    ok(html.includes('<span class="task-agent-tag">UI Designer</span>'), 'button must include .task-agent-tag');
    ok(html.includes('data-click-judge="judge_design_1"'), 'real judge must render data-click-judge button');
    ok(html.includes('aria-label="Open Design &amp; Skills Judge in Jury"'), 'judge-only mascot button must announce Jury destination');
    ok(html.includes('<span class="task-mascot" style="background:'), 'unmapped/planned task must fall back to static span');

    // Promoting planned agent to real refreshes lastGoalSig and swaps span to button
    const prevSig = hooks.state.lastGoalSig;
    const promotedSnap = {
      ...baseSnap,
      agents: baseSnap.agents.map((a) => (a.id === 'w2_plan' ? { ...a, is_planned: false } : a)),
    };
    hooks.state.snap = promotedSnap;
    hooks.renderGoalCard(promotedSnap);
    neq(hooks.state.lastGoalSig, prevSig, 'promoting planned agent must invalidate state.lastGoalSig');
    ok(nodes.get('goalCard').innerHTML.includes('data-click-agent="w2_plan"'), 'promoted agent must become clickable button');

    // Non-numeric data-click-judge click must NOT write NaN into openJudgeIdx
    hooks.state.openJudgeIdx = null;
    fireClick({ 'data-click-judge': 'judge_design_1' });
    eq(Number.isNaN(hooks.state.openJudgeIdx), false, 'string judge ID must never set openJudgeIdx to NaN');
    eq(hooks.state.openJudgeIdx, 0, 'matching verdict id must select verdict index 0');
    eq(hooks.state.tab, 'jury', 'non-agent judge ID must navigate to jury tab');
  });

  it('(d) enforces responsive .task-agent-tag visibility, hover/focus/reduced-motion CSS invariants, and compiled bundle parity', () => {
    const css = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bun = readFileSync(bundleHtmlPath, 'utf8');
    const bunCss = (bun.match(/<style>([\s\S]*?)<\/style>/i) || ['', ''])[1];

    for (const [label, sheet] of [['ui/styles.css', css], ['ui/foxswarm.html', bunCss]]) {
      // Base .task-agent-tag strictly hidden below 700px
      ok(hasCssRule(sheet, /\.task-agent-tag\b/, [/display\s*:\s*none\b/]), `${label} .task-agent-tag must default to display: none`);
      ok(/\.task-phase-head\.is-done\s+\.task-phase-count\s*\{[^}]*color\s*:\s*var\(--ok-text\)/s.test(sheet), `${label} done phase count must use --ok-text`);
      ok(/\.task-mascot-btn:focus-visible\s*\{[^}]*outline\s*:/s.test(sheet), `${label} .task-mascot-btn must declare :focus-visible outline`);
      ok(/\.tasks-collapse-inner\s*\{[^}]*margin-inline\s*:\s*-4px;[^}]*padding-inline\s*:\s*4px;/s.test(sheet), `${label} .tasks-collapse-inner must provide 4px focus gutter`);
      eq(/transition\s*:\s*all\b/i.test(sheet), false, `${label} must have 0 transition: all`);

      // @media (min-width: 700px) reveals .task-agent-tag and switches .task-item grid to auto
      const wideRe = /@media\s*\(\s*min-width\s*:\s*700px\s*\)\s*\{/gi;
      const wideBodies = [];
      for (let m; (m = wideRe.exec(sheet)); ) {
        const ob = m.index + m[0].length - 1;
        const end = scanCssBalanced(sheet, ob);
        if (end > ob) wideBodies.push(sheet.slice(ob + 1, end - 1));
      }
      const wideJoined = wideBodies.join('\n');
      ok(wideJoined.includes('display: inline-block'), `${label} @media (min-width: 700px) must show .task-agent-tag as inline-block`);
      ok(wideJoined.includes('grid-template-columns: 18px minmax(0, 1fr) auto'), `${label} @media (min-width: 700px) must widen .task-item mascot track`);

      // Hover rules for .task-mascot-btn must live strictly inside @media (hover: hover)
      const hoverRe = /@media\s*\(\s*hover\s*:\s*hover\s*\)\s*\{/gi;
      const hoverBodies = [];
      let strippedHover = sheet;
      for (let m; (m = hoverRe.exec(sheet)); ) {
        const ob = m.index + m[0].length - 1;
        const end = scanCssBalanced(sheet, ob);
        if (end > ob) {
          hoverBodies.push(sheet.slice(ob + 1, end - 1));
          strippedHover = strippedHover.slice(0, m.index) + ' '.repeat(end - m.index) + strippedHover.slice(end);
        }
      }
      ok(hoverBodies.join('\n').includes('.task-mascot-btn:hover'), `${label} must wrap .task-mascot-btn:hover inside @media (hover: hover)`);
      eq(strippedHover.includes('.task-mascot-btn:hover'), false, `${label} must not leak .task-mascot-btn:hover outside @media (hover: hover)`);

      // Reduced motion disables transitions and hover/active transforms
      const rmRe = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/gi;
      const rmBodies = [];
      for (let m; (m = rmRe.exec(sheet)); ) {
        const ob = m.index + m[0].length - 1;
        const end = scanCssBalanced(sheet, ob);
        if (end > ob) rmBodies.push(sheet.slice(ob + 1, end - 1));
      }
      const rmJoined = rmBodies.join('\n');
      ok(rmJoined.includes('.task-phase-count') && rmJoined.includes('.task-mascot-btn'), `${label} prefers-reduced-motion must include .task-phase-count and .task-mascot-btn`);
    }

    for (const tok of ['classifyTaskPhase', 'resolveTaskAgentTarget', 'groupGoalTasksByPhase', 'task-phase-head', 'task-mascot-btn', 'task-agent-tag']) {
      ok(appJs.includes(tok) && bun.includes(tok), `ui/app.js & bundle missing "${tok}"`);
    }
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'bundle must stay < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23, 'bundle must embed 23 WebP sprites');
    eq((bun.match(/data:video\/webm/g) || []).length, 0, 'bundle must embed 0 WebM payloads');
  });

  it('(e) keeps solo Orchestrator update_steps checklists flat in exact 1-2-3-4 DOM order even with French/English tournament keywords while preserving multi-phase tournament grouping', () => {
    const { ui, hooks, nodes } = loadGoalCardHarness();
    const extractTitles = (html) =>
      Array.from(html.matchAll(/<div class="task-title">([\s\S]*?)<\/div>/g)).map((m) => m[1]);

    // 1. Live solo conversation via real backend_core.mjs update_steps parsing (no prior tournament)
    const soloConv = 'f4100001-1111-4222-8333-444455550001';
    const soloTitles = [
      'Analyser le bug de groupement GOAL',
      'Corriger groupGoalTasksByPhase dans ui/app.js',
      'Mettre a jour la PR #35, verifier la CI et fusionner la PR #35',
      'Verifier le rendu final avec le Jury et livrer',
    ];
    const nowMs = Date.now();
    const mkIso = (offsetSec) => new Date(nowMs - 30000 + offsetSec * 1000).toISOString();
    writeTranscript(soloConv, [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: mkIso(1),
        content: '<USER_REQUEST>Corriger le groupement GOAL solo</USER_REQUEST>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: mkIso(3),
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: soloTitles[0], status: 'done' },
                { title: soloTitles[1], status: 'done' },
                { title: soloTitles[2], status: 'in_progress' },
                { title: soloTitles[3], status: 'pending' },
              ]),
            },
          },
        ],
      },
    ]);
    const soloSnap = core.buildLiveConversationSnapshot(soloConv);
    ok(soloSnap && soloSnap.tasks.length === 4, 'solo snapshot must expose all 4 sequential steps');
    const soloGrouped = ui.groupGoalTasksByPhase(soloSnap.tasks, soloSnap, true);
    eq(soloGrouped.grouped, false, 'solo Orchestrator update_steps checklist must never split into phases');
    deq(
      Array.from(soloGrouped.items.map((it) => it.task.title)),
      soloTitles,
      'solo checklist items must preserve exact 1-2-3-4 order'
    );
    hooks.state.tasksOpen = true;
    hooks.state.snap = soloSnap;
    hooks.state.lastGoalSig = '';
    hooks.renderGoalCard(soloSnap);
    const soloHtml = nodes.get('goalCard').innerHTML;
    eq(soloHtml.includes('task-phase-head'), false, 'solo Orchestrator GOAL card must render zero .task-phase-head headers');
    eq(soloHtml.includes('goal-phase-hdr'), false, 'solo Orchestrator GOAL card must render zero .goal-phase-hdr headers');
    deq(extractTitles(soloHtml), soloTitles, 'solo Orchestrator GOAL card must render exact 1-2-3-4 DOM order');

    // 2. Overlaid solo follow-up on a finished tournament (is_solo_turn === true with historical agents)
    const ovConv = 'f4100001-1111-4222-8333-444455550002';
    const priorRunId = '20261219_170000_goal_solo_prior_tourney';
    const priorRunDir = join(fakeRunsDir, priorRunId);
    mkdirSync(priorRunDir, { recursive: true });
    writeFileSync(
      join(priorRunDir, 'live_events.jsonl'),
      [
        { ts: mkIso(-60), type: 'run_started', data: { parent_conversation_id: ovConv, raw_task: 'Prior tournament', active_studios: ['code_strategy'] } },
        { ts: mkIso(-50), type: 'agent_started', data: { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' } },
        { ts: mkIso(-40), type: 'agent_finished', data: { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true } },
        { ts: mkIso(-30), type: 'round_judged', data: { round: 1, min_score: 96, avg_score: 96, verdicts: [{ judge: 'R1 \u00b7 Tech', score: 96, blocking_issues: [] }] } },
        { ts: mkIso(-20), type: 'run_finished', data: { best_min_score: 96 } },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
    const ovTitles = [
      'Prepare build and review brief',
      'Run local checks before merge',
      'Mettre a jour la PR #35, verifier la CI et fusionner',
      'Check Jury audit notes and wrap up',
    ];
    writeTranscript(ovConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: mkIso(10), content: '<USER_REQUEST>Quick solo follow-up</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: mkIso(12),
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: ovTitles[0], status: 'done' },
                { title: ovTitles[1], status: 'done' },
                { title: ovTitles[2], status: 'in_progress' },
                { title: ovTitles[3], status: 'pending' },
              ]),
            },
          },
        ],
      },
    ]);
    const ovSnap = core.getRunSnapshot(`chat_${ovConv}`);
    ok(ovSnap && ovSnap.tasks.length === 4, 'overlaid solo snapshot must expose all 4 steps');
    eq(ovSnap.is_solo_turn, true, 'overlaid solo follow-up must set is_solo_turn = true');
    const ovGrouped = ui.groupGoalTasksByPhase(ovSnap.tasks, ovSnap, true);
    eq(ovGrouped.grouped, false, 'is_solo_turn checklist must stay flat even when prior tournament agents exist');
    hooks.state.snap = ovSnap;
    hooks.state.lastGoalSig = '';
    hooks.renderGoalCard(ovSnap);
    const ovHtml = nodes.get('goalCard').innerHTML;
    eq(ovHtml.includes('task-phase-head'), false, 'is_solo_turn GOAL card must render zero phase headers');
    deq(extractTitles(ovHtml), ovTitles, 'is_solo_turn GOAL card must preserve exact 1-2-3-4 DOM order');

    // 3. Direct boundary checks: step_* IDs without roles, Directeur/Orchestrator roles without step_* IDs, and coordinator-only agents
    const stepIdOnlyTasks = [
      { id: 'step_0', title: 'Inspect build config', status: 'done' },
      { id: 'step_1', title: 'Review diff carefully', status: 'done' },
      { id: 'step_2', title: 'Merge and fusionner la PR #35', status: 'in_progress' },
      { id: 'step_3', title: 'Confirm Jury sign-off', status: 'pending' },
    ];
    const stepIdRes = ui.groupGoalTasksByPhase(stepIdOnlyTasks, { status: 'running', agents: [] }, true);
    eq(stepIdRes.grouped, false, 'step_* checklist with no specialist roles must stay flat');
    deq(Array.from(stepIdRes.items.map((it) => it.task.title)), stepIdOnlyTasks.map((t) => t.title));

    const roleOnlyTasks = [
      { title: 'Plan build steps', status: 'done', agent_role: 'Orchestrator' },
      { title: 'Review test logs', status: 'done', agent_role: 'Directeur' },
      { title: 'Fusionner la PR #35', status: 'in_progress', agent_role: 'Orchestrator' },
      { title: 'Verify Jury checklist', status: 'pending', agent_role: 'Directeur' },
    ];
    const roleOnlyRes = ui.groupGoalTasksByPhase(roleOnlyTasks, { status: 'running', agents: [] }, true);
    eq(roleOnlyRes.grouped, false, 'Orchestrator/Directeur-only checklist without step_* IDs must stay flat');
    deq(Array.from(roleOnlyRes.items.map((it) => it.task.title)), roleOnlyTasks.map((t) => t.title));

    const coordOnlySnap = {
      status: 'running',
      agents: [{ id: 'live_lead', role: 'Orchestrator', raw_stage: 'coordinator', status: 'running' }],
    };
    const blankRoleTasks = [
      { title: 'Inspect files', status: 'done' },
      { title: 'Fusionner la PR #35', status: 'in_progress' },
      { title: 'Jury verification', status: 'pending' },
    ];
    const coordOnlyRes = ui.groupGoalTasksByPhase(blankRoleTasks, coordOnlySnap, true);
    eq(coordOnlyRes.grouped, false, 'coordinator-only snapshot with plain tasks must stay flat');
    deq(Array.from(coordOnlyRes.items.map((it) => it.task.title)), blankRoleTasks.map((t) => t.title));

    // 4. Real multi-agent tournament run keeps canonical PREP / BUILDERS / CHAMPION / JURY headers 100% intact
    const tourneySnap = {
      status: 'running',
      is_solo_turn: false,
      goal_card: { title: 'Tournament Build', subtitle: 'Multi-agent execution', is_pending: false },
      agents: [
        { id: 'live_lead', role: 'Orchestrator', raw_stage: 'coordinator', status: 'running' },
        { id: 's2_w1', role: 'W1 \u00b7 Core Fix', stage_id: 'stage_2_compete_1', raw_stage: 'stage_2_compete', status: 'done' },
        { id: 's2_synth', role: 'Lead Integrator', stage_id: 'stage_2_synth', raw_stage: 'stage_2_synth', status: 'in_progress' },
        { id: 's3_j1', role: 'Technical & Proof Judge', stage_id: 'stage_3_r1_judge', raw_stage: 'stage_3', status: 'pending' },
      ],
      tasks: [
        { id: 'step_0', title: 'Frame brief', status: 'done', agent_role: 'Orchestrator', mascot_key: 'directeur' },
        { id: 'step_1', title: 'W1 \u00b7 Implement fix', status: 'done', agent_role: 'W1 \u00b7 Core Fix', mascot_key: 'codeur' },
        { id: 'step_2', title: 'Synthesize champion', status: 'in_progress', agent_role: 'Lead Integrator', mascot_key: 'fusionneur' },
        { id: 'step_3', title: 'Audit proof', status: 'pending', agent_role: 'Technical & Proof Judge', mascot_key: 'juge_tech' },
      ],
    };
    const tourneyRes = ui.groupGoalTasksByPhase(tourneySnap.tasks, tourneySnap, true);
    eq(tourneyRes.grouped, true, 'real multi-agent tournament run must remain phase-grouped');
    deq(Array.from(tourneyRes.phases.map((p) => p.key)), ['prep', 'builders', 'champion', 'jury']);
    hooks.state.snap = tourneySnap;
    hooks.state.lastGoalSig = '';
    hooks.renderGoalCard(tourneySnap);
    const tourneyHtml = nodes.get('goalCard').innerHTML;
    eq((tourneyHtml.match(/class="task-phase-head/g) || []).length, 4, 'real multi-agent tournament must render 4 phase headers');

    // 5. Compiled bundle parity check for the solo checklist guard
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bun = readFileSync(bundleHtmlPath, 'utf8');
    ok(appJs.includes('isSoloOrchestratorChecklist') && bun.includes('isSoloOrchestratorChecklist'), 'ui/app.js and ui/foxswarm.html must both contain isSoloOrchestratorChecklist');
  });
});

describe('FoxSwarm Reliability Audit - cache, cancellation, >12MB transcript, Jury, SSE & MCP hygiene', () => {
  const mkTinyPng = () =>
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2XcAAAAASUVORK5CYII=',
      'base64'
    );

  const findFreePortLocal = () =>
    new Promise((resolvePort, rejectPort) => {
      const srv = createNetServer();
      srv.unref();
      srv.on('error', rejectPort);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolvePort(port));
      });
    });

  const httpGetJsonLocal = (url) =>
    new Promise((resolveReq, rejectReq) => {
      const req = httpGet(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolveReq({ status: res.statusCode || 0, headers: res.headers, text, json });
        });
      });
      req.on('error', rejectReq);
      req.setTimeout(5000, () => req.destroy(new Error('HTTP timeout')));
    });

  const stopChildLocal = async (child) => {
    if (!child || child.exitCode !== null || child.killed) return;
    try {
      child.kill();
    } catch {}
    await Promise.race([
      once(child, 'exit').catch(() => {}),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  };

  it('(a) prevents cancelled-run resurrection, enforces exact task-ID cancellation, clears pending GOAL state, and supports live chat fallback', () => {
    const convId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1';
    const baseMs = Date.now() - 60000;
    const isoAt = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

    // 1. Cancelled tournament MUST NOT resurrect on later USER_INPUT or later run_workflow
    const run1Id = '20261219_150001_cancel_no_resurrect_a1';
    writeTranscript(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Build widget</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(5),
        tool_calls: [{ name: 'run_workflow', args: { ScriptPath: '"foxswarm/run.py"', Description: `"${run1Id}"` } }],
      },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(6), status: 'DONE', content: `Background workflow started: ${convId}/task-1` },
      { step_index: 4, type: 'GOAL_CANCELLED', created_at: isoAt(20), status: 'CANCELLED', content: 'Cancelled by user' },
      { step_index: 5, type: 'USER_INPUT', created_at: isoAt(35), content: '<USER_REQUEST>Now do something else</USER_REQUEST>' },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(36),
        tool_calls: [{ name: 'run_workflow', args: { ScriptPath: '"foxswarm/run.py"', Description: '"second run"' } }],
      },
    ]);

    const resRun1 = core.detectParentTranscriptCancellation(convId, run1Id, baseMs + 5000);
    assert.equal(resRun1.cancelled, true, 'cancelled Run 1 must remain cancelled after later USER_INPUT and run_workflow');

    // 2. Rapid cancel -> relaunch of a NEWER Run 2 starting after cancelMs MUST clear pre-run cancellation
    const run2Id = '20261219_150036_relaunch_clean_a2';
    const resRun2 = core.detectParentTranscriptCancellation(convId, run2Id, baseMs + 36000);
    assert.equal(resRun2.cancelled, false, 'newer Run 2 launched after prior cancel must not inherit stale cancel');

    // 3. Exact task-ID matching & single-task kill immunity (task-10 must NOT cancel task-1 or live chat)
    const taskConvId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa2';
    const taskSteps = [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Run workflow</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(2),
        tool_calls: [{ name: 'run_workflow', args: { ScriptPath: '"foxswarm/run.py"', Description: '"task exact check"' } }],
      },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(3), status: 'DONE', content: `Started ${taskConvId}/task-1` },
      {
        step_index: 4,
        type: 'SYSTEM_MESSAGE',
        created_at: isoAt(8),
        status: 'CANCELLED',
        content: `Task id "${taskConvId}/task-10" was cancelled with result:\nStopped.`,
      },
      {
        step_index: 5,
        type: 'GENERIC',
        created_at: isoAt(9),
        status: 'CANCELLED',
        content: `Task "${taskConvId}/task-10" cancelled.`,
      },
    ];
    writeTranscript(taskConvId, taskSteps);

    const exactCheckNo = core.detectParentTranscriptCancellation(taskConvId, '20261219_150002_exact_tid', baseMs + 2000);
    assert.equal(exactCheckNo.cancelled, false, 'cancelling task-10 must not cancel tracked task-1');

    const liveTelem = core.extractLiveTranscriptTelemetry(taskSteps, { convId: taskConvId, isRunning: true });
    assert.equal(liveTelem.isCancelled, false, 'single-task kill with status CANCELLED must not cancel whole live conversation');

    // Now kill exact task-1 -> MUST cancel tracked workflow
    writeTranscript(taskConvId, [
      ...taskSteps,
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        created_at: isoAt(12),
        status: 'CANCELLED',
        content: `Task id "${taskConvId}/task-1" was cancelled with result:\nStopped.`,
      },
    ]);
    const exactCheckYes = core.detectParentTranscriptCancellation(taskConvId, '20261219_150002_exact_tid', baseMs + 2000);
    assert.equal(exactCheckYes.cancelled, true, 'cancelling exact tracked task-1 must cancel the workflow');

    // 4. applyCancelledStateToSnapshot clears goal_card.is_pending and rewrites In progress subtitle
    const cancelRunId = '20261219_150010_goal_pending_cancel_a3';
    const cancelConvId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa3';
    const cancelRunDir = join(fakeRunsDir, cancelRunId);
    mkdirSync(cancelRunDir, { recursive: true });
    writeFileSync(
      join(cancelRunDir, 'arena_state.json'),
      JSON.stringify({
        run_id: cancelRunId,
        parent_conversation_id: cancelConvId,
        raw_task: 'Can you help me build a fast dashboard?',
        created_at: isoAt(10),
        updated_at: isoAt(15),
        status: 'running',
      }),
      'utf8'
    );
    writeFileSync(
      join(cancelRunDir, 'live_events.jsonl'),
      `${JSON.stringify({ ts: isoAt(10), type: 'run_started', data: { task: 'Can you help me build a fast dashboard?' } })}\n`,
      'utf8'
    );
    writeTranscript(cancelConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(8), content: '<USER_REQUEST>Can you help me build a fast dashboard?</USER_REQUEST>' },
      { step_index: 2, type: 'GOAL_CANCELLED', created_at: isoAt(18), status: 'CANCELLED', content: 'Stopped' },
    ]);
    const cancelledSnap = core.getRunSnapshot(cancelRunId);
    assert.ok(cancelledSnap, 'cancelled run snapshot must resolve');
    assert.equal(cancelledSnap.status, 'cancelled');
    assert.equal(cancelledSnap.goal_card.is_pending, false, 'cancelled run must clear goal_card.is_pending');
    assert.ok(!/In progress$/i.test(String(cancelledSnap.goal_card.subtitle || '')), 'cancelled subtitle must not end with In progress');

    // 5. Fallback subagent task status without turnStartedAtIso maps paused/cancelled to pending (not done) + live_ chat fallback
    const pausedParentCid = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa4';
    const pausedChildCid = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa5';
    writeTranscript(pausedChildCid, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(1), content: 'Inspect module' },
      { step_index: 2, type: 'GOAL_CANCELLED', created_at: isoAt(4), status: 'CANCELLED', content: 'Stopped' },
    ]);
    writeTranscript(pausedParentCid, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(1),
        model: 'Gemini 4',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Audit Worker"', TypeName: '"research"', Prompt: '"Inspect module"' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: isoAt(2),
        status: 'DONE',
        content: `Created the following subagent: {"conversationId":"${pausedChildCid}"}`,
      },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: isoAt(10), content: 'Paused before completion.' },
    ]);
    const liveSnap = core.buildLiveConversationSnapshot(pausedParentCid);
    assert.ok(liveSnap, 'live snapshot without USER_INPUT must still build');
    const subTask = (liveSnap.tasks || []).find((t) => String(t.agent_role || '').includes('Audit Worker'));
    assert.ok(subTask, 'fallback subagent task must be present');
    assert.equal(subTask.status, 'pending', 'paused/cancelled fallback subagent task must map to pending, not done');

    const liveChat = core.getAgentChat(`live_${pausedParentCid}`, '', '');
    assert.ok(Array.isArray(liveChat?.events) && liveChat.events.length > 0, 'getAgentChat(live_<convId>, "", "") must load live transcript');
  });

  it('(b) validates cache freshness, >4.2MB step0 recovery, legacy run isolation, immediate pending subagent link & finished-run cache stability', () => {
    const baseMs = Date.now() - 40000;
    const isoAt = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

    // 1. ui_prefs cache resets cleanly when file is deleted
    core.setUiPrefs({ hideInactive: true, graphView: 'network' });
    assert.equal(core.getUiPrefs().hideInactive, true);
    rmSync(fakePrefsFile, { force: true });
    const afterDelete = core.getUiPrefs();
    assert.equal(afterDelete.hideInactive, false, 'deleting ui_prefs.json must reset cached prefs to defaults');
    assert.equal(afterDelete.graphView, 'steps');

    // 2. Small transcript cache hits on repeat read, reflects immediate same-ms update, and stays separate from >256KB incremental cache
    const smallConvId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb1';
    const smallPath = join(fakeBrainDir, smallConvId, '.system_generated', 'logs', 'transcript.jsonl');
    writeTranscript(smallConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Initial small prompt</USER_REQUEST>' },
    ]);
    const r1 = core.readTranscriptStepsIncremental(smallPath);
    const r2 = core.readTranscriptStepsIncremental(smallPath);
    assert.equal(r1.parsedSteps.length, 1);
    assert.equal(r2.mode, 'hit', 'repeat read of unchanged small transcript must hit internal small cache');
    assert.equal(core.getTranscriptIncrementalCacheEntry(smallPath), null, 'small transcript must not pollute >256KB incremental cache');

    const prevMtime = statSync(smallPath).mtime;
    writeTranscript(smallConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Mutated small prompt</USER_REQUEST>' },
    ]);
    utimesSync(smallPath, prevMtime, prevMtime);
    const r3 = core.readTranscriptStepsIncremental(smallPath);
    assert.ok(String(r3.parsedSteps[0]?.content || '').includes('Mutated small prompt'), 'same-size same-mtime recent update must invalidate small cache via content hash');

    // 3. >4.2MB truncated transcript with >8KB line 0 preserves started_at and goal_card.title
    const bigConvId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb2';
    const bigDir = join(fakeBrainDir, bigConvId, '.system_generated', 'logs');
    mkdirSync(bigDir, { recursive: true });
    const bigPath = join(bigDir, 'transcript.jsonl');
    const startedIso = '2026-12-19T10:00:00.000Z';
    const step0 = JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: startedIso,
      extra_context: 'x'.repeat(9000),
      content: '<USER_REQUEST>Huge transcript goal preserved past 6KB</USER_REQUEST>',
    });
    const fillerLine = `${JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      created_at: isoAt(5),
      status: 'DONE',
      content: 'y'.repeat(16384),
    })}\n`;
    const tailStep = JSON.stringify({
      step_index: 999,
      type: 'PLANNER_RESPONSE',
      created_at: isoAt(30),
      model: 'Gemini 4',
      content: 'Finished auditing huge transcript.',
    });
    writeFileSync(bigPath, `${step0}\n${fillerLine.repeat(270)}${tailStep}\n`, 'utf8');
    assert.ok(statSync(bigPath).size > 4.2 * 1024 * 1024, 'fixture must exceed 4MB cap');

    const bigSnap = core.buildLiveConversationSnapshot(bigConvId);
    assert.ok(bigSnap, 'huge truncated transcript snapshot must build');
    assert.equal(bigSnap.agents[0]?.started_at, startedIso, 'step0 lead started_at must survive >8KB line 0 on >4MB transcript');
    assert.equal(bigSnap.live_bar?.started_at, startedIso, 'step0 live_bar started_at must survive >8KB line 0 on >4MB transcript');
    assert.ok(String(bigSnap.goal_card?.title || '').includes('Huge transcript goal preserved'), 'step0 title must survive >8KB line 0');

    // 4. Modern v5.8+ runs never leak across conversations + newly added legacy run is discovered without stale parent cache
    const parentA = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb3';
    const parentB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb4';
    const modernRunId = '20261219_151000_modern_owned_a_b3';
    const modernDir = join(fakeRunsDir, modernRunId);
    mkdirSync(modernDir, { recursive: true });
    writeFileSync(
      join(modernDir, 'arena_state.json'),
      JSON.stringify({ run_id: modernRunId, parent_conversation_id: parentA, status: 'done', created_at: isoAt(5), updated_at: isoAt(10) }),
      'utf8'
    );
    writeTranscript(parentB, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Unrelated chat B</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(2),
        tool_calls: [{ name: 'run_workflow', args: { ScriptPath: '"foxswarm/run.py"', Description: '"legacy match task"' } }],
      },
    ]);
    const scopedB1 = core.resolveRunsForConversation(parentB);
    assert.equal(scopedB1.some((r) => r.run_id === modernRunId), false, 'v5.8+ run owned by parentA must never leak to parentB');

    // Now add a legacy run (no parent_conversation_id) matching parentB's launch timestamp without touching parentB's transcript
    const legacyRunId = '20261219_151002_legacy_match_b4';
    const legacyDir = join(fakeRunsDir, legacyRunId);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, 'arena_state.json'),
      JSON.stringify({ run_id: legacyRunId, task: 'legacy match task', status: 'done', created_at: isoAt(5), updated_at: isoAt(9) }),
      'utf8'
    );
    const scopedB2 = core.resolveRunsForConversation(parentB);
    assert.equal(scopedB2.some((r) => r.run_id === legacyRunId), true, 'new legacy run must be discovered even when parent transcript statKey is unchanged');

    // 5. Pending brain dir links immediately within 4s cache window + invalidates run ETag + finished run stays cached across parent churn
    const linkParentCid = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb5';
    const linkSubCid = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb6';
    const linkRunId = '20261219_152000_pending_link_b5';
    const linkRunDir = join(fakeRunsDir, linkRunId);
    mkdirSync(linkRunDir, { recursive: true });
    mkdirSync(join(fakeBrainDir, linkSubCid), { recursive: true }); // empty dir before transcript.jsonl exists
    writeTranscript(linkParentCid, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Link subagent test</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: isoAt(1), model: 'Gemini 4', content: 'Launched tournament.' },
    ]);
    writeFileSync(
      join(linkRunDir, 'arena_state.json'),
      JSON.stringify({ run_id: linkRunId, parent_conversation_id: linkParentCid, task: 'Link subagent test', status: 'running', created_at: isoAt(1), updated_at: isoAt(2) }),
      'utf8'
    );
    writeFileSync(
      join(linkRunDir, 'live_events.jsonl'),
      `${JSON.stringify({ ts: isoAt(2), type: 'agent_started', data: { agent_key: 'worker_1', role: 'Builder', stage_id: 's2_tournoi' } })}\n`,
      'utf8'
    );

    const beforeLink = core.getRunSnapshot(linkRunId);
    assert.ok(beforeLink);
    const wBefore = beforeLink.agents.find((a) => a.id === 'worker_1');
    assert.equal(wBefore?.conversation_id || null, null);

    // Immediately create subagent transcript inside previously empty dir (within 4000ms cache TTL)
    writeTranscript(linkSubCid, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(3), content: `[ARENA_TAG run=${linkRunId} agent=worker_1] Build now` },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: isoAt(4), model: 'Gemini 4', content: 'Building.' },
    ]);
    const afterLink = core.getRunSnapshot(linkRunId);
    const wAfter = afterLink.agents.find((a) => a.id === 'worker_1');
    assert.equal(wAfter?.conversation_id, linkSubCid, 'pending brain dir must link immediately without waiting for 4s brain index TTL');
    assert.notEqual(afterLink.etag, beforeLink.etag, 'linking agent conversation_id must invalidate snapshot ETag');

    // Mark run finished, warm cache, churn parent transcript -> finished snapshot ETag remains stable
    appendFileSync(
      join(linkRunDir, 'live_events.jsonl'),
      `${JSON.stringify({ ts: isoAt(12), type: 'run_finished', data: { best_score: 94 } })}\n`,
      'utf8'
    );
    const doneSnap1 = core.getRunSnapshot(linkRunId);
    assert.equal(doneSnap1.status, 'done');
    writeTranscript(linkParentCid, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Link subagent test</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: isoAt(12), content: 'All done, parent transcript updated right as run finished.' },
    ]);
    const doneSnap2 = core.getRunSnapshot(linkRunId);
    assert.equal(doneSnap2.status, 'done');
    assert.equal(doneSnap2.etag, doneSnap1.etag, 'finished run snapshot must stay cached and stable across unrelated parent transcript churn');
  });

  it('(c) prioritizes latest final_render_ready primary (including relative paths & files[]) and preserves Jury notes JSONL without trailing newline', () => {
    const runId = '20261219_153000_jury_render_notes_c1';
    const runDir = join(fakeRunsDir, runId);
    const rendersDir = join(runDir, 'renders');
    mkdirSync(rendersDir, { recursive: true });
    const r1File = join(rendersDir, 'final_hero_r1.png');
    const r2File = join(rendersDir, 'screen_r2.png');
    const r2Extra = join(rendersDir, 'extra_r2.png');
    writeFileSync(r1File, mkTinyPng());
    writeFileSync(r2File, mkTinyPng());
    writeFileSync(r2Extra, mkTinyPng());

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(runDir, 'arena_state.json'),
      JSON.stringify({ run_id: runId, task: 'Visual redesign', status: 'running', created_at: nowIso, updated_at: nowIso }),
      'utf8'
    );
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts: nowIso, type: 'run_started', data: { task: 'Visual redesign' } },
        { ts: nowIso, type: 'final_render_ready', data: { primary: r1File, items: [r1File] } },
        { ts: nowIso, type: 'final_render_ready', data: { primary: 'renders/screen_r2.png', files: ['renders/extra_r2.png'] } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Visual Judge' } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const snap = core.getRunSnapshot(runId);
    assert.ok(snap?.final_render?.primary, 'final_render primary must be built');
    assert.equal(snap.final_render.primary.name, 'screen_r2.png', 'latest Round 2 explicit primary must beat stale Round 1 final_hero_r1.png');
    assert.ok(
      (snap.artifacts || []).some((a) => a.filename === 'extra_r2.png'),
      'collectRunArtifacts must extract entries from final_render_ready d.files'
    );

    // Pre-existing jury_notes.jsonl WITHOUT trailing newline -> addJuryNote must not merge two JSON lines
    const notesPath = join(runDir, 'jury_notes.jsonl');
    const preExisting = JSON.stringify({
      id: 'jn_existing_001',
      created_at: nowIso,
      status: 'queued',
      text: 'First pre-existing note without trailing newline',
      timecode: null,
      attachments: [],
    });
    writeFileSync(notesPath, preExisting, 'utf8'); // deliberately NO trailing \n

    const addRes = core.addJuryNote(runId, { text: 'Second note appended safely' });
    assert.equal(addRes.ok, true, 'addJuryNote must succeed');
    assert.equal(addRes.jury_notes.length, 2, 'both pre-existing and newly appended notes must parse cleanly');
    assert.equal(addRes.jury_notes[0].id, 'jn_existing_001');
    assert.equal(addRes.jury_notes[1].text, 'Second note appended safely');

    const delRes = core.deleteJuryNote(runId, addRes.note.id);
    assert.equal(delRes.ok, true, 'deleteJuryNote must succeed and invalidate cache');
    assert.equal(delRes.jury_notes.length, 1);
  });

  it('(d) verifies Sidecar SSE parent watch, /api/prefs SSE broadcast, param trimming, and MCP delta + strict scoping hygiene', async () => {
    const parentConvId = 'dddddddd-4444-4444-8444-ddddddddddd1';
    const otherConvId = 'dddddddd-4444-4444-8444-ddddddddddd2';
    const runId = '20261219_154000_sidecar_mcp_hygiene_d1';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const nowIso = new Date().toISOString();

    writeTranscript(parentConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>SSE and MCP hygiene test</USER_REQUEST>' },
    ]);
    writeTranscript(otherConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Empty isolated chat</USER_REQUEST>' },
    ]);
    writeFileSync(
      join(runDir, 'arena_state.json'),
      JSON.stringify({ run_id: runId, parent_conversation_id: parentConvId, task: 'SSE and MCP hygiene test', status: 'running', created_at: nowIso, updated_at: nowIso }),
      'utf8'
    );
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      `${JSON.stringify({ ts: nowIso, type: 'run_started', data: { task: 'SSE and MCP hygiene test' } })}\n`,
      'utf8'
    );

    const subEnv = {
      ...process.env,
      FOXSWARM_BRAIN_DIR: fakeBrainDir,
      FOXSWARM_RUNS_DIR: fakeRunsDir,
      FOXSWARM_PREFS_FILE: fakePrefsFile,
    };

    // 1. Live Sidecar standalone probe
    const port = await findFreePortLocal();
    const sidecar = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      env: subEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let sseReq = null;
    try {
      const deadline = Date.now() + 8000;
      let healthy = false;
      while (Date.now() < deadline) {
        try {
          const r = await httpGetJsonLocal(`http://127.0.0.1:${port}/api/health`);
          if (r.status === 200 && r.json?.ok) {
            healthy = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(healthy, true, 'standalone sidecar must become healthy');

      // Trimmed runId query param
      const trimmedRes = await httpGetJsonLocal(
        `http://127.0.0.1:${port}/api/run?runId=${encodeURIComponent(`  ${runId}  `)}`
      );
      assert.equal(trimmedRes.status, 200, '/api/run must trim surrounding whitespace from runId');
      assert.equal(trimmedRes.json?.run_id, runId);

      // Connect SSE with ONLY runId (no convId) and assert parent transcript change + /api/prefs both emit update
      const sseEvents = [];
      let sseBuf = '';
      await new Promise((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('SSE ready timeout')), 5000);
        sseReq = httpGet(`http://127.0.0.1:${port}/api/stream?runId=${encodeURIComponent(runId)}`, (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            sseBuf += chunk;
            const frames = sseBuf.split('\n\n');
            sseBuf = frames.pop() || '';
            for (const frame of frames) {
              const evMatch = frame.match(/^event:\s*(.+)$/m);
              const dataMatch = frame.match(/^data:\s*(.+)$/m);
              const evName = evMatch ? evMatch[1].trim() : '';
              let parsedData = null;
              if (dataMatch) {
                try { parsedData = JSON.parse(dataMatch[1]); } catch {}
              }
              if (evName) sseEvents.push({ event: evName, data: parsedData });
              if (evName === 'ping' && parsedData?.ok) {
                clearTimeout(timer);
                resolveReady();
              }
            }
          });
        });
        sseReq.on('error', (err) => {
          clearTimeout(timer);
          rejectReady(err);
        });
      });

      const waitForSseCount = async (predicate, timeoutMs = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (sseEvents.some(predicate)) return true;
          await new Promise((r) => setTimeout(r, 60));
        }
        return false;
      };

      // Trigger POST /api/prefs broadcast with CSRF header (H2 read-only GET /api/prefs contract)
      const prefPostHeaders = {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        Referer: `http://127.0.0.1:${port}/`,
        'Sec-Fetch-Site': 'same-origin',
        'X-FoxSwarm-CSRF': '1',
      };
      const prefRes = await fetch(`http://127.0.0.1:${port}/api/prefs`, {
        method: 'POST',
        headers: prefPostHeaders,
        body: JSON.stringify({ hideInactive: true }),
      });
      assert.equal(prefRes.status, 200);
      const gotPrefsSse = await waitForSseCount((e) => e.event === 'update' && e.data?.reason === 'ui_prefs.json');
      assert.equal(gotPrefsSse, true, 'POST /api/prefs update must broadcast SSE update with reason ui_prefs.json');

      // Append to parent conversation transcript (watched via runId -> parent_conversation_id)
      const beforeParentUpdates = sseEvents.filter((e) => e.event === 'update').length;
      appendFileSync(
        join(fakeBrainDir, parentConvId, '.system_generated', 'logs', 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), content: 'Parent tick' })}\n`,
        'utf8'
      );
      const gotParentSse = await waitForSseCount(
        () => sseEvents.filter((e) => e.event === 'update').length > beforeParentUpdates
      );
      assert.equal(gotParentSse, true, 'SSE connected with ?runId= must auto-watch parent conversation logsDir');

      await fetch(`http://127.0.0.1:${port}/api/prefs`, {
        method: 'POST',
        headers: prefPostHeaders,
        body: JSON.stringify({ hideInactive: false }),
      });
    } finally {
      try { sseReq?.destroy(); } catch {}
      await stopChildLocal(sidecar);
    }

    // 2. Live MCP stdio probe (gated on SDK presence)
    if (hasMcpSdk()) {
      const mcp = spawn(process.execPath, [mcpServerPath], {
        env: subEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const pending = new Map();
      let buf = '';
      let nextId = 1;
      mcp.stdout.setEncoding('utf8');
      mcp.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve, timer } = pending.get(msg.id);
              clearTimeout(timer);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch {}
        }
      });
      const rpc = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`MCP RPC timeout on ${method}`));
          }, 8000);
          pending.set(id, { resolve, timer });
          mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        await rpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'foxswarm-audit-test', version: '1.0.0' },
        });
        mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        // Strict scoping when convId is provided explicitly (parity with Sidecar /api/runs)
        const scopedList = await rpc('tools/call', {
          name: 'foxswarm_list_runs',
          arguments: { convId: otherConvId },
        });
        const scopedPayload = scopedList.result?.structuredContent;
        assert.equal(scopedPayload?.scoped, true, 'foxswarm_list_runs({ convId }) must default to strict scoping');
        assert.equal(scopedPayload?.runs?.length, 0, 'unrelated conversation must not receive runs from another chat');

        // Global list still works when called with {}
        const globalList = await rpc('tools/call', { name: 'foxswarm_list_runs', arguments: {} });
        assert.equal(globalList.result?.structuredContent?.scoped, false);
        assert.ok((globalList.result?.structuredContent?.runs || []).some((r) => r.run_id === runId));

        // Full snapshot -> append event -> sinceEtag compact delta round-trip
        const firstGet = await rpc('tools/call', { name: 'foxswarm_get_run', arguments: { runId } });
        const snap1 = firstGet.result?.structuredContent;
        assert.ok(snap1?.etag, 'initial foxswarm_get_run must return full snapshot with etag');

        appendFileSync(
          join(runDir, 'live_events.jsonl'),
          `${JSON.stringify({ ts: new Date().toISOString(), type: 'agent_started', data: { agent_key: 'w_delta', role: 'Verifier', stage_id: 's2_tournoi' } })}\n`,
          'utf8'
        );
        const deltaGet = await rpc('tools/call', {
          name: 'foxswarm_get_run',
          arguments: { runId, sinceEtag: snap1.etag },
        });
        const deltaPayload = deltaGet.result?.structuredContent;
        assert.equal(deltaPayload?.delta, true, 'foxswarm_get_run with matching sinceEtag must return compact delta');
        const rebuilt = core.applySnapshotDelta(snap1, deltaPayload);
        assert.ok(rebuilt, 'applySnapshotDelta must reconstruct full snapshot cleanly');
        assert.ok((rebuilt.agents || []).some((a) => a.id === 'w_delta'), 'reconstructed delta snapshot must include newly started agent');

        // Invalid runId with traversal + newline must be rejected with single-line summary
        const badGet = await rpc('tools/call', {
          name: 'foxswarm_get_run',
          arguments: { runId: '../../evil\ninjected_line' },
        });
        assert.equal(badGet.result?.isError, true);
        assert.equal(badGet.result?.structuredContent?.error, 'run_not_found');
        const badText = String(badGet.result?.content?.[0]?.text || '');
        assert.equal(badText.includes('\n'), false, 'error summary must be single-line with zero newline injection');
        assert.ok(badText.length < 300, 'error summary must stay under 300 chars');
      } finally {
        await stopChildLocal(mcp);
      }
    }
  });
});

describe('PR #35 Jury micro-finitions regressions', () => {
  const findFreePortMicro = () =>
    new Promise((resolvePort, rejectPort) => {
      const srv = createNetServer();
      srv.unref();
      srv.on('error', rejectPort);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolvePort(port));
      });
    });

  const httpGetJsonMicro = (url) =>
    new Promise((resolveReq, rejectReq) => {
      const req = httpGet(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolveReq({ status: res.statusCode || 0, headers: res.headers, text, json });
        });
      });
      req.on('error', rejectReq);
      req.setTimeout(5000, () => req.destroy(new Error('HTTP timeout')));
    });

  const stopChildMicro = async (child) => {
    if (!child || child.exitCode !== null || child.killed) return;
    try { child.kill(); } catch {}
    await Promise.race([
      once(child, 'exit').catch(() => {}),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  };

  function extractFunctionSource(src, fnName) {
    const start = src.indexOf(`function ${fnName}(`);
    assert.ok(start >= 0, `Could not locate function ${fnName}`);
    const openParen = src.indexOf('(', start);
    assert.ok(openParen > start, `Could not locate params for ${fnName}`);
    let pDepth = 0;
    let closeParen = -1;
    for (let i = openParen; i < src.length; i++) {
      const ch = src[i];
      if (ch === '(') pDepth++;
      else if (ch === ')') {
        pDepth--;
        if (pDepth === 0) { closeParen = i; break; }
      }
    }
    assert.ok(closeParen > openParen, `Unbalanced params for ${fnName}`);
    const openBrace = src.indexOf('{', closeParen);
    assert.ok(openBrace > closeParen, `Could not locate body for ${fnName}`);
    let depth = 0;
    let inStr = null;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = openBrace; i < src.length; i++) {
      const ch = src[i];
      const next = src[i + 1];
      if (inLineComment) {
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; i++; }
        continue;
      }
      if (inStr) {
        if (ch === '\\') { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
      if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
      if (ch === '\'' || ch === '"' || ch === '`') { inStr = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`Unbalanced braces while extracting ${fnName}`);
  }

  it('(a) inspects and clears ALL task IDs in batched SYSTEM_MESSAGE and GENERIC cancel steps', () => {
    const baseMs = Date.now() - 90000;
    const isoAt = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

    // 1. detectParentTranscriptCancellation: unrelated task-10 appears FIRST, tracked task-1 appears SECOND
    const batchConvId = 'eeeeeeee-5555-4555-8555-eeeeeeeeeee1';
    const baseSteps = [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Batched cancel check</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(2),
        tool_calls: [{ name: 'run_workflow', args: { ScriptPath: '"foxswarm/run.py"', Description: '"batched cancel"' } }],
      },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(3), status: 'DONE', content: `Background workflow started: ${batchConvId}/task-1` },
    ];

    // Batched SYSTEM_MESSAGE with two unrelated tasks must NOT cancel tracked task-1
    writeTranscript(batchConvId, [
      ...baseSteps,
      {
        step_index: 4,
        type: 'SYSTEM_MESSAGE',
        created_at: isoAt(6),
        status: 'CANCELLED',
        content: [
          `Task id "${batchConvId}/task-10" was cancelled with result:\nStopped.`,
          `Task id "${batchConvId}/task-11" was cancelled with result:\nStopped.`,
        ].join('\n\n'),
      },
    ]);
    const noMatch = core.detectParentTranscriptCancellation(batchConvId, '20261219_170001_batch_no', baseMs + 2000);
    assert.equal(noMatch.cancelled, false, 'batched unrelated task kills (task-10, task-11) must not cancel tracked task-1');

    // Batched SYSTEM_MESSAGE where task-10 is FIRST and tracked task-1 is SECOND MUST detect cancellation
    writeTranscript(batchConvId, [
      ...baseSteps,
      {
        step_index: 4,
        type: 'SYSTEM_MESSAGE',
        created_at: isoAt(10),
        status: 'CANCELLED',
        content: [
          `Task id "${batchConvId}/task-10" was cancelled with result:\nStopped.`,
          `Task id "${batchConvId}/task-1" was cancelled with result:\nStopped.`,
          `Task id "${batchConvId}/task-12" was cancelled with result:\nStopped.`,
        ].join('\n\n'),
      },
    ]);
    const secondMatch = core.detectParentTranscriptCancellation(batchConvId, '20261219_170001_batch_yes', baseMs + 2000);
    assert.equal(secondMatch.cancelled, true, 'batched SYSTEM_MESSAGE must inspect every match and cancel when tracked task-1 is 2nd match');

    // Batched GENERIC cancel step where task-10 is FIRST and tracked task-1 is SECOND MUST detect cancellation
    const batchGenConvId = 'eeeeeeee-5555-4555-8555-eeeeeeeeeee2';
    writeTranscript(batchGenConvId, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>Batched generic cancel</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(2),
        tool_calls: [{ name: 'run_workflow', args: { ScriptPath: '"foxswarm/run.py"', Description: '"batched generic"' } }],
      },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(3), status: 'DONE', content: `Started ${batchGenConvId}/task-1` },
      {
        step_index: 4,
        type: 'GENERIC',
        created_at: isoAt(9),
        status: 'CANCELLED',
        content: `Task "${batchGenConvId}/task-10" cancelled.\nTask "${batchGenConvId}/task-1" cancelled.`,
      },
    ]);
    const genBatchMatch = core.detectParentTranscriptCancellation(batchGenConvId, '20261219_170002_batch_gen', baseMs + 2000);
    assert.equal(genBatchMatch.cancelled, true, 'batched GENERIC cancel step must match tracked task-1 even when listed after task-10');

    // 2. extractLiveTranscriptTelemetry: batched SYSTEM_MESSAGE clears ALL background tasks without cancelling whole chat
    const liveCid = 'eeeeeeee-5555-4555-8555-eeeeeeeeeee3';
    const liveBatchSteps = [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(0), content: '<USER_REQUEST>First live objective</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(1),
        tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Step A', status: 'in_progress' }] } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: isoAt(2),
        status: 'DONE',
        content: `Tool is running as a background task with task id: ${liveCid}/task-a`,
      },
      {
        step_index: 4,
        type: 'GENERIC',
        created_at: isoAt(3),
        status: 'DONE',
        content: `Tool is running as a background task with task id: ${liveCid}/task-b`,
      },
      {
        step_index: 5,
        type: 'SYSTEM_MESSAGE',
        created_at: isoAt(5),
        status: 'CANCELLED',
        content: [
          `Task id "${liveCid}/task-a" was cancelled with result:\nStopped.`,
          `Task id "${liveCid}/task-b" was cancelled with result:\nStopped.`,
        ].join('\n\n'),
      },
      { step_index: 6, type: 'PLANNER_RESPONSE', created_at: isoAt(6), content: 'All done.' },
    ];
    const midTel = core.extractLiveTranscriptTelemetry(liveBatchSteps, { convId: liveCid, isRunning: true });
    assert.equal(midTel.isCancelled, false, 'batched single-task SYSTEM_MESSAGE kill must not cancel whole live conversation');

    // A new USER_INPUT after turn completion must start a fresh turn (both task-a and task-b were cleared)
    const nextTurnTel = core.extractLiveTranscriptTelemetry(
      [
        ...liveBatchSteps,
        { step_index: 7, type: 'USER_INPUT', created_at: isoAt(12), content: '<USER_REQUEST>Fresh second objective</USER_REQUEST>' },
      ],
      { convId: liveCid, isRunning: true }
    );
    assert.equal(nextTurnTel.primaryUserTitle, 'Fresh second objective', 'clearing all batched task IDs lets the next turn start fresh');
    assert.equal(nextTurnTel.queuedRequests.length, 0, 'no stale active background task may force follow-up into queuedRequests');

    // Batched SYSTEM_MESSAGE that ALSO includes GOAL_CANCELLED must still cancel the live conversation
    const goalCancelTel = core.extractLiveTranscriptTelemetry(
      [
        ...liveBatchSteps.slice(0, 4),
        {
          step_index: 5,
          type: 'SYSTEM_MESSAGE',
          created_at: isoAt(5),
          status: 'CANCELLED',
          content: `Task id "${liveCid}/task-a" was cancelled.\nGOAL_CANCELLED`,
        },
      ],
      { convId: liveCid, isRunning: true }
    );
    assert.equal(goalCancelTel.isCancelled, true, 'batched SYSTEM_MESSAGE containing GOAL_CANCELLED must cancel live chat');
  });

  it('(b) promotes immediately to logsDir when logsDir appears right after sysGenDir subscription (mkdir -p TOCTOU)', async () => {
    const { resolve: pathResolve } = await import('node:path');
    const sidecarSrc = readFileSync(sidecarMainPath, 'utf8');
    const hubFnSrc = extractFunctionSource(sidecarSrc, 'createSseWatcherHub');

    // 1. Deterministic TOCTOU reproduction against the real createSseWatcherHub body + real filesystem isDir/isInsideDir
    const fakeRoot = pathResolve(fakeBrainDir);
    const cid = 'eeeeeeee-6666-4666-8666-eeeeeeeeeee1';
    const convDir = pathResolve(fakeRoot, cid);
    const sysGenDir = pathResolve(convDir, '.system_generated');
    const logsDir = pathResolve(sysGenDir, 'logs');
    mkdirSync(convDir, { recursive: true });

    const realIsDir = (p) => { try { return existsSync(p) && statSync(p).isDirectory(); } catch { return false; } };
    const activeWatchers = new Map();
    const closedWatchDirs = [];

    const stubWatch = (dir, _opts, cb) => {
      const w = {
        dir,
        cb,
        closed: false,
        on() {},
        close() {
          this.closed = true;
          closedWatchDirs.push(dir);
          if (activeWatchers.get(dir) === w) activeWatchers.delete(dir);
        },
      };
      activeWatchers.set(dir, w);
      // Simulate rapid mkdir -p finishing logsDir right as sysGenDir watcher attaches (exact TOCTOU window)
      if (dir === sysGenDir && !existsSync(logsDir)) {
        mkdirSync(logsDir, { recursive: true });
      }
      return w;
    };

    const createHub = runInNewContext(`(${hubFnSrc})`, {
      BRAIN_DIR: fakeRoot,
      SSE_DEBOUNCE_MS: 20,
      MAX_SSE_SHARED_DIRS: 24,
      MAX_SSE_WATCHERS: 6,
      isDir: realIsDir,
      isInsideDir: core.isInsideDir,
      isValidRunId: core.isValidRunId,
      resolve: pathResolve,
      watch: stubWatch,
      setTimeout,
      clearTimeout,
    });

    const hub = createHub();
    const notifications = [];
    const client = {
      isClosed: () => false,
      watchedDirs: new Set(),
      pinnedDirs: new Set([convDir]),
      pendingConvDirs: new Map([[convDir, { sysGenDir, logsDir }]]),
      notify: (reason) => notifications.push(reason),
    };

    assert.equal(hub.subscribe(convDir, client, false), true, 'initial subscribe to convDir must succeed');
    assert.ok(activeWatchers.has(convDir), 'convDir watcher must be armed');

    // Step 1 of mkdir -p: sysGenDir exists on disk when convDir event fires, logsDir is created right during subscribe(sysGenDir)
    mkdirSync(sysGenDir, { recursive: true });
    assert.equal(realIsDir(logsDir), false, 'logsDir must not exist before convDir callback begins');
    activeWatchers.get(convDir).cb('rename', '.system_generated');

    assert.equal(client.watchedDirs.has(logsDir), true, 'TOCTOU recheck must promote immediately to logsDir');
    assert.equal(client.watchedDirs.has(sysGenDir), false, 'sysGenDir watch must be unsubscribed after direct promotion');
    assert.equal(client.watchedDirs.has(convDir), false, 'convDir watch must be unsubscribed after promotion');
    assert.equal(client.pendingConvDirs.size, 0, 'pendingConvDirs must be cleared after promotion to logsDir');
    assert.equal(client.pinnedDirs.has(logsDir), true, 'logsDir must be pinned');
    assert.deepEqual(notifications, ['transcript.jsonl'], 'promotion must notify transcript.jsonl exactly once');
    assert.equal(activeWatchers.has(logsDir), true, 'live watcher must now be attached to logsDir');
    assert.equal(closedWatchDirs.includes(sysGenDir), true, 'temporary sysGenDir watcher must be disposed');

    // Non-race 2-step promotion still works cleanly when logsDir does not exist yet
    const cid2 = 'eeeeeeee-6666-4666-8666-eeeeeeeeeee2';
    const convDir2 = pathResolve(fakeRoot, cid2);
    const sysGenDir2 = pathResolve(convDir2, '.system_generated');
    const logsDir2 = pathResolve(sysGenDir2, 'logs');
    mkdirSync(convDir2, { recursive: true });
    const notifications2 = [];
    const hub2 = runInNewContext(`(${hubFnSrc})`, {
      BRAIN_DIR: fakeRoot,
      SSE_DEBOUNCE_MS: 20,
      MAX_SSE_SHARED_DIRS: 24,
      MAX_SSE_WATCHERS: 6,
      isDir: realIsDir,
      isInsideDir: core.isInsideDir,
      isValidRunId: core.isValidRunId,
      resolve: pathResolve,
      watch: (dir, _opts, cb) => {
        const w = { dir, cb, on() {}, close() { if (activeWatchers.get(dir) === w) activeWatchers.delete(dir); } };
        activeWatchers.set(dir, w);
        return w;
      },
      setTimeout,
      clearTimeout,
    })();
    const client2 = {
      isClosed: () => false,
      watchedDirs: new Set(),
      pinnedDirs: new Set([convDir2]),
      pendingConvDirs: new Map([[convDir2, { sysGenDir: sysGenDir2, logsDir: logsDir2 }]]),
      notify: (reason) => notifications2.push(reason),
    };
    hub2.subscribe(convDir2, client2, false);
    mkdirSync(sysGenDir2, { recursive: true });
    activeWatchers.get(convDir2).cb('rename', '.system_generated');
    assert.equal(client2.watchedDirs.has(sysGenDir2), true, 'without logsDir, client stays subscribed on sysGenDir');
    assert.equal(notifications2.length, 0, 'no premature transcript.jsonl notify before logsDir exists');
    mkdirSync(logsDir2, { recursive: true });
    activeWatchers.get(sysGenDir2).cb('rename', 'logs');
    assert.equal(client2.watchedDirs.has(logsDir2), true, 'second step promotes sysGenDir to logsDir');
    assert.deepEqual(notifications2, ['transcript.jsonl']);

    hub.closeAll();
    hub2.closeAll();

    // 2. Live Sidecar E2E brand-new chat mkdir -p promotion proof
    const e2eCid = 'eeeeeeee-6666-4666-8666-eeeeeeeeeee3';
    const e2eConvDir = join(fakeBrainDir, e2eCid);
    const e2eLogsDir = join(e2eConvDir, '.system_generated', 'logs');
    mkdirSync(e2eConvDir, { recursive: true });

    const port = await findFreePortMicro();
    const sidecar = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      env: {
        ...process.env,
        FOXSWARM_BRAIN_DIR: fakeBrainDir,
        FOXSWARM_RUNS_DIR: fakeRunsDir,
        FOXSWARM_PREFS_FILE: fakePrefsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let sseReq = null;
    try {
      const deadline = Date.now() + 8000;
      let healthy = false;
      while (Date.now() < deadline) {
        try {
          const r = await httpGetJsonMicro(`http://127.0.0.1:${port}/api/health`);
          if (r.status === 200 && r.json?.ok) { healthy = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(healthy, true, 'standalone sidecar must become healthy for mkdir -p SSE test');

      const sseEvents = [];
      let sseBuf = '';
      await new Promise((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('SSE ready timeout')), 5000);
        sseReq = httpGet(`http://127.0.0.1:${port}/api/stream?convId=${encodeURIComponent(e2eCid)}`, (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            sseBuf += chunk;
            const frames = sseBuf.split('\n\n');
            sseBuf = frames.pop() || '';
            for (const frame of frames) {
              const evMatch = frame.match(/^event:\s*(.+)$/m);
              const dataMatch = frame.match(/^data:\s*(.+)$/m);
              const evName = evMatch ? evMatch[1].trim() : '';
              let parsedData = null;
              if (dataMatch) { try { parsedData = JSON.parse(dataMatch[1]); } catch {} }
              if (evName) sseEvents.push({ event: evName, data: parsedData });
              if (evName === 'ping' && parsedData?.ok) {
                clearTimeout(timer);
                resolveReady();
              }
            }
          });
        });
        sseReq.on('error', (err) => { clearTimeout(timer); rejectReady(err); });
      });

      const waitForEvent = async (pred, timeoutMs = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (sseEvents.some(pred)) return true;
          await new Promise((r) => setTimeout(r, 60));
        }
        return false;
      };

      // Rapid recursive mkdir -p creating .system_generated/logs in one shot
      mkdirSync(e2eLogsDir, { recursive: true });
      const gotPromote = await waitForEvent((e) => e.event === 'update' && e.data?.reason === 'transcript.jsonl');
      assert.equal(gotPromote, true, 'rapid mkdir -p on brand-new chat must promote SSE watcher and emit transcript.jsonl');

      const updatesBeforeWrite = sseEvents.filter((e) => e.event === 'update').length;
      writeFileSync(
        join(e2eLogsDir, 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'Hello live chat' })}\n`,
        'utf8'
      );
      const gotFirstLog = await waitForEvent(() => sseEvents.filter((e) => e.event === 'update').length > updatesBeforeWrite);
      assert.equal(gotFirstLog, true, 'promoted logsDir watcher must deliver first transcript.jsonl write via SSE');
    } finally {
      try { sseReq?.destroy(); } catch {}
      await stopChildMicro(sidecar);
    }
  });

  it('(c) verifies Jury composer 300px placeholder shortening, ui/foxswarm.html bundle parity, and dash hygiene', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');
    const backendSrc = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const sidecarSrc = readFileSync(sidecarMainPath, 'utf8');
    const selfSrc = readFileSync(join(pluginRoot, 'tests', 'backend_core.test.mjs'), 'utf8');

    for (const tok of ['JURY_NOTE_PLACEHOLDER', 'JURY_NOTE_PLACEHOLDER_COMPACT', 'syncJuryNotePlaceholder', 'Note for the Jury', 'Note for Jury']) {
      assert.ok(appJs.includes(tok), `ui/app.js must contain ${tok}`);
      assert.ok(bundleHtml.includes(tok), `compiled ui/foxswarm.html must contain ${tok}`);
    }
    assert.ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'ui/foxswarm.html must remain strictly < 4 MiB');

    const longDashRe = /[\u2013\u2014]/;
    for (const [label, txt] of [
      ['ui/app.js', appJs],
      ['ui/foxswarm.html', bundleHtml],
      ['shared/backend_core.mjs', backendSrc],
      ['sidecars/foxswarm/main.mjs', sidecarSrc],
      ['tests/backend_core.test.mjs', selfSrc],
    ]) {
      assert.equal(longDashRe.test(txt), false, `${label} must contain zero em-dashes or en-dashes`);
    }
  });
});

describe('FoxSwarm Issue #39: paused_quota backend, Dynamic Island & CSS/UI parity', () => {
  const eq = assert.strictEqual;
  const neq = assert.notStrictEqual;
  const deq = assert.deepStrictEqual;
  const ok = assert.ok;
  const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;

  const scanBalanced = (src, openIdx, openCh = '{', closeCh = '}') => {
    let depth = 0, i = openIdx, quote = null, lc = false, bc = false, inRe = false, inCls = false, prev = '';
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1];
      if (lc) { if (ch === '\n') lc = false; i++; continue; }
      if (bc) { if (ch === '*' && nx === '/') { bc = false; i += 2; continue; } i++; continue; }
      if (inRe) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inCls = true;
        else if (ch === ']') inCls = false;
        else if (ch === '/' && !inCls) { inRe = false; prev = '/'; }
        i++; continue;
      }
      if (quote) { if (ch === '\\') { i += 2; continue; } if (ch === quote) { quote = null; prev = ch; } i++; continue; }
      if (ch === '/' && nx === '/') { lc = true; i += 2; continue; }
      if (ch === '/' && nx === '*') { bc = true; i += 2; continue; }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prev)) { inRe = true; inCls = false; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
      if (ch === openCh) depth++;
      else if (ch === closeCh) { depth--; if (depth === 0) return i + 1; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    return -1;
  };

  const extractAppBundle = (appJs, roots) => {
    const pick = (name) => {
      const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(appJs);
      if (!m) return null;
      const pEnd = scanBalanced(appJs, m.index + m[0].length - 1, '(', ')');
      const ob = pEnd > -1 ? appJs.indexOf('{', pEnd) : -1;
      const end = ob > -1 ? scanBalanced(appJs, ob, '{', '}') : -1;
      return end > ob ? appJs.slice(m.index, end) : null;
    };
    const seen = new Map();
    const q = [...roots];
    while (q.length) {
      const n = q.shift();
      if (seen.has(n)) continue;
      const code = pick(n);
      if (!code) continue;
      seen.set(n, code);
      for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
        const c = m[1];
        if (!seen.has(c) && c !== n && !/^(?:render|mount|bind|init|poll|fetch|open|setTab|schedule|apply|sync)/i.test(c)) {
          q.push(c);
        }
      }
    }
    return [...seen.values()].join('\n');
  };

  const parseCssRules = (cssText) => {
    const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = [];
    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    for (let m; (m = ruleRe.exec(clean)); ) {
      out.push({ selector: m[1].trim(), body: m[2] });
    }
    return out;
  };

  const extractCssRuleBodies = (css, selectorRe) => {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = [];
    for (let m; (m = selectorRe.exec(clean)); ) {
      const ob = m.index + m[0].length - 1;
      let d = 1, i = ob + 1;
      while (i < clean.length && d > 0) { if (clean[i] === '{') d++; else if (clean[i] === '}') d--; i++; }
      out.push(clean.slice(ob + 1, i - 1));
    }
    return out.join('\n');
  };

  const makeQuotaPauseObj = (resumeAtIso, pausedAtIso, overrides = {}) => ({
    paused_stage: 'stage_2_compete',
    quota_reason: 'HTTP 429 quota exceeded. Waiting for quota reset.',
    resume_at_iso: resumeAtIso,
    resume_after_s: 900,
    quota_wait_attempts: 1,
    completed_tracks_count: 2,
    pending_tracks_count: 1,
    auto_resume_enabled: true,
    paused_at_iso: pausedAtIso,
    ...overrides,
  });

  const makeCanonicalCheckpoint = (runId, resumeAtIso, pausedAtIso, extra = {}) => {
    const qp = makeQuotaPauseObj(resumeAtIso, pausedAtIso, extra.quota_pause || {});
    return {
      status: 'paused_quota',
      run_id: runId,
      paused_stage: qp.paused_stage,
      completed_tracks: [
        { index: 1, angle_name: 'Core', file_path: 'tracks/track_1.md', sha256: 'a'.repeat(64), size_bytes: 128, summary: 'Core complete' },
        { index: 2, angle_name: 'Backend', file_path: 'tracks/track_2.md', sha256: 'b'.repeat(64), size_bytes: 164, summary: 'Backend complete' },
      ],
      pending_tracks: [{ index: 3, angle_name: 'UI', owned_scope: 'ui/app.js' }],
      completed_groups: [],
      current_round: 0,
      best_git_tree: null,
      quota_reason: qp.quota_reason,
      resume_at_iso: qp.resume_at_iso,
      resume_after_s: qp.resume_after_s,
      quota_wait_attempts: qp.quota_wait_attempts,
      resume_args: { resume_run_id: runId, task: 'Implement quota auto-resume' },
      quota_pause: qp,
      ...extra,
    };
  };

  it('(a) parses paused_quota across extractQuotaPauseInfo, listRuns, buildRunSnapshot/getRunSnapshot, protects anti-zombie, and honors quota_resumed/run_finished precedence', () => {
    eq(typeof core.extractQuotaPauseInfo, 'function', 'shared/backend_core.mjs must export extractQuotaPauseInfo');

    const nowMs = Date.now();
    const isoAt = (offsetSec) => new Date(nowMs + offsetSec * 1000).toISOString();
    const resumeIso = isoAt(900);
    const pausedIso = isoAt(-15);

    // 1. Direct extractQuotaPauseInfo checks: non-paused -> null, active state, checkpoint-only runDir, quota_paused event
    eq(core.extractQuotaPauseInfo({ status: 'running' }, [], null), null, 'running state with no quota info must return null');
    eq(core.extractQuotaPauseInfo({ status: 'done' }, [], null), null, 'done state must return null');

    const activeRunId = '20261222_050010_quota_active_a1';
    const activeConvId = 'a3900001-1111-4222-8333-444455550001';
    const activeDir = join(fakeRunsDir, activeRunId);
    mkdirSync(activeDir, { recursive: true });
    const ckpt = makeCanonicalCheckpoint(activeRunId, resumeIso, pausedIso, {
      parent_conversation_id: activeConvId,
      raw_task: 'Implement quota auto-resume cleanly',
      created_at: isoAt(-60),
      updated_at: pausedIso,
    });
    writeFileSync(join(activeDir, 'arena_state.json'), JSON.stringify(ckpt), 'utf8');
    writeFileSync(join(activeDir, 'resume_checkpoint.json'), JSON.stringify(ckpt), 'utf8');

    const directFromState = core.extractQuotaPauseInfo(ckpt, [], activeDir);
    ok(directFromState, 'extractQuotaPauseInfo must extract metadata from paused_quota state');
    eq(directFromState.paused_stage, 'stage_2_compete');
    eq(directFromState.resume_at_iso, resumeIso);
    eq(directFromState.completed_tracks_count, 2);
    eq(directFromState.pending_tracks_count, 1);

    const directFromDiskOnly = core.extractQuotaPauseInfo({}, [], activeDir);
    ok(directFromDiskOnly, 'extractQuotaPauseInfo must fall back to resume_checkpoint.json in runDir');
    eq(directFromDiskOnly.resume_at_iso, resumeIso);

    const directFromEventOnly = core.extractQuotaPauseInfo(
      { status: 'running' },
      [{ ts: pausedIso, type: 'quota_paused', data: makeQuotaPauseObj(resumeIso, pausedIso) }],
      null
    );
    ok(directFromEventOnly, 'extractQuotaPauseInfo must extract metadata from quota_paused event');
    eq(directFromEventOnly.paused_stage, 'stage_2_compete');

    const supersededDirect = core.extractQuotaPauseInfo(
      { status: 'paused_quota' },
      [
        { ts: pausedIso, type: 'quota_paused', data: makeQuotaPauseObj(resumeIso, pausedIso) },
        { ts: isoAt(5), type: 'quota_resumed', data: { paused_stage: 'stage_2_compete', waited_s: 20 } },
      ],
      null
    );
    eq(supersededDirect, null, 'extractQuotaPauseInfo must return null once superseded by newer quota_resumed');

    // 2. listRuns() + getRunSnapshot() + buildRunSnapshot() for active paused_quota run
    const evFile = join(activeDir, 'live_events.jsonl');
    const pausedEvents = [
      { ts: isoAt(-60), type: 'run_started', data: { parent_conversation_id: activeConvId, raw_task: 'Implement quota auto-resume cleanly', active_studios: ['code_strategy'], target_score: 93 } },
      { ts: isoAt(-50), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Core' } },
      { ts: isoAt(-30), type: 'agent_finished', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · Core', ok: true, duration_s: 20 } },
      { ts: pausedIso, type: 'quota_paused', data: ckpt.quota_pause },
    ];
    writeFileSync(evFile, `${pausedEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const listedActive = core.listRuns().find((r) => r.run_id === activeRunId);
    ok(listedActive, 'listRuns() must include paused_quota run');
    eq(listedActive.status, 'paused_quota');
    ok(listedActive.quota_pause, 'listRuns() entry must expose quota_pause metadata');
    eq(listedActive.quota_pause.resume_at_iso, resumeIso);

    const snapActive = core.getRunSnapshot(activeRunId);
    const snapshotsToVerify = [snapActive];
    if (typeof core.buildRunSnapshot === 'function') {
      const built = core.buildRunSnapshot(activeRunId);
      if (built) snapshotsToVerify.push(built);
    }

    for (const s of snapshotsToVerify) {
      eq(s.status, 'paused_quota', `snapshot ${s.run_id} must report status === paused_quota`);
      ok(s.quota_pause, `snapshot ${s.run_id} must expose quota_pause metadata`);
      eq(s.quota_pause.paused_stage, 'stage_2_compete');
      eq(s.quota_pause.resume_at_iso, resumeIso);
      eq(s.quota_pause.completed_tracks_count, 2);
      eq(s.quota_pause.pending_tracks_count, 1);
      const headline = s.live_headline_fr || s.live_bar?.live_headline_fr || s.live_bar?.headline_fr || '';
      eq(headline, 'Paused for quota reset', 'paused_quota snapshot must emit live_headline_fr = Paused for quota reset');
      eq(/[\u2013\u2014]/.test(String(s.quota_pause.quota_reason || '')), false);
    }

    // 3. Anti-zombie protection: 4-hour-old paused_quota run MUST stay paused_quota (never downgraded to failed/paused)
    const staleRunId = '20261222_010000_quota_stale_protected';
    const staleDir = join(fakeRunsDir, staleRunId);
    mkdirSync(staleDir, { recursive: true });
    const fourHoursAgoMs = nowMs - 4 * 3600 * 1000;
    const staleIso = (sec) => new Date(fourHoursAgoMs + sec * 1000).toISOString();
    const staleCkpt = makeCanonicalCheckpoint(staleRunId, isoAt(1800), staleIso(20), {
      raw_task: 'Long quota reset overnight wait',
      created_at: staleIso(0),
      updated_at: staleIso(20),
    });
    const staleStatePath = join(staleDir, 'arena_state.json');
    const staleCkptPath = join(staleDir, 'resume_checkpoint.json');
    const staleEvPath = join(staleDir, 'live_events.jsonl');
    writeFileSync(staleStatePath, JSON.stringify(staleCkpt), 'utf8');
    writeFileSync(staleCkptPath, JSON.stringify(staleCkpt), 'utf8');
    writeFileSync(
      staleEvPath,
      [
        { ts: staleIso(0), type: 'run_started', data: { raw_task: 'Long quota reset overnight wait', active_studios: ['code_strategy'] } },
        { ts: staleIso(5), type: 'agent_started', data: { agent_key: 's2_c1', stage_id: 'stage_2_compete_1', role: 'W1 · StaleGuard' } },
        { ts: staleIso(20), type: 'quota_paused', data: staleCkpt.quota_pause },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    const staleDate = new Date(fourHoursAgoMs + 20_000);
    for (const p of [staleStatePath, staleCkptPath, staleEvPath]) {
      utimesSync(p, staleDate, staleDate);
    }

    const staleListed = core.listRuns().find((r) => r.run_id === staleRunId);
    ok(staleListed, 'listRuns() must include stale paused_quota run');
    eq(staleListed.status, 'paused_quota', 'anti-zombie must NOT downgrade stale paused_quota run in listRuns()');
    const staleSnap = core.getRunSnapshot(staleRunId);
    eq(staleSnap.status, 'paused_quota', 'anti-zombie must NOT downgrade stale paused_quota run in getRunSnapshot()');
    const staleHeadline = staleSnap.live_headline_fr || staleSnap.live_bar?.live_headline_fr || staleSnap.live_bar?.headline_fr || '';
    eq(staleHeadline, 'Paused for quota reset');

    // 4. Newer quota_resumed supersedes earlier quota_paused (even if arena_state.json lags briefly) & invalidates ETag
    const resumedIso = isoAt(5);
    const resumedEvents = [
      ...pausedEvents,
      { ts: resumedIso, type: 'quota_resumed', data: { paused_stage: 'stage_2_compete', waited_s: 20, attempt: 1 } },
      { ts: isoAt(6), type: 'agent_started', data: { agent_key: 's2_c3', stage_id: 'stage_2_compete_3', role: 'W3 · UI' } },
    ];
    writeFileSync(evFile, `${resumedEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    const bumpDate = new Date(nowMs + 7000);
    utimesSync(evFile, bumpDate, bumpDate);

    const snapResumed = core.getRunSnapshot(activeRunId);
    eq(snapResumed.status, 'running', 'newer quota_resumed event must supersede paused_quota and restore running status');
    neq(snapResumed.etag, snapActive.etag, 'paused_quota -> running transition must invalidate snapshot ETag');
    const listedResumed = core.listRuns().find((r) => r.run_id === activeRunId);
    eq(listedResumed?.status, 'running', 'listRuns() must reflect quota_resumed transition to running');

    const deltaResume = core.computeSnapshotDelta(snapActive, snapResumed);
    ok(deltaResume && deltaResume.delta === true, 'delta must encode paused_quota -> running transition');
    deq(core.applySnapshotDelta(snapActive, deltaResume), snapResumed);

    // 5. Terminal events (done, cancelled, failed) and parent GOAL_CANCELLED strictly supersede paused_quota
    const terminalCases = [
      { id: '20261222_050020_quota_then_done', finishData: { best_min_score: 96 }, expected: 'done' },
      { id: '20261222_050021_quota_then_cancel', finishData: { status: 'cancelled' }, expected: 'cancelled' },
      { id: '20261222_050022_quota_then_fail', finishData: { status: 'failed', ok: false, error: 'Fatal error' }, expected: 'failed' },
    ];
    for (const tc of terminalCases) {
      const dir = join(fakeRunsDir, tc.id);
      mkdirSync(dir, { recursive: true });
      const tcCkpt = makeCanonicalCheckpoint(tc.id, resumeIso, pausedIso);
      writeFileSync(join(dir, 'arena_state.json'), JSON.stringify(tcCkpt), 'utf8');
      writeFileSync(join(dir, 'resume_checkpoint.json'), JSON.stringify(tcCkpt), 'utf8');
      writeFileSync(
        join(dir, 'live_events.jsonl'),
        [
          { ts: isoAt(-40), type: 'run_started', data: { raw_task: `Precedence ${tc.expected}`, active_studios: ['code_strategy'] } },
          { ts: pausedIso, type: 'quota_paused', data: tcCkpt.quota_pause },
          { ts: isoAt(10), type: 'run_finished', data: tc.finishData },
        ]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n',
        'utf8'
      );
      eq(core.getRunSnapshot(tc.id).status, tc.expected, `run_finished (${tc.expected}) must supersede paused_quota`);
      eq(core.listRuns().find((r) => r.run_id === tc.id)?.status, tc.expected, `listRuns() must honor terminal ${tc.expected} over paused_quota`);
    }

    // Parent transcript GOAL_CANCELLED must also supersede paused_quota
    const cancelConv = 'a3900001-1111-4222-8333-444455550009';
    const cancelQuotaId = '20261222_050025_quota_parent_cancel';
    const cancelQuotaDir = join(fakeRunsDir, cancelQuotaId);
    mkdirSync(cancelQuotaDir, { recursive: true });
    const cancelCkpt = makeCanonicalCheckpoint(cancelQuotaId, resumeIso, pausedIso, {
      parent_conversation_id: cancelConv,
      created_at: isoAt(-40),
      updated_at: pausedIso,
    });
    writeFileSync(join(cancelQuotaDir, 'arena_state.json'), JSON.stringify(cancelCkpt), 'utf8');
    writeFileSync(join(cancelQuotaDir, 'resume_checkpoint.json'), JSON.stringify(cancelCkpt), 'utf8');
    writeFileSync(
      join(cancelQuotaDir, 'live_events.jsonl'),
      [
        { ts: isoAt(-40), type: 'run_started', data: { parent_conversation_id: cancelConv, raw_task: 'Parent cancelled while paused' } },
        { ts: pausedIso, type: 'quota_paused', data: cancelCkpt.quota_pause },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );
    writeTranscript(cancelConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: isoAt(-45), content: '<USER_REQUEST>Run FoxSwarm</USER_REQUEST>' },
      { step_index: 2, type: 'GOAL_CANCELLED', created_at: isoAt(2), status: 'CANCELLED', content: 'Cancelled by user' },
    ]);
    eq(core.getRunSnapshot(cancelQuotaId).status, 'cancelled', 'parent transcript GOAL_CANCELLED must supersede paused_quota');
  });

  it('(b) outputs paused_quota state cleanly in buildFocusIslandPayload & commitFocusIslandPayload VM with countdown ETA and clean transitions', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const mkNode = () => {
      const cls = new Set(), attrs = new Map();
      return {
        dataset: {}, style: {}, textContent: '', innerHTML: '',
        classList: {
          add: (...xs) => xs.forEach((c) => cls.add(c)),
          remove: (...xs) => xs.forEach((c) => cls.delete(c)),
          contains: (c) => cls.has(c),
          toggle: (c, f = !cls.has(c)) => (f ? cls.add(c) : cls.delete(c), !!f),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        getAttribute: (k) => attrs.get(k) ?? null,
      };
    };
    const dom = Object.fromEntries(
      [
        'focusIsland', 'focusTile', 'focusTitle', 'focusMeta', 'focusDetail',
        'focusActiveBadge', 'focusActionLabelText', 'focusClock', 'focusNeedsCue',
        'focusActionLink', 'liveStatus', 'liveLabel',
      ].map((id) => [id, mkNode()])
    );
    const sb = {
      $: (id) => dom[id] || null,
      state: { seenFinalRenderRev: '', focusExpanded: false, tab: 'overview', activeTab: 'overview' },
      window: {},
      document: {},
      console,
      VALID_MASCOT_KEYS: new Set([
        'directeur', 'studios', 'ancrage', 'codeur', 'designer', 'visuel_ab',
        'fusionneur', 'juge_tech', 'juge_mondial', 'juge_design', 'avocat_diable', 'repos',
      ]),
      applyFocusCrossfade: () => {},
      syncVisibleVideos: () => {},
    };
    const bundleSrc = extractAppBundle(appJs, [
      'buildFocusIslandPayload',
      'commitFocusIslandPayload',
      'resolveFocusTitleText',
      'mascotMediaHtml',
    ]);
    runInNewContext(
      `${bundleSrc}\nObject.assign(this, { buildFocusIslandPayload, commitFocusIslandPayload });`,
      sb,
      { filename: 'ui/app.js#issue39-paused-quota' }
    );

    // Build a real backend snapshot for a paused_quota run (real backend -> real UI VM)
    const runId = '20261222_051500_island_quota_vm';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const futureIso = new Date(Date.now() + 900 * 1000).toISOString();
    const pausedIso = new Date(Date.now() - 10 * 1000).toISOString();
    const ckpt = makeCanonicalCheckpoint(runId, futureIso, pausedIso);
    writeFileSync(join(runDir, 'arena_state.json'), JSON.stringify(ckpt), 'utf8');
    writeFileSync(join(runDir, 'resume_checkpoint.json'), JSON.stringify(ckpt), 'utf8');
    writeFileSync(
      join(runDir, 'live_events.jsonl'),
      [
        { ts: new Date(Date.now() - 30_000).toISOString(), type: 'run_started', data: { raw_task: 'Island quota countdown', active_studios: ['code_strategy'] } },
        { ts: pausedIso, type: 'quota_paused', data: ckpt.quota_pause },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8'
    );

    const realPausedSnap = core.getRunSnapshot(runId);
    eq(realPausedSnap.status, 'paused_quota');

    const pPaused = sb.buildFocusIslandPayload(realPausedSnap);
    eq(pPaused.isLive, true, 'paused_quota snapshot must keep Dynamic Island open');
    eq(Boolean(pPaused.needsUser), false);
    eq(Boolean(pPaused.renderReady), false);

    sb.commitFocusIslandPayload(pPaused, { instant: true });
    eq(dom.focusIsland.classList.contains('is-paused-quota'), true, '#focusIsland must gain .is-paused-quota while paused for quota');
    eq(dom.focusIsland.classList.contains('is-needs-you'), false);
    eq(dom.focusIsland.classList.contains('is-render-ready'), false);

    const copy = [
      pPaused.title, pPaused.actionTitle, pPaused.compactLabel, pPaused.detail, pPaused.meta, pPaused.clock,
      dom.focusTitle.textContent, dom.focusDetail.textContent, dom.focusMeta.textContent, dom.focusClock.textContent,
    ]
      .filter(Boolean)
      .join(' ');
    ok(/quota|paused|reset|resum/i.test(copy), `paused_quota island copy must communicate quota pause, got "${copy}"`);
    ok(/\d+\s*[hms]|\d{1,2}:\d{2}|resum/i.test(copy), `paused_quota island copy must surface ETA countdown, got "${copy}"`);
    eq(/NaN|undefined|\[object Object\]/.test(copy), false, `paused_quota copy must be clean, got "${copy}"`);
    eq(/[\u2013\u2014]/.test(copy), false, 'paused_quota copy must contain 0 long dashes');

    // Elapsed resume_at_iso must clamp cleanly with zero negative countdown or NaN
    const elapsedSnap = {
      ...realPausedSnap,
      quota_pause: {
        ...realPausedSnap.quota_pause,
        resume_at_iso: new Date(Date.now() - 10_000).toISOString(),
        resume_after_s: 0,
      },
    };
    const pElapsed = sb.buildFocusIslandPayload(elapsedSnap);
    eq(pElapsed.isLive, true);
    const elapsedCopy = [pElapsed.title, pElapsed.actionTitle, pElapsed.compactLabel, pElapsed.detail, pElapsed.meta, pElapsed.clock]
      .filter(Boolean)
      .join(' ');
    eq(/-\d+\s*[hms]|NaN|undefined/.test(elapsedCopy), false, `elapsed quota ETA must never render negative or NaN: "${elapsedCopy}"`);

    // Transition back to normal running clears .is-paused-quota
    const pRunning = sb.buildFocusIslandPayload({
      run_id: runId,
      status: 'running',
      needs_user_count: 0,
      agents: [{ id: 's2_c3', role: 'W3 · UI', status: 'running', live_action_fr: 'Building UI' }],
    });
    sb.commitFocusIslandPayload(pRunning, { instant: true });
    eq(pRunning.isLive, true);
    eq(dom.focusIsland.classList.contains('is-paused-quota'), false, 'running snapshot must clear .is-paused-quota');

    // Terminal done/cancelled closes Dynamic Island
    eq(sb.buildFocusIslandPayload({ ...realPausedSnap, status: 'done' }).isLive, false);
    eq(sb.buildFocusIslandPayload({ ...realPausedSnap, status: 'cancelled' }).isLive, false);
  });

  it('(c) enforces Look-Dev monochrome CSS/UI/bundle parity for paused_quota across dark & light themes', () => {
    const files = [
      ['ui', 'styles.css'],
      ['ui', 'app.js'],
      ['shared', 'backend_core.mjs'],
      ['ui', 'foxswarm.html'],
      ['tests', 'backend_core.test.mjs'],
    ];
    const raws = files.map((rel) => readFileSync(join(pluginRoot, ...rel)));
    const [css, appJs, backendMjs, bun, selfSrc] = raws.map((b) => b.toString('utf8'));
    const bunCss = (bun.match(/<style>([\s\S]*?)<\/style>/i) || ['', ''])[1];
    ok(bunCss.length > 1000, 'compiled ui/foxswarm.html must embed stylesheet');

    // 1. Cross-file contract tokens in app.js, backend_core.mjs, and compiled bundle
    for (const tok of ['paused_quota', 'is-paused-quota']) {
      ok(appJs.includes(tok), `ui/app.js missing ${tok}`);
      ok(bun.includes(tok), `compiled ui/foxswarm.html missing ${tok}`);
    }
    for (const tok of ['extractQuotaPauseInfo', 'paused_quota', 'Paused for quota reset', 'quota_paused', 'quota_resumed']) {
      ok(backendMjs.includes(tok), `shared/backend_core.mjs missing ${tok}`);
    }

    // 2. CSS Look-Dev parity across ui/styles.css AND compiled ui/foxswarm.html <style>
    const garishBgRe = /background(?:-color)?\s*:\s*[^;]*(?:var\(--warn\)|#[ef][0-9a-f]{2,5}\b|yellow|amber|orange)/i;
    const garishBorderRe = /border(?:-color)?\s*:\s*[^;]*(?:var\(--warn\)|#[ef][0-9a-f]{2,5}\b|yellow|amber|orange)/i;
    const coreIslandTokens = ['--ar-island-bg', '--ar-island-shadow', '--ar-fg', '--warn'];

    for (const [label, sheet] of [['ui/styles.css', css], ['ui/foxswarm.html', bunCss]]) {
      const rules = parseCssRules(sheet);
      ok(sheet.includes('is-paused-quota'), `${label} missing .is-paused-quota styles`);
      ok(/#focusIsland\.is-paused-quota|\.focus-island\.is-paused-quota/.test(sheet), `${label} missing #focusIsland.is-paused-quota selector`);
      ok(/\.live-pill\.is-paused-quota/.test(sheet), `${label} missing .live-pill.is-paused-quota selector`);

      // Semantic --warn status dot on Dynamic Island and header pill
      const hasIslandWarnDot = rules.some(
        (r) => /is-paused-quota/.test(r.selector) && /\.focus-live-dot/.test(r.selector) && /var\(--warn\)/.test(r.body)
      );
      ok(hasIslandWarnDot, `${label} must style .focus-live-dot with var(--warn) under .is-paused-quota`);

      const hasPillWarnDot = rules.some(
        (r) => /\.live-pill\.is-paused-quota/.test(r.selector) && /var\(--warn\)/.test(r.body)
      );
      ok(hasPillWarnDot, `${label} must style .live-pill.is-paused-quota status dot with var(--warn)`);

      // Zero spinning halo or paw animations while paused
      const disablesAnimWhenPaused = rules.some(
        (r) => /is-paused-quota/.test(r.selector) && /animation(?:-name)?\s*:\s*none\b/i.test(r.body)
      );
      ok(disablesAnimWhenPaused, `${label} must disable spinning/pulsing animations under .is-paused-quota`);

      // Preserve single-surface monochrome capsule & frameless header pill (zero garish yellow banners or extra boxes)
      for (const r of rules) {
        const sels = r.selector.split(',').map((s) => s.trim());
        for (const sel of sels) {
          if (/^(?:#focusIsland|\.focus-island)\.is-paused-quota(?::not\([^)]*\))?$/.test(sel)) {
            eq(garishBgRe.test(r.body), false, `${label} ${sel} must keep monochrome capsule background (no yellow banner)`);
            eq(garishBorderRe.test(r.body), false, `${label} ${sel} must keep monochrome capsule border`);
          }
          if (/^\.live-pill\.is-paused-quota$/.test(sel)) {
            eq(garishBgRe.test(r.body), false, `${label} .live-pill.is-paused-quota must stay frameless (no yellow pill box)`);
            eq(/border\s*:\s*[^;]*solid/i.test(r.body), false, `${label} .live-pill.is-paused-quota must not add extra box borders around #liveLabel`);
          }
        }
      }

      // Crisp tabular-nums ETA countdown support & zero transition: all
      ok(/font-variant-numeric\s*:\s*tabular-nums/i.test(sheet), `${label} must support tabular-nums for ETA countdown`);
      eq(/transition\s*:\s*all\b/i.test(sheet), false, `${label} must contain 0 transition: all`);

      // Dark & Light theme token parity for monochrome island capsule + semantic --warn
      const darkRoot = extractCssRuleBodies(sheet, /(?:^|[}\s]):root(?:\s*,\s*[^{]*dark[^{]*)?\s*\{/gi);
      const lightRoot = [
        extractCssRuleBodies(sheet, /(?:^|[}\s,])(?:html|:root)?\s*\[data-theme\s*=\s*["']light["']\](?:\s*,\s*(?:html|:root)?\s*\[data-theme\s*=\s*["']light["']\])*\s*\{/gi),
        extractCssRuleBodies(sheet, /@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)\s*\{/gi),
      ].join('\n');
      for (const tok of coreIslandTokens) {
        const declRe = new RegExp(`${tok}\\s*:`);
        const ldRe = new RegExp(`${tok}\\s*:[^;]*light-dark\\s*\\(`);
        ok(declRe.test(darkRoot), `${label} dark :root missing ${tok}`);
        ok(declRe.test(lightRoot) || ldRe.test(darkRoot), `${label} light theme missing ${tok}`);
      }
    }

    // 3. Bundle budget, embedded media invariants, zero BOM, zero long dashes, zero personal paths
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'ui/foxswarm.html must remain strictly < 4 MiB');
    eq((bun.match(/data:image\/webp;base64,/g) || []).length, 23, 'compiled bundle must embed 23 WebP sprites');
    eq((bun.match(/data:video\/webm/g) || []).length, 0, 'compiled bundle must embed 0 WebM payloads');

    const texts = [css, appJs, backendMjs, bun, selfSrc];
    files.forEach((rel, i) => {
      const label = rel.join('/');
      eq(raws[i].subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${label} must not have UTF-8 BOM`);
      eq(/[\u2013\u2014]/.test(texts[i]), false, `${label} must contain 0 em/en dashes`);
      if (label !== 'tests/backend_core.test.mjs') {
        eq(personalPathRe.test(texts[i]), false, `${label} must contain 0 hardcoded personal paths`);
      }
    });
  });

  it('(d) returns null from extractQuotaPauseInfo for non-paused checkpoints and completed/running states', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'foxswarm-qreg-'));
    try {
      const runDir = join(tmpDir, '20261222_060500_non_paused');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        join(runDir, 'resume_checkpoint.json'),
        JSON.stringify({ status: 'done', run_id: '20261222_060500_non_paused', quota_pause: null }),
        'utf8'
      );
      eq(core.extractQuotaPauseInfo({ status: 'completed' }, [], runDir), null);
      eq(core.extractQuotaPauseInfo({ status: 'done' }, [], runDir), null);
      eq(core.extractQuotaPauseInfo({ status: 'running' }, [], runDir), null);
      eq(core.extractQuotaPauseInfo(null, [], runDir), null);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// =========================================================================
// Mascot Consistency Unifier: canonical mascot_key across backend, UI, Graph, Jury & assets
// =========================================================================
describe('Mascot Consistency Unifier - canonical mascot_key parity across backend, UI, Graph, Jury & sprites', () => {
  const { equal: eq, notEqual: neq, ok } = assert;
  const VALID_SET = core.VALID_MASCOT_KEYS;
  const bundleHtmlPath = join(pluginRoot, 'ui', 'foxswarm.html');

  function loadFullUiHarness() {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const nodes = new Map();
    const makeClassList = (init = []) => {
      const s = new Set(init);
      return {
        add: (...xs) => xs.forEach((c) => c && s.add(c)),
        remove: (...xs) => xs.forEach((c) => s.delete(c)),
        toggle: (c, f) => (f === undefined ? (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) : f ? (s.add(c), true) : (s.delete(c), false)),
        contains: (c) => s.has(c),
        toString: () => Array.from(s).join(' '),
      };
    };
    const makeEl = (id, initCls = []) => ({
      id,
      innerHTML: '',
      textContent: '',
      style: {},
      dataset: {},
      clientWidth: 720,
      parentElement: { clientWidth: 720 },
      attrs: new Map(),
      classList: makeClassList(initCls),
      childElementCount: 0,
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
      removeAttribute(k) { this.attrs.delete(k); },
      addEventListener() {},
      removeEventListener() {},
      appendChild() { this.childElementCount += 1; },
      removeChild() {},
      remove() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      matches() { return false; },
      focus() {},
      blur() {},
    });
    for (const id of [
      'goalCard', 'goalCardShell', 'tasksToggleBtn', 'tasksCollapse',
      'agentGroups', 'membersRoot', 'juryTimeline', 'juryCurveCard',
      'juryHistorySection', 'juryFinalRender', 'juryFinalRenderShell',
      'juryChatBox', 'juryChatShell', 'heroCard', 'heroCardShell',
      'focusIsland', 'focusIslandShell', 'focusTile', 'focusTitle', 'focusMeta',
      'focusDetail', 'focusActiveBadge', 'focusActionLabelText', 'focusClock', 'focusNeedsCue',
      'arenaGraphSvg', 'graphMessageCard', 'graphLegend', 'graphEmptyNote', 'graphEmptyMascot',
      'panel-graph', 'emptyFoxImg', 'appShell', 'emptyShell',
    ]) {
      const initCls = id === 'goalCardShell' || id === 'focusIslandShell' ? ['is-open'] : id === 'panel-graph' ? ['is-active'] : [];
      nodes.set(id, makeEl(id, initCls));
    }
    const doc = {
      documentElement: makeEl('html'),
      body: makeEl('body'),
      hidden: false,
      title: 'FoxSwarm',
      activeElement: null,
      getElementById: (id) => nodes.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
    };
    const win = {
      location: { search: '', href: 'http://127.0.0.1/' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (fn) => { fn(0); return 1; },
      cancelAnimationFrame() {},
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
      getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '', color: '', paddingLeft: '8', paddingRight: '8' }),
      scrollTo() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    const patchedApp = appJs.replace(
      /\r?\n  boot\(\);\r?\n\}\)\(\);\s*$/,
      '\n  window.__mcHooks = { state, renderGoalCard, renderAgentGroups, renderMembersTab, renderJury, renderJuryHistoryBubble, buildFocusIslandPayload, graphCtrl };\n})();\n'
    );
    const sb = {
      window: win, document: doc, console,
      navigator: { userAgent: 'node-test' },
      location: win.location, matchMedia: win.matchMedia, localStorage: win.localStorage,
      requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout: win.setTimeout, clearTimeout: win.clearTimeout,
      setInterval: win.setInterval, clearInterval: win.clearInterval,
      getComputedStyle: win.getComputedStyle,
      CSS: { escape: (s) => String(s) },
      ResizeObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      URLSearchParams, URL, Intl, Date, Math, JSON, Map, Set, RegExp, Array, Object, String, Number, Boolean, Error, Promise,
    };
    win.window = win;
    win.document = doc;
    runInNewContext(graphJs, sb, { filename: 'ui/graph.js#mascot-unifier' });
    runInNewContext(patchedApp, sb, { filename: 'ui/app.js#mascot-unifier' });
    return { ui: win.FoxSwarmUi, hooks: win.__mcHooks, nodes, win };
  }

  function extractMascotKeyFromUrl(url) {
    const m = String(url || '').match(/px_([a-z_]+?)(?:_sleep)?\.(?:webp|webm)/);
    return m ? m[1] : '';
  }

  it('(a) guarantees exact backend vs frontend mascot parity across all keywords, prefixes, rounds, judges, and XSS inputs', () => {
    const { ui } = loadFullUiHarness();
    const cases = [
      { ag: { id: 'live_lead', role: 'Orchestrator', stage_id: 's1_director', raw_stage: 'coordinator' }, expect: 'directeur' },
      { ag: { id: 'user_steering', role: 'User' }, expect: 'directeur' },
      { ag: { id: 'coord_1', role: 'Swarm Coordinator', stage_id: 's1_director' }, expect: 'directeur' },
      { ag: { id: 'stage_0_core', role: 'Studio & RAM Router', stage_id: 's0_init', raw_stage: 'stage_0' }, expect: 'studios' },
      { ag: { id: 's2_synth', role: 'Lead Integrator', stage_id: 's3_fusion_ab', raw_stage: 'stage_2_synth' }, expect: 'fusionneur' },
      { ag: { id: 's2_semi_1', role: 'G1 · Group Integrator', stage_id: 's2_tournoi', raw_stage: 'stage_2_semi_1' }, expect: 'fusionneur' },
      { ag: { id: 's3_imp', role: 'Surgical Improver', stage_id: 's3_fusion_ab', raw_stage: 'stage_3_r1_improve' }, expect: 'codeur' },
      { ag: { id: 'sub_res', role: 'Codebase Researcher', stage_id: 's2_tournoi', raw_stage: 'subagent' }, expect: 'ancrage' },
      { ag: { id: 'sub_exp', role: 'Topic Explorer', stage_id: 's2_tournoi', raw_stage: 'subagent' }, expect: 'ancrage' },
      { ag: { id: 'sub_br', role: 'Browser QA Runner', stage_id: 's2_tournoi', raw_stage: 'subagent' }, expect: 'visuel_ab' },
      { ag: { id: 'sub_dbg', role: 'Unit Test Debugger', stage_id: 's2_tournoi', raw_stage: 'subagent' }, expect: 'codeur' },
      { ag: { id: 's3_j1', role: 'R1 · Technical & Proof Judge', stage_id: 's4_jury_vision', raw_stage: 'stage_3_r1_judge' }, expect: 'juge_tech' },
      { ag: { id: 's3_j1b', role: 'R1 · Engineering & Audit Judge', stage_id: 's4_jury_vision', raw_stage: 'stage_3_r1_judge' }, expect: 'juge_tech' },
      { ag: { id: 's3_j2', role: 'R1 · Design & Skills Judge', stage_id: 's4_jury_vision', raw_stage: 'stage_3_r1_judge' }, expect: 'juge_design' },
      { ag: { id: 's3_j3', role: 'R1 · World Benchmark Judge', stage_id: 's4_jury_vision', raw_stage: 'stage_3_r1_judge' }, expect: 'juge_mondial' },
      { ag: { id: 's3_j4', role: "R2 · World Benchmark & Devil's Advocate", stage_id: 's4_jury_vision', raw_stage: 'stage_3_r2_judge' }, expect: 'avocat_diable' },
      { ag: { id: 's3_full', role: 'R1 · Full Jury Judge', stage_id: 's4_jury_vision', raw_stage: 'stage_3_r1_judge' }, expect: 'juge_tech' },
      // Stage 2 tracks containing judge words must NEVER turn into judge animals and must agree 100%
      { ag: { id: 's2_c1', role: 'W1 · Security Audit', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' }, notJudge: true },
      { ag: { id: 's2_c2', role: 'W1 · Benchmark Runner', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' }, notJudge: true },
      { ag: { id: 's2_c3', role: 'W1 · Fix Judge Mascots', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' }, notJudge: true },
      { ag: { id: 's2_c4', role: 'W1 · World Clock UI', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' }, expect: 'designer' },
      { ag: { id: 's2_c5', role: 'Focused Specialist · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' }, notJudge: true },
    ];
    const judgeKeys = new Set(['juge_tech', 'juge_mondial', 'juge_design', 'avocat_diable']);
    for (const c of cases) {
      const beKey = core.resolveAgentMascotKey(c.ag);
      const feKey = ui.mascotForAgent(c.ag, false).key;
      const feSleepKey = ui.mascotForAgent(c.ag, true).key;
      ok(VALID_SET.has(beKey), `backend key must be allowlisted for ${c.ag.role}`);
      eq(feKey, beKey, `frontend vs backend mismatch for "${c.ag.role}" (${beKey} vs ${feKey})`);
      eq(feSleepKey, beKey, `awake vs sleeping key mismatch for "${c.ag.role}"`);
      if (c.expect) eq(beKey, c.expect, `expected ${c.expect} for "${c.ag.role}", got ${beKey}`);
      if (c.notJudge) eq(judgeKeys.has(beKey), false, `Stage 2 track "${c.ag.role}" must not get judge mascot ${beKey}`);
    }

    // Prefix / round / id / partial-object invariance for hash-resolved roles
    const variants = [
      { id: 'stage_2_compete_1', role: 'Focused Specialist · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' },
      { id: 'hist_1_stage_2_compete_1', role: 'Focused Specialist · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' },
      { id: 'sub_pending_0', role: 'W1 · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'subagent_pending' },
      { id: 'sub_9a8b7c6d', role: 'W2 · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'subagent' },
      { id: 'r1_spec', role: 'R1 · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' },
      { id: 'r2_spec', role: 'R2 · Mascot Consistency Unifier', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete' },
      { role: 'Mascot Consistency Unifier' },
    ];
    const baseKey = core.resolveAgentMascotKey(variants[0]);
    for (const v of variants) {
      eq(core.resolveAgentMascotKey(v), baseKey, `backend drift for variant "${v.role}" (${v.id || 'no-id'})`);
      eq(ui.mascotForAgent(v, false).key, baseKey, `frontend drift for variant "${v.role}" (${v.id || 'no-id'})`);
    }

    // Untrusted / XSS mascot_key on agent or verdict must be ignored safely
    const evilAg = { id: 's2_synth', role: 'Lead Integrator', stage_id: 's3_fusion_ab', mascot_key: '" onerror="alert(1)' };
    eq(core.resolveAgentMascotKey(evilAg), 'fusionneur');
    eq(ui.mascotForAgent(evilAg, false).key, 'fusionneur');
    const evilVerdict = { judge: 'R1 · World Benchmark Judge', mascot_key: '../../evil' };
    eq(core.resolveJudgeMascotKey(evilVerdict), 'juge_mondial');
    eq(ui.mascotForJudge(evilVerdict, false).key, 'juge_mondial');
  });

  it('(b) propagates canonical mascot_key across agents, tasks, verdicts, previous_jury_runs, board_posts, continuous history, reactivation & demo', () => {
    const baseMs = Date.now() - 240000;
    const iso = (s) => new Date(baseMs + s * 1000).toISOString();
    const ev = (s, type, data) => ({ ts: iso(s), type, data });
    const convId = 'f9100001-1111-4222-8333-444455550001';
    const subCid = 'f9100001-1111-4222-8333-444455550002';
    const judgeCid = 'f9100001-1111-4222-8333-444455550003';
    const run1 = '20261221_100000_mc_run1';
    const run2 = '20261221_100500_mc_run2';

    const writeRunEvs = (rid, evs) => {
      const dir = join(fakeRunsDir, rid);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'live_events.jsonl'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    };
    const writeTr = (cid, steps) => {
      const dir = join(fakeBrainDir, cid, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
    };

    writeRunEvs(run1, [
      ev(0, 'run_started', { parent_conversation_id: convId, raw_task: 'Unify mascots round 1', active_studios: ['code_strategy', 'apps_web_ui'], target_score: 93 }),
      ev(2, 'agent_started', { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'Focused Specialist · Mascot Consistency Unifier', conversation_id: subCid }),
      ev(6, 'agent_finished', { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'Focused Specialist · Mascot Consistency Unifier', conversation_id: subCid, ok: true, duration_s: 4 }),
      ev(7, 'agent_started', { agent_key: 'stage_2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' }),
      ev(10, 'agent_finished', { agent_key: 'stage_2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true, duration_s: 3 }),
      ev(11, 'agent_started', { agent_key: 'stage_3_r1_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Engineering & Audit Judge', conversation_id: judgeCid }),
      ev(12, 'agent_finished', { agent_key: 'stage_3_r1_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Engineering & Audit Judge', conversation_id: judgeCid, ok: true, duration_s: 1 }),
      ev(13, 'round_judged', { round: 1, min_score: 95, avg_score: 95, verdicts: [{ judge: 'Engineering & Audit Judge', score: 95, blocking_issues: [], verdict: 'APPROVE' }] }),
      ev(14, 'run_finished', { best_min_score: 95, best_avg_score: 95, status: 'done' }),
    ]);

    writeRunEvs(run2, [
      ev(30, 'run_started', { parent_conversation_id: convId, raw_task: 'Unify mascots round 2', active_studios: ['code_strategy', 'apps_web_ui'], target_score: 93 }),
      ev(32, 'agent_started', { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Security Audit' }),
      ev(35, 'agent_finished', { agent_key: 'stage_2_compete_1', stage_id: 'stage_2_compete', role: 'W1 · Security Audit', ok: true, duration_s: 3 }),
      ev(36, 'agent_started', { agent_key: 'stage_3_r1_improve', stage_id: 'stage_3_r1_improve', role: 'Surgical Improver' }),
      ev(39, 'agent_finished', { agent_key: 'stage_3_r1_improve', stage_id: 'stage_3_r1_improve', role: 'Surgical Improver', ok: true, duration_s: 3 }),
      ev(40, 'agent_started', { agent_key: 'stage_3_r1_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge' }),
      ev(41, 'agent_started', { agent_key: 'stage_3_r1_j2', stage_id: 'stage_3_r1_judge', role: "R1 · World Benchmark & Devil's Advocate" }),
      ev(42, 'agent_finished', { agent_key: 'stage_3_r1_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical & Proof Judge', ok: true, duration_s: 2, judge_partial: { judge: 'R1 · Technical & Proof Judge', score: 96, blocking_issues: [] } }),
      ev(43, 'agent_finished', { agent_key: 'stage_3_r1_j2', stage_id: 'stage_3_r1_judge', role: "R1 · World Benchmark & Devil's Advocate", ok: true, duration_s: 2 }),
      ev(44, 'round_judged', { round: 1, min_score: 94, avg_score: 95, verdicts: [
        { judge: 'R1 · Technical & Proof Judge', score: 96, blocking_issues: [], verdict: 'APPROVE' },
        { judge: "R1 · World Benchmark & Devil's Advocate", score: 94, blocking_issues: [], verdict: 'APPROVE' },
      ] }),
      ev(45, 'run_finished', { best_min_score: 94, best_avg_score: 95, status: 'done' }),
    ]);

    const snap1 = core.getRunSnapshot(run1);
    ok(snap1);
    const unifierR1 = snap1.agents.find((a) => a.id === 'stage_2_compete_1');
    const synthR1 = snap1.agents.find((a) => a.id === 'stage_2_synth');
    const judgeR1 = snap1.agents.find((a) => a.id === 'stage_3_r1_j1');
    eq(synthR1?.mascot_key, 'fusionneur');
    eq(judgeR1?.mascot_key, 'juge_tech');
    eq(snap1.verdicts[0]?.mascot_key, 'juge_tech', 'verdict without R1 prefix must mirror judge agent mascot_key');
    eq(snap1.verdicts[0]?.conversation_id, judgeCid, 'verdict without R1 prefix must mirror judge conversation_id');

    // Every agent, task, verdict, and board post in run1 & run2 must carry valid canonical mascot_key matching its owner
    for (const s of [snap1, core.getRunSnapshot(run2)]) {
      const agById = new Map(s.agents.map((a) => [a.id, a]));
      for (const a of s.agents) ok(VALID_SET.has(a.mascot_key), `agent ${a.id} missing valid mascot_key`);
      for (const t of s.tasks) {
        ok(VALID_SET.has(t.mascot_key), `task ${t.id} missing valid mascot_key`);
        if (agById.has(t.id)) eq(t.mascot_key, agById.get(t.id).mascot_key, `task ${t.id} mascot_key must equal agent mascot_key`);
      }
      for (const v of s.verdicts) ok(VALID_SET.has(v.mascot_key), `verdict ${v.judge} missing valid mascot_key`);
      for (const bp of s.board_posts) {
        ok(VALID_SET.has(bp.mascot_key), `board_post ${bp.id} missing valid mascot_key`);
        if (bp.author_role !== 'Orchestrator' && agById.has(bp.author_id)) {
          eq(bp.mascot_key, agById.get(bp.author_id).mascot_key, `board_post ${bp.id} must match agent ${bp.author_id}`);
        }
      }
    }

    // Continuous chat merges run1 (historical) + run2 (latest) and preserves historical mascot_key across hist_1_ id rename
    const contSnap = core.buildContinuousChatSnapshot(convId, [
      { run_id: run1, updated_at: iso(14) },
      { run_id: run2, updated_at: iso(45) },
    ]);
    const histUnifier = contSnap.agents.find((a) => a.conversation_id === subCid);
    ok(histUnifier && histUnifier.is_historical && histUnifier.id.startsWith('hist_'), 'run1 specialist must be historical with hist_ prefix');
    eq(histUnifier.mascot_key, unifierR1.mascot_key, 'historical hist_ rename must preserve exact original mascot_key');
    eq(contSnap.previous_jury_runs[0]?.verdicts[0]?.mascot_key, 'juge_tech', 'previous_jury_runs verdict must preserve canonical mascot_key');

    // Reactivating subCid via send_message in a follow-up turn with a DIFFERENT conversation title must preserve unifierR1.mascot_key!
    writeTr(subCid, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(2), content: 'Unify mascots' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(85), content: 'Checking follow-up', tool_calls: [{ name: 'read_file', args: { Path: 'ui/app.js' } }] },
    ]);
    writeTr(convId, [
      { step_index: 1, type: 'USER_INPUT', created_at: iso(80), content: '<USER_REQUEST>Follow-up check on mascots</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(82),
        tool_calls: [
          { name: 'send_message', args: { Recipient: subCid, Message: 'Verify one more edge case' } },
          { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Verify follow-up edge case', status: 'in_progress' }]) } },
        ],
      },
    ]);
    const reactSnap = core.buildContinuousChatSnapshot(convId, [
      { run_id: run1, updated_at: iso(14) },
      { run_id: run2, updated_at: iso(45) },
    ]);
    const promoted = reactSnap.agents.find((a) => a.conversation_id === subCid && !a.is_historical);
    ok(promoted, 'reactivated subagent must be promoted back to active');
    eq(promoted.mascot_key, unifierR1.mascot_key, 'reactivated agent must keep exact original mascot_key');
    const followTask = reactSnap.tasks.find((t) => String(t.title || '').includes('Verify follow-up'));
    eq(followTask?.mascot_key, unifierR1.mascot_key, 'follow-up task for reactivated agent must keep exact canonical mascot_key');
    const followPost = reactSnap.board_posts.find((p) => p.author_conversation_id === subCid && Date.parse(p.ts || '') >= Date.parse(iso(80)));
    if (followPost) eq(followPost.mascot_key, unifierR1.mascot_key, 'follow-up board post for reactivated agent must match');

    // Demo snapshots carry canonical mascot_key everywhere across all 4 phases
    for (const step of [2, 16, 28, 42]) {
      const demo = core.buildDemoRunSnapshot(step);
      const dById = new Map(demo.agents.map((a) => [a.id, a]));
      for (const a of demo.agents) ok(VALID_SET.has(a.mascot_key));
      for (const t of demo.tasks) eq(t.mascot_key, dById.get(t.id)?.mascot_key);
      for (const v of demo.verdicts) ok(VALID_SET.has(v.mascot_key));
      for (const bp of demo.board_posts) {
        if (dById.has(bp.author_id)) eq(bp.mascot_key, dById.get(bp.author_id).mascot_key);
      }
    }
  });

  it('(c) enforces identical rendered mascot sprites across Overview, Dynamic Island, GOAL tasks, Members, Graph, Jury & awake/sleep states', () => {
    const { ui, hooks, nodes } = loadFullUiHarness();
    const baseMs = Date.now() - 60000;
    const iso = (s) => new Date(baseMs + s * 1000).toISOString();
    const ev = (s, type, data) => ({ ts: iso(s), type, data });
    const runId = '20261221_101500_mc_ui_views';
    const dir = join(fakeRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'live_events.jsonl'),
      [
        ev(0, 'run_started', { raw_task: 'Cross-view mascot parity proof', active_studios: ['code_strategy', 'apps_web_ui'], target_score: 93 }),
        ev(2, 'agent_started', { agent_key: 's2_unifier', stage_id: 'stage_2_compete', role: 'Focused Specialist · Mascot Consistency Unifier' }),
        ev(5, 'agent_finished', { agent_key: 's2_unifier', stage_id: 'stage_2_compete', role: 'Focused Specialist · Mascot Consistency Unifier', ok: true, duration_s: 3 }),
        ev(6, 'agent_started', { agent_key: 's2_audit', stage_id: 'stage_2_compete', role: 'W1 · Security Audit' }),
        ev(9, 'agent_finished', { agent_key: 's2_audit', stage_id: 'stage_2_compete', role: 'W1 · Security Audit', ok: true, duration_s: 3 }),
        ev(10, 'agent_started', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator' }),
        ev(12, 'agent_finished', { agent_key: 's2_synth', stage_id: 'stage_2_synth', role: 'Lead Integrator', ok: true, duration_s: 2 }),
        ev(13, 'agent_started', { agent_key: 's3_imp', stage_id: 'stage_3_r1_improve', role: 'Surgical Improver' }),
        ev(14, 'agent_started', { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Engineering & Audit Judge' }),
        ev(15, 'agent_started', { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: "R1 · World Benchmark & Devil's Advocate" }),
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const liveSnap = core.getRunSnapshot(runId);
    hooks.state.snap = liveSnap;
    hooks.state.tasksOpen = true;
    hooks.renderGoalCard(liveSnap);
    hooks.renderAgentGroups(liveSnap);
    hooks.renderMembersTab(liveSnap);
    hooks.renderJury(liveSnap);
    hooks.graphCtrl.update(liveSnap);

    const goalHtml = nodes.get('goalCard').innerHTML;
    const overviewHtml = nodes.get('agentGroups').innerHTML;
    const membersHtml = nodes.get('membersRoot').innerHTML;
    const juryLiveHtml = nodes.get('juryTimeline').innerHTML;
    const graphSvg = nodes.get('arenaGraphSvg').innerHTML;
    const graphMsgHtml = nodes.get('graphMessageCard').innerHTML;
    hooks.graphCtrl.setViewMode('network');
    const graphNetSvg = nodes.get('arenaGraphSvg').innerHTML;

    // 1. Dynamic Island matches active agent canonical mascot_key
    const islandPayload = hooks.buildFocusIslandPayload(liveSnap);
    ok(islandPayload.agent, 'Dynamic Island must pick an active agent');
    eq(islandPayload.mascot.key, islandPayload.agent.mascot_key, 'Dynamic Island mascot must equal active agent canonical mascot_key');
    eq(extractMascotKeyFromUrl(islandPayload.mascot.src), islandPayload.agent.mascot_key);

    // 2. Every real agent renders the EXACT same mascot animal in GOAL task chip, Members row, Graph node, and (if active) Overview
    for (const ag of liveSnap.agents) {
      const expected = ag.mascot_key;
      const goalRe = new RegExp(`data-click-agent="${ag.id}"[^>]*><img src="([^"]+)"`);
      const gm = goalHtml.match(goalRe);
      ok(gm, `GOAL card must render button for ${ag.id}`);
      eq(extractMascotKeyFromUrl(gm[1]), expected, `GOAL task chip mismatch for ${ag.id}`);

      const memRe = new RegExp(`data-row-wrap="${ag.id}"[\\s\\S]*?<img src="([^"]+)"`);
      const mm = membersHtml.match(memRe);
      ok(mm, `Members tab must render row for ${ag.id}`);
      eq(extractMascotKeyFromUrl(mm[1]), expected, `Members tab mismatch for ${ag.id}`);
      if (ag.status === 'running') {
        eq(mm[1].includes('_sleep'), false, `running agent ${ag.id} must use awake sprite`);
      } else {
        ok(mm[1].includes(`px_${expected}_sleep.webp`), `inactive/done agent ${ag.id} must use same-species _sleep sprite, got ${mm[1]}`);
      }

      const graphRe = new RegExp(`data-g-agent="${ag.id}"[\\s\\S]*?<image href="([^"]+)"`);
      const grm = graphSvg.match(graphRe);
      ok(grm, `Graph Steps SVG must render node for ${ag.id}`);
      eq(extractMascotKeyFromUrl(grm[1]), expected, `Graph Steps SVG mismatch for ${ag.id}`);
      const netm = graphNetSvg.match(graphRe);
      ok(netm, `Graph Network SVG must render node for ${ag.id}`);
      eq(extractMascotKeyFromUrl(netm[1]), expected, `Graph Network SVG mismatch for ${ag.id}`);

      if (ag.status === 'running') {
        const ovRe = new RegExp(`data-row-wrap="${ag.id}"[\\s\\S]*?<img src="([^"]+)"`);
        const om = overviewHtml.match(ovRe);
        ok(om, `Overview must render active agent ${ag.id}`);
        eq(extractMascotKeyFromUrl(om[1]), expected, `Overview mismatch for ${ag.id}`);
      }
    }
    const msgOpenMatch = graphMsgHtml.match(/data-graph-open-chat="([^"]+)"/);
    const msgImgMatch = graphMsgHtml.match(/<span class="msg-av"[^>]*>[\s\S]*?<img src="([^"]+)"/);
    if (msgOpenMatch && msgImgMatch) {
      const focusOwner = liveSnap.agents.find((a) => a.id === msgOpenMatch[1]);
      ok(focusOwner, 'Graph message card must reference a valid agent');
      eq(extractMascotKeyFromUrl(msgImgMatch[1]), focusOwner.mascot_key, 'Graph message card mascot must match focused agent');
    }

    // 3. Jury live rows (verdicts empty) match judge agents' canonical mascot_key
    ok(juryLiveHtml.includes('px_juge_tech.webp'), 'live Technical/Audit Judge row must render awake juge_tech');
    ok(juryLiveHtml.includes('px_avocat_diable.webp'), 'live Devil Advocate row must render awake avocat_diable');

    // 4. Finalized verdicts + Jury History bubble match the EXACT same judge mascots in sleeping state
    const doneSnap = {
      ...liveSnap,
      status: 'done',
      agents: liveSnap.agents.map((a) => ({ ...a, status: 'done' })),
      verdicts: [
        { judge: 'R1 · Engineering & Audit Judge', score: 96, mascot_key: 'juge_tech', blocking_issues: [], verdict: 'APPROVE' },
        { judge: "R1 · World Benchmark & Devil's Advocate", score: 95, mascot_key: 'avocat_diable', blocking_issues: [], verdict: 'APPROVE' },
      ],
      previous_jury_runs: [
        {
          run_id: 'prev_run_1',
          run_number: 1,
          title: 'Prior run',
          min_score: 94,
          rounds_count: 1,
          approved: true,
          verdicts: [
            { judge: 'Engineering & Audit Judge', score: 95, mascot_key: 'juge_tech', blocking_issues: [], verdict: 'APPROVE' },
            { judge: "World Benchmark & Devil's Advocate", score: 94, mascot_key: 'avocat_diable', blocking_issues: [], verdict: 'APPROVE' },
          ],
        },
      ],
    };
    hooks.state.snap = doneSnap;
    hooks.state.juryHistoryOpen = true;
    hooks.state.juryHistoryRunOpen = { prev_run_1: true };
    hooks.state.lastJuryTimelineHtml = '';
    hooks.state.lastJuryHistorySig = '';
    hooks.renderJury(doneSnap);
    const juryDoneHtml = nodes.get('juryTimeline').innerHTML;
    const juryHistHtml = nodes.get('juryHistorySection').innerHTML;
    ok(juryDoneHtml.includes('px_juge_tech_sleep.webp'), 'done Jury verdict must render sleeping juge_tech');
    ok(juryDoneHtml.includes('px_avocat_diable_sleep.webp'), 'done Jury verdict must render sleeping avocat_diable');
    ok(juryHistHtml.includes('px_juge_tech_sleep.webp'), 'Jury history must render sleeping juge_tech');
    ok(juryHistHtml.includes('px_avocat_diable_sleep.webp'), 'Jury history must render sleeping avocat_diable');
  });

  it('(d) verifies all 12 VALID_MASCOT_KEYS have coherent awake/webm/sleep sprites, bundle parity, zero dashes & zero personal paths', () => {
    const mascotsDir = join(pluginRoot, 'assets', 'mascots');
    const bundleHtml = readFileSync(bundleHtmlPath, 'utf8');
    const mMatch = bundleHtml.match(/window\.ARENA_MASCOTS=(\{[\s\S]*?\});window\.ARENA_MASCOT_VIDEOS=/);
    ok(mMatch, 'ui/foxswarm.html must embed window.ARENA_MASCOTS');
    const embedded = JSON.parse(mMatch[1]);

    for (const k of VALID_SET) {
      ok(existsSync(join(mascotsDir, `px_${k}.webp`)), `missing awake sprite px_${k}.webp`);
      ok(typeof embedded[k] === 'string' && embedded[k].startsWith('data:image/webp;base64,'), `bundle missing awake key ${k}`);
      if (k !== 'repos') {
        ok(existsSync(join(mascotsDir, `px_${k}_sleep.webp`)), `missing sleeping sprite px_${k}_sleep.webp`);
        ok(existsSync(join(mascotsDir, `px_${k}.webm`)), `missing animated video px_${k}.webm`);
        ok(typeof embedded[`${k}_sleep`] === 'string' && embedded[`${k}_sleep`].startsWith('data:image/webp;base64,'), `bundle missing sleep key ${k}_sleep`);
        neq(embedded[`${k}_sleep`], embedded.repos, `${k}_sleep must never alias repos koala`);
      }
    }

    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const backendSrc = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    for (const tok of ['normalizeRoleForMascotHash', 'isNonJudgeMascotStage', 'mascotMetaForKey', 'packMascotByKey']) {
      ok(appJs.includes(tok) && bundleHtml.includes(tok), `bundle parity missing "${tok}"`);
    }
    ok(graphJs.includes('focusAg.mascot_key') && bundleHtml.includes('focusAg.mascot_key'), 'graph.js bundle parity missing mascot_key');
    ok(backendSrc.includes('export function resolveAgentMascotKey') && backendSrc.includes('export function resolveJudgeMascotKey'));

    const longDashRe = /[\u2013\u2014]/;
    const personalPathRe = /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!dev\b)[A-Za-z0-9._-]+|\/Users\/(?!dev\b)[A-Za-z0-9._-]+)/;
    for (const [label, txt] of [
      ['shared/backend_core.mjs', backendSrc],
      ['ui/app.js', appJs],
      ['ui/graph.js', graphJs],
      ['ui/foxswarm.html', bundleHtml],
    ]) {
      eq(longDashRe.test(txt), false, `${label} must contain zero em-dashes/en-dashes`);
      eq(personalPathRe.test(txt), false, `${label} must contain zero personal paths`);
    }
  });
});

// =========================================================================
// FoxSwarm v1.3.1: Security (H1-H4, M2, M8), Speed (H8, H9, H11),
// Global Switcher (C3), UI Parity (H12, H5), Fluidity (H10, M5) & WCAG A11y (H13, M6)
// =========================================================================
describe('FoxSwarm v1.3.1 - Security (H1-H4, M2, M8), Speed (H8, H9, H11), Global Switcher (C3), Parity (H12, H5), Fluidity (H10, M5) & A11y (H13, M6)', () => {
  const eq = assert.strictEqual;
  const neq = assert.notStrictEqual;
  const deq = assert.deepStrictEqual;
  const ok = assert.ok;
  const MINI_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2XcAAAAASUVORK5CYII=',
    'base64'
  );
  const subEnv = () => ({
    ...process.env,
    FOXSWARM_BRAIN_DIR: fakeBrainDir,
    FOXSWARM_RUNS_DIR: fakeRunsDir,
    FOXSWARM_PREFS_FILE: fakePrefsFile,
  });

  const findFreePortV131 = () =>
    new Promise((resolvePort, rejectPort) => {
      const srv = createNetServer();
      srv.unref();
      srv.on('error', rejectPort);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolvePort(port));
      });
    });

  const stopChildV131 = async (child) => {
    if (!child || child.exitCode !== null || child.killed) return;
    try { child.kill(); } catch {}
    await Promise.race([
      once(child, 'exit').catch(() => {}),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  };

  const waitHealthyV131 = async (child, port, getStderr) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Sidecar exited early (${child.exitCode}): ${getStderr()}`);
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.status === 200) {
          const j = await r.json();
          if (j?.ok) return;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 70));
    }
    throw new Error(`Sidecar health timeout on port ${port}: ${getStderr()}`);
  };

  const scanBal = (src, openIdx, openCh = '{', closeCh = '}') => {
    let depth = 0, i = openIdx, q = null, lc = false, bc = false, inRe = false, inCls = false, prev = '';
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1];
      if (lc) { if (ch === '\n') lc = false; i++; continue; }
      if (bc) { if (ch === '*' && nx === '/') { bc = false; i += 2; continue; } i++; continue; }
      if (inRe) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inCls = true;
        else if (ch === ']') inCls = false;
        else if (ch === '/' && !inCls) { inRe = false; prev = '/'; }
        i++; continue;
      }
      if (q) { if (ch === '\\') { i += 2; continue; } if (ch === q) { q = null; prev = ch; } i++; continue; }
      if (ch === '/' && nx === '/') { lc = true; i += 2; continue; }
      if (ch === '/' && nx === '*') { bc = true; i += 2; continue; }
      if (ch === '/' && '(=,:![!&|?{};\n'.includes(prev)) { inRe = true; inCls = false; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; i++; continue; }
      if (ch === openCh) depth++;
      else if (ch === closeCh) { depth--; if (depth === 0) return i + 1; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    return -1;
  };

  const extractFnV131 = (src, name) => {
    const m = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
    if (!m) return null;
    const pEnd = scanBal(src, m.index + m[0].length - 1, '(', ')');
    const ob = pEnd > -1 ? src.indexOf('{', pEnd) : -1;
    const end = ob > -1 ? scanBal(src, ob, '{', '}') : -1;
    if (end <= ob) return null;
    return src.slice(m.index, end).replace(/^export\s+/, '');
  };

  const collectTransitiveFnsV131 = (src, roots) => {
    const seen = new Map();
    const queue = [...roots];
    while (queue.length) {
      const fn = queue.shift();
      if (seen.has(fn)) continue;
      const code = extractFnV131(src, fn);
      if (!code) continue;
      seen.set(fn, code);
      for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
        const dep = m[1];
        if (!seen.has(dep) && dep !== fn) queue.push(dep);
      }
    }
    return [...seen.values()].join('\n');
  };

  const writeRunV131 = (runId, events, extraState = null) => {
    const dir = join(fakeRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    if (extraState) {
      writeFileSync(join(dir, 'arena_state.json'), JSON.stringify(extraState), 'utf8');
    }
    writeFileSync(join(dir, 'live_events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return dir;
  };

  const loadV131UiHarness = (opts = {}) => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const nodes = new Map();
    const reducedMotion = Boolean(opts.reducedMotion);
    const makeClassList = (init = []) => {
      const s = new Set(init);
      return {
        add: (...xs) => xs.forEach((c) => c && s.add(c)),
        remove: (...xs) => xs.forEach((c) => s.delete(c)),
        toggle: (c, f) => (f === undefined ? (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) : f ? (s.add(c), true) : (s.delete(c), false)),
        contains: (c) => s.has(c),
        toString: () => Array.from(s).join(' '),
      };
    };
    const matchesSel = (el, sel) => {
      if (!el || !sel) return false;
      const parts = sel.split(',').map((p) => p.trim()).filter(Boolean);
      return parts.some((p) => {
        if (p.startsWith('#')) return el.id === p.slice(1);
        if (p.startsWith('.')) return el.classList.contains(p.slice(1));
        if (p.startsWith('[')) {
          const inner = p.slice(1, -1);
          const [k, v] = inner.split('=');
          const got = el.getAttribute(k.trim());
          if (v === undefined) return got !== null;
          return got === v.trim().replace(/^["']|["']$/g, '');
        }
        return String(el.tagName || '').toLowerCase() === p.toLowerCase();
      });
    };
    const walkChildren = (root, pred, out = []) => {
      for (const ch of root.children || []) {
        if (pred(ch)) out.push(ch);
        walkChildren(ch, pred, out);
      }
      return out;
    };
    const doc = {
      documentElement: null,
      body: null,
      hidden: false,
      title: 'FoxSwarm',
      activeElement: null,
      _listeners: new Map(),
      getElementById: (id) => nodes.get(id) || null,
      querySelector: (sel) => {
        for (const el of nodes.values()) {
          if (matchesSel(el, sel)) return el;
          const hit = walkChildren(el, (c) => matchesSel(c, sel))[0];
          if (hit) return hit;
        }
        return null;
      },
      querySelectorAll: (sel) => {
        const res = [];
        for (const el of nodes.values()) {
          if (matchesSel(el, sel)) res.push(el);
          walkChildren(el, (c) => matchesSel(c, sel), res);
        }
        return res;
      },
      createElement: (tag) => makeEl('', [], tag),
      addEventListener(t, fn) {
        if (!this._listeners.has(t)) this._listeners.set(t, []);
        this._listeners.get(t).push(fn);
      },
      removeEventListener() {},
      dispatchKey(evObj) {
        for (const fn of this._listeners.get('keydown') || []) fn(evObj);
      },
    };
    function makeEl(id = '', initCls = [], tag = 'div') {
      let _innerHTML = '';
      let _textContent = '';
      const el = {
        id,
        tagName: String(tag || 'div').toUpperCase(),
        style: { setProperty() {} },
        dataset: {},
        value: '',
        disabled: false,
        hidden: false,
        checked: false,
        clientWidth: 720,
        offsetLeft: 0,
        offsetWidth: 72,
        parentElement: null,
        children: [],
        attrs: new Map(),
        _listeners: new Map(),
        classList: makeClassList(initCls),
        get childElementCount() { return this.children.length; },
        get innerHTML() { return _innerHTML; },
        set innerHTML(v) {
          _innerHTML = String(v ?? '');
          if (_innerHTML === '') this.children = [];
        },
        get textContent() { return _textContent; },
        set textContent(v) {
          _textContent = String(v ?? '');
          if (_textContent !== '' || this.children.length) {
            this.children = [];
            _innerHTML = '';
          }
        },
        setAttribute(k, v) {
          this.attrs.set(k, String(v));
          if (k === 'id' && v) { this.id = String(v); nodes.set(this.id, this); }
          if (k === 'class') String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
        },
        getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
        removeAttribute(k) { this.attrs.delete(k); },
        hasAttribute(k) { return this.attrs.has(k); },
        addEventListener(t, fn) {
          if (!this._listeners.has(t)) this._listeners.set(t, []);
          this._listeners.get(t).push(fn);
        },
        removeEventListener() {},
        appendChild(ch) {
          if (ch) { ch.parentElement = this; this.children.push(ch); }
          return ch;
        },
        removeChild(ch) {
          const idx = this.children.indexOf(ch);
          if (idx >= 0) this.children.splice(idx, 1);
          return ch;
        },
        replaceChildren(...kids) {
          this.children = [];
          for (const k of kids) if (k && typeof k === 'object') this.appendChild(k);
        },
        remove() {
          if (this.parentElement) this.parentElement.removeChild(this);
        },
        querySelector(sel) { return walkChildren(this, (c) => matchesSel(c, sel))[0] || null; },
        querySelectorAll(sel) { return walkChildren(this, (c) => matchesSel(c, sel)); },
        closest(sel) {
          for (let cur = this; cur; cur = cur.parentElement) {
            if (matchesSel(cur, sel)) return cur;
          }
          return null;
        },
        contains(target) {
          if (target === this) return true;
          return walkChildren(this, (c) => c === target).length > 0;
        },
        matches(sel) { return matchesSel(this, sel); },
        getBoundingClientRect: () => ({ width: 720, height: 32, left: 0, top: 0 }),
        focus() { doc.activeElement = this; },
        blur() { if (doc.activeElement === this) doc.activeElement = null; },
        pause() {},
        play() { return Promise.resolve(); },
        load() {},
      };
      return el;
    }
    doc.documentElement = makeEl('html', [], 'html');
    doc.body = makeEl('body', [], 'body');
    const initIds = [
      'headerRow', 'sessionTitleWrap', 'sessionTitle', 'runSwitcherPopover', 'modeBadge', 'livePill', 'liveStatus', 'liveLabel',
      'goalCard', 'goalCardShell', 'tasksToggleBtn', 'tasksCollapse',
      'agentGroups', 'membersRoot', 'juryTimeline', 'juryCurveCard',
      'juryHistorySection', 'juryFinalRender', 'juryFinalRenderShell', 'juryFinalSwitch', 'juryFinalMeta', 'juryFinalStage', 'juryFinalImgBtn', 'juryFinalImg', 'juryFinalVideoWrap', 'juryFinalVideo', 'juryFinalError', 'renderLightboxSwitch',
      'juryChatBox', 'juryChatShell', 'juryNotesList', 'juryComposer',
      'juryNoteInput', 'jurySendBtn', 'juryAttachBtn', 'juryAttachInput',
      'juryPinTimeBtn', 'juryAttachPreview', 'renderLightbox', 'lightboxBody',
      'lightboxClose', 'lightboxTitle', 'chatDrawer', 'chatDrawerClose',
      'heroCard', 'heroCardShell', 'focusIsland', 'focusIslandShell',
      'focusTile', 'focusTitle', 'focusMeta', 'focusDetail',
      'focusActiveBadge', 'focusActionLabelText', 'focusClock', 'focusNeedsCue', 'focusActionLink',
      'arenaGraphSvg', 'graphStage', 'graphMessageCard', 'graphLegend', 'graphEmptyNote', 'graphEmptyMascot',
      'panel-overview', 'panel-members', 'panel-graph', 'panel-jury',
      'tab-overview', 'tab-members', 'tab-graph', 'tab-jury', 'tabIndicator',
      'emptyFoxImg', 'appShell', 'emptyShell', 'liveAnnouncer',
    ];
    for (const id of initIds) {
      const initCls = id === 'goalCardShell' || id === 'focusIslandShell'
        ? ['is-open']
        : id === 'panel-overview' || id === 'panel-graph'
          ? ['panel', 'is-active']
          : id.startsWith('panel-')
            ? ['panel']
            : id === 'tab-overview'
              ? ['tab', 'is-active']
              : id.startsWith('tab-')
                ? ['tab']
                : [];
      const tag = id === 'sessionTitle' ? 'h1' : id === 'arenaGraphSvg' ? 'svg' : 'div';
      nodes.set(id, makeEl(id, initCls, tag));
    }
    nodes.get('headerRow').appendChild(nodes.get('sessionTitleWrap'));
    nodes.get('sessionTitleWrap').appendChild(nodes.get('sessionTitle'));
    nodes.get('sessionTitleWrap').appendChild(nodes.get('runSwitcherPopover'));
    nodes.get('juryFinalRender').appendChild(nodes.get('juryFinalSwitch'));
    nodes.get('juryFinalRender').appendChild(nodes.get('juryFinalMeta'));
    nodes.get('juryFinalRender').appendChild(nodes.get('juryFinalStage'));
    nodes.get('graphStage').appendChild(nodes.get('arenaGraphSvg'));
    nodes.get('juryChatBox').appendChild(nodes.get('juryNotesList'));
    nodes.get('juryChatBox').appendChild(nodes.get('juryComposer'));
    nodes.get('juryComposer').appendChild(nodes.get('juryNoteInput'));
    nodes.get('juryComposer').appendChild(nodes.get('jurySendBtn'));

    const serializeEl = (el) => {
      if (!el) return '';
      const childStr = (el.children || [])
        .map((c) => {
          const attrs = [...(c.attrs?.entries() || [])].map(([k, v]) => ` ${k}="${v}"`).join('');
          const valAttr = c.value && !c.attrs?.has('value') ? ` value="${c.value}"` : '';
          const tag = String(c.tagName || 'div').toLowerCase();
          return `<${tag}${attrs}${valAttr}>${serializeEl(c)}</${tag}>`;
        })
        .join('');
      return `${el.innerHTML || ''}${el.textContent || ''}${childStr}`;
    };

    const stFnNames = [];
    for (const m of appJs.matchAll(/function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/g)) {
      const ob = m.index + m[0].length - 1;
      const end = scanBal(appJs, ob, '{', '}');
      if (end > ob && !/^(?:boot|init|bind)/i.test(m[1])) {
        const body = appJs.slice(ob, end);
        if (body.includes("'sessionTitle'") || body.includes('"sessionTitle"')) {
          stFnNames.push(m[1]);
        }
      }
    }
    const bridgeStub = opts.bridge || {
      mode: opts.bridgeMode || 'http',
      getMode: () => opts.bridgeMode || 'http',
      init: async () => {},
      listRuns: async () => ({ runs: [], uiPrefs: {} }),
      getRun: async () => null,
      savePrefs: async () => ({}),
    };
    const win = {
      location: { search: opts.search || '', href: `http://127.0.0.1/${opts.search || ''}` },
      ArenaBridge: bridgeStub,
      __ARENA_VIDEO_MASCOTS__: opts.videoMascots || undefined,
      ARENA_MASCOT_VIDEOS: opts.videoMascots || undefined,
      ARENA_MASCOTS: opts.arenaMascots || undefined,
      matchMedia: (q) => ({
        matches: /prefers-reduced-motion/i.test(String(q || '')) ? reducedMotion : false,
        addEventListener() {},
        removeEventListener() {},
      }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (fn) => { fn(0); return 1; },
      cancelAnimationFrame() {},
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
      getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '', color: '', paddingLeft: '8', paddingRight: '8' }),
      scrollTo() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    const hookBlock = `\n  window.__v131Hooks = {\n` +
      `    state,\n` +
      `    renderGoalCard: typeof renderGoalCard === 'function' ? renderGoalCard : null,\n` +
      `    renderAgentGroups: typeof renderAgentGroups === 'function' ? renderAgentGroups : null,\n` +
      `    renderMembersTab: typeof renderMembersTab === 'function' ? renderMembersTab : null,\n` +
      `    renderJury: typeof renderJury === 'function' ? renderJury : null,\n` +
      `    renderFinalRender: typeof renderFinalRender === 'function' ? renderFinalRender : null,\n` +
      `    renderJuryChat: typeof renderJuryChat === 'function' ? renderJuryChat : null,\n` +
      `    renderHeader: typeof renderHeader === 'function' ? renderHeader : null,\n` +
      `    toggleRunSwitcher: typeof toggleRunSwitcher === 'function' ? toggleRunSwitcher : null,\n` +
      `    renderAll: typeof renderAll === 'function' ? renderAll : null,\n` +
      `    render: typeof render === 'function' ? render : null,\n` +
      `    applySnapshot: typeof applySnapshot === 'function' ? applySnapshot : null,\n` +
      `    setTab: typeof setTab === 'function' ? setTab : null,\n` +
      `    openLightbox: typeof openLightbox === 'function' ? openLightbox : null,\n` +
      `    closeLightbox: typeof closeLightbox === 'function' ? closeLightbox : null,\n` +
      `    buildFocusIslandPayload: typeof buildFocusIslandPayload === 'function' ? buildFocusIslandPayload : null,\n` +
      `    dirtyTabs: typeof dirtyTabs !== 'undefined' ? dirtyTabs : null,\n` +
      `    graphCtrl: typeof graphCtrl !== 'undefined' ? graphCtrl : null,\n` +
      `    sessionTitleFns: [${stFnNames.map((n) => `typeof ${n} === 'function' ? ${n} : null`).join(', ')}].filter(Boolean),\n` +
      `  };\n})();\n`;
    const patchedApp = appJs.replace(/\r?\n  boot\(\);\r?\n\}\)\(\);\s*$/, hookBlock);
    const sb = {
      window: win,
      document: doc,
      console,
      navigator: { userAgent: 'node-test' },
      location: win.location,
      matchMedia: win.matchMedia,
      localStorage: win.localStorage,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      setInterval: win.setInterval,
      clearInterval: win.clearInterval,
      getComputedStyle: win.getComputedStyle,
      CSS: { escape: (s) => String(s) },
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      URLSearchParams, URL, Intl, Date, Math, JSON, Map, Set, WeakMap, WeakSet, RegExp, Array, Object, String, Number, Boolean, Error, Promise,
    };
    win.window = win;
    win.document = doc;
    runInNewContext(graphJs, sb, { filename: 'ui/graph.js#v131' });
    runInNewContext(patchedApp, sb, { filename: 'ui/app.js#v131' });
    return { ui: win.FoxSwarmUi, hooks: win.__v131Hooks, nodes, win, doc, serializeEl };
  };

  it('(1) H1: rejects foreign convId in getAgentChat (backend + Sidecar HTTP) and enforces native Sidecar defaultConvId scoping on /api/run', async () => {
    const parentConvA = 'c1000001-1111-4111-8111-111111111101';
    const agentConvA = 'c1000001-1111-4111-8111-111111111102';
    const foreignConv = 'c1000001-1111-4111-8111-999999999999';
    const runA = '20261222_055100_h1_owned_run_a';
    const nowIso = new Date().toISOString();

    writeTranscript(parentConvA, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>/foxswarm Audit H1 boundary</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'Parent turn active.' },
    ]);
    writeTranscript(agentConvA, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: `[ARENA_TAG run=${runA} agent=s2_a1] Build owned module` },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'OWNED_AGENT_MESSAGE_OK' },
    ]);
    writeTranscript(foreignConv, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Private unrelated chat</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'FOREIGN_SECRET_DO_NOT_LEAK' },
    ]);
    writeRunV131(
      runA,
      [
        { ts: nowIso, type: 'run_started', data: { parent_conversation_id: parentConvA, raw_task: 'H1 security check', active_studios: ['code_strategy'] } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_a1', stage_id: 'stage_2_compete_1', role: 'W1 · Owned Worker', conversation_id: agentConvA } },
        { ts: nowIso, type: 'agent_finished', data: { agent_key: 's2_a1', stage_id: 'stage_2_compete_1', role: 'W1 · Owned Worker', conversation_id: agentConvA, ok: true } },
      ],
      { run_id: runA, parent_conversation_id: parentConvA, status: 'running', created_at: nowIso, updated_at: nowIso }
    );

    // Valid owned agent chat resolves cleanly
    const ownedChat = core.getAgentChat(runA, 's2_a1', agentConvA);
    eq(ownedChat.exists, true, 'owned agent conversation_id must load cleanly');
    ok(JSON.stringify(ownedChat.events || []).includes('OWNED_AGENT_MESSAGE_OK'));

    // Foreign convId not belonging to runA / chat_ / live_ MUST be rejected without leaking transcript
    for (const [rid, aid, cid] of [
      [runA, '', foreignConv],
      [runA, 's2_a1', foreignConv],
      [`chat_${parentConvA}`, '', foreignConv],
      [`live_${parentConvA}`, '', foreignConv],
    ]) {
      const res = core.getAgentChat(rid, aid, cid);
      const serialized = JSON.stringify(res || {});
      eq(serialized.includes('FOREIGN_SECRET_DO_NOT_LEAK'), false, `getAgentChat(${rid}, ${aid}, foreign) must NEVER leak foreign transcript`);
      if (aid === '') {
        eq(Boolean(res?.exists), false, `getAgentChat(${rid}, "", foreign) must reject foreign convId`);
        eq((res?.events || []).length, 0, `getAgentChat(${rid}, "", foreign) must return 0 events`);
      } else {
        neq(res?.conversation_id, foreignConv, `getAgentChat(${rid}, ${aid}, foreign) must not resolve to foreignConv`);
      }
    }

    // Live Sidecar HTTP /api/chat must also refuse foreign convId
    const port = await findFreePortV131();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      cwd: pluginRoot,
      env: subEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    try {
      await waitHealthyV131(child, port, () => stderr);
      const base = `http://127.0.0.1:${port}`;
      const okHttp = await fetch(`${base}/api/chat?runId=${encodeURIComponent(runA)}&agentId=s2_a1&convId=${encodeURIComponent(agentConvA)}`);
      eq(okHttp.status, 200);
      ok((await okHttp.text()).includes('OWNED_AGENT_MESSAGE_OK'));

      const badHttp = await fetch(`${base}/api/chat?runId=${encodeURIComponent(runA)}&convId=${encodeURIComponent(foreignConv)}`);
      const badTxt = await badHttp.text();
      eq(badTxt.includes('FOREIGN_SECRET_DO_NOT_LEAK'), false, 'Sidecar /api/chat must never leak foreign convId transcript');
      if (badHttp.status === 200) {
        const parsed = JSON.parse(badTxt);
        eq(Boolean(parsed?.exists), false, 'Sidecar /api/chat with foreign convId must return exists: false if 200');
      } else {
        ok(badHttp.status >= 400 && badHttp.status < 500, `Sidecar /api/chat with foreign convId must return 4xx, got ${badHttp.status}`);
      }
    } finally {
      await stopChildV131(child);
    }

    // Native Sidecar contract: main.mjs scopes /api/run to defaultConvId when active
    const sidecarSrc = readFileSync(sidecarMainPath, 'utf8');
    const runRouteIdx = sidecarSrc.indexOf("'/api/run'");
    ok(runRouteIdx >= 0, 'sidecar main.mjs must define /api/run route');
    const runRouteSlice = sidecarSrc.slice(runRouteIdx, runRouteIdx + 2400);
    ok(
      /defaultConvId/.test(runRouteSlice) || /isRun(?:Allowed|InScope|Scoped|InConversationScope)/.test(runRouteSlice),
      'native Sidecar /api/run handler must scope access to defaultConvId'
    );
    if (typeof core.isRunInConversationScope === 'function') {
      eq(core.isRunInConversationScope(runA, parentConvA), true);
      eq(core.isRunInConversationScope(runA, foreignConv), false);
    }
  });

  it('(2) H2 + M2 + M8: enforces read-only GET /api/prefs, CSRF-protected POST /api/prefs (X-FoxSwarm-CSRF: 1), Sidecar security headers & portable prefs/McpError', async () => {
    core.setUiPrefs({ showSubagents: false, hideInactive: false, graphView: 'steps' });

    const runId = '20261222_055200_h2_csrf_vis';
    const runDir = join(fakeRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const pngPath = join(runDir, 'render_preview.png');
    writeFileSync(pngPath, MINI_PNG);
    const nowIso = new Date().toISOString();
    writeRunV131(runId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'H2 CSRF probe', active_studios: ['apps_web_ui'] } },
      { ts: nowIso, type: 'final_render_ready', data: { round: 1, rendered_artifacts: [pngPath], artifacts: [pngPath], files: [pngPath], primary: pngPath } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Design Judge' } },
    ]);

    const port = await findFreePortV131();
    const child = spawn(process.execPath, [sidecarMainPath, '--standalone', '--port', String(port)], {
      cwd: pluginRoot,
      env: subEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    try {
      await waitHealthyV131(child, port, () => stderr);
      const base = `http://127.0.0.1:${port}`;
      const sameOriginNoCsrf = {
        'Content-Type': 'application/json',
        Origin: base,
        Referer: `${base}/`,
        'Sec-Fetch-Site': 'same-origin',
      };
      const sameOriginWithCsrf = { ...sameOriginNoCsrf, 'X-FoxSwarm-CSRF': '1' };

      // M2: Security headers on root HTML document
      const rootRes = await fetch(`${base}/`);
      eq(rootRes.status, 200);
      ok((rootRes.headers.get('content-security-policy') || '').length > 0, 'Sidecar GET / must emit Content-Security-Policy header');
      ok((rootRes.headers.get('x-frame-options') || '').length > 0, 'Sidecar GET / must emit X-Frame-Options header');
      eq((rootRes.headers.get('x-content-type-options') || '').toLowerCase(), 'nosniff', 'Sidecar GET / must emit X-Content-Type-Options: nosniff');

      // H2: GET /api/prefs with query params MUST stay strictly read-only
      const getMutAttempt = await fetch(`${base}/api/prefs?hideInactive=1&showSubagents=1&graphView=network`);
      eq(getMutAttempt.status, 200);
      const getMutJson = await getMutAttempt.json();
      const getMutPrefs = getMutJson.prefs || getMutJson;
      eq(getMutPrefs.hideInactive, false, 'GET /api/prefs?hideInactive=1 must NOT mutate hideInactive');
      eq(getMutPrefs.showSubagents, false, 'GET /api/prefs?showSubagents=1 must NOT mutate showSubagents');
      eq(getMutPrefs.graphView, 'steps', 'GET /api/prefs?graphView=network must NOT mutate graphView');
      eq(core.getUiPrefs().hideInactive, false, 'on-disk ui_prefs must remain untouched after GET /api/prefs');

      // H2: POST /api/prefs without X-FoxSwarm-CSRF: 1 MUST return 403
      const noHdr = await fetch(`${base}/api/prefs`, {
        method: 'POST',
        headers: sameOriginNoCsrf,
        body: JSON.stringify({ hideInactive: true, graphView: 'network' }),
      });
      eq(noHdr.status, 403, 'POST /api/prefs without X-FoxSwarm-CSRF: 1 must return 403');
      eq(core.getUiPrefs().hideInactive, false);

      // H2: POST /api/prefs with wrong CSRF value or cross-origin MUST return 403
      const badHdr = await fetch(`${base}/api/prefs`, {
        method: 'POST',
        headers: { ...sameOriginNoCsrf, 'X-FoxSwarm-CSRF': '0' },
        body: JSON.stringify({ hideInactive: true }),
      });
      eq(badHdr.status, 403, 'POST /api/prefs with X-FoxSwarm-CSRF: 0 must return 403');

      const crossOrigin = await fetch(`${base}/api/prefs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'X-FoxSwarm-CSRF': '1' },
        body: JSON.stringify({ hideInactive: true }),
      });
      eq(crossOrigin.status, 403, 'cross-origin POST /api/prefs must return 403 even with CSRF header');

      // H2: Valid POST /api/prefs WITH X-FoxSwarm-CSRF: 1 mutates & persists cleanly
      const validPost = await fetch(`${base}/api/prefs`, {
        method: 'POST',
        headers: sameOriginWithCsrf,
        body: JSON.stringify({ hideInactive: true, graphView: 'network' }),
      });
      eq(validPost.status, 200);
      const validJson = await validPost.json();
      const validPrefs = validJson.prefs || validJson;
      eq(validPrefs.hideInactive, true);
      eq(validPrefs.graphView, 'network');
      const verifyGet = await (await fetch(`${base}/api/prefs`)).json();
      const verifyPrefs = verifyGet.prefs || verifyGet;
      eq(verifyPrefs.hideInactive, true);
      eq(verifyPrefs.graphView, 'network');

      // Restore default prefs via valid POST
      const restoreRes = await fetch(`${base}/api/prefs`, {
        method: 'POST',
        headers: sameOriginWithCsrf,
        body: JSON.stringify({ hideInactive: false, showSubagents: false, graphView: 'steps' }),
      });
      eq(restoreRes.status, 200);

      // H2: Standalone POST/DELETE /api/jury-note ALSO reject missing X-FoxSwarm-CSRF: 1
      const noteNoCsrf = await fetch(`${base}/api/jury-note`, {
        method: 'POST',
        headers: sameOriginNoCsrf,
        body: JSON.stringify({ runId, text: 'Missing CSRF header' }),
      });
      eq(noteNoCsrf.status, 403, 'POST /api/jury-note without X-FoxSwarm-CSRF: 1 must return 403');

      const delNoCsrf = await fetch(`${base}/api/jury-note?runId=${encodeURIComponent(runId)}&noteId=fake_note`, {
        method: 'DELETE',
        headers: sameOriginNoCsrf,
      });
      eq(delNoCsrf.status, 403, 'DELETE /api/jury-note without X-FoxSwarm-CSRF: 1 must return 403');
    } finally {
      await stopChildV131(child);
    }

    // H2 client wiring & M8 portable prefs/McpError invariants
    const bridgeSrc = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const backendSrc = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    const mcpSrc = readFileSync(mcpServerPath, 'utf8');
    const sidecarSrc = readFileSync(sidecarMainPath, 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    ok(bridgeSrc.includes('X-FoxSwarm-CSRF') && bunHtml.includes('X-FoxSwarm-CSRF'), 'bridge_entry.mjs and bundle must send X-FoxSwarm-CSRF header');
    ok(/\/api\/prefs[\s\S]{0,220}POST|POST[\s\S]{0,220}\/api\/prefs/.test(bridgeSrc), 'bridge_entry.mjs must use POST /api/prefs');
    eq(/['"]Desktop['"]/.test(backendSrc), false, 'M8: shared/backend_core.mjs must not fall back to a Desktop path for PREFS_FILE');
    ok(backendSrc.includes('ui_prefs.json') && backendSrc.includes('foxswarm'), 'M8: PREFS_FILE must live under ~/.gemini/foxswarm/ui_prefs.json');
    ok(sidecarSrc.includes('SIGINT'), 'M2: Sidecar must handle SIGINT shutdown cleanly');
    ok(mcpSrc.includes('McpError') && /-32002/.test(mcpSrc), 'M8: MCP server must throw McpError(-32002) for missing resources');

    if (hasMcpSdk()) {
      const mcp = spawn(process.execPath, [mcpServerPath], {
        cwd: pluginRoot,
        env: subEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const pending = new Map();
      let buf = '';
      let nextId = 1;
      mcp.stdout.setEncoding('utf8');
      mcp.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve, timer } = pending.get(msg.id);
              clearTimeout(timer);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch {}
        }
      });
      const rpc = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout ${method}`)); }, 8000);
          pending.set(id, { resolve, timer });
          mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      try {
        await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'v131-test', version: '1.0.0' } });
        mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        const missingRes = await rpc('resources/read', { uri: 'ui://foxswarm/not-found-v131.html' });
        eq(missingRes.error?.code, -32002, 'M8: unknown MCP resource URI must return JSON-RPC error code -32002');
      } finally {
        await stopChildV131(mcp);
      }
    }
  });

  it('(3) H3: enforces append-only deleteJuryNote tombstones, status_update parsing, pre-write path containment, jury_chat_open gate & note/size caps', () => {
    const nowIso = new Date().toISOString();

    // 1. jury_chat_open gate: pure-code, pre-jury, and finished visual runs MUST reject addJuryNote
    const codeRunId = '20261222_055300_h3_code_closed';
    writeRunV131(codeRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Pure code gate', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Tech Judge' } },
    ]);
    eq(core.getRunSnapshot(codeRunId).jury_chat_open, false);
    const codeAdd = core.addJuryNote(codeRunId, { text: 'Blocked on pure code run' });
    eq(codeAdd.ok, false, 'addJuryNote must fail when jury_chat_open is false (pure-code run)');
    eq(existsSync(join(fakeRunsDir, codeRunId, 'jury_notes.jsonl')), false);

    const doneVisRunId = '20261222_055301_h3_done_closed';
    const doneVisDir = join(fakeRunsDir, doneVisRunId);
    mkdirSync(doneVisDir, { recursive: true });
    const donePng = join(doneVisDir, 'final_done.png');
    writeFileSync(donePng, MINI_PNG);
    writeRunV131(doneVisRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Finished visual gate', active_studios: ['apps_web_ui'] } },
      { ts: nowIso, type: 'final_render_ready', data: { round: 1, rendered_artifacts: [donePng], artifacts: [donePng], files: [donePng], primary: donePng } },
      { ts: nowIso, type: 'run_finished', data: { best_min_score: 96 } },
    ]);
    eq(core.getRunSnapshot(doneVisRunId).jury_chat_open, false);
    eq(core.addJuryNote(doneVisRunId, { text: 'Blocked after finish' }).ok, false, 'addJuryNote must fail on finished run');

    // 2. Append-only deleteJuryNote tombstone + status_update parsing on active visual Jury run
    const visRunId = '20261222_055302_h3_tombstone_active';
    const visDir = join(fakeRunsDir, visRunId);
    mkdirSync(visDir, { recursive: true });
    const visPng = join(visDir, 'hero_r1.png');
    writeFileSync(visPng, MINI_PNG);
    writeRunV131(visRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Active visual tombstone test', active_studios: ['apps_web_ui'] } },
      { ts: nowIso, type: 'final_render_ready', data: { round: 1, rendered_artifacts: [visPng], artifacts: [visPng], files: [visPng], primary: visPng } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Design Judge' } },
    ]);
    eq(core.getRunSnapshot(visRunId).jury_chat_open, true);

    const a1 = core.addJuryNote(visRunId, { text: 'Keep note 1 for status_update' });
    const a2 = core.addJuryNote(visRunId, { text: 'Delete note 2 via append-only tombstone' });
    eq(a1.ok, true);
    eq(a2.ok, true);

    const notesPath = join(visDir, 'jury_notes.jsonl');
    const linesBefore = readFileSync(notesPath, 'utf8').split(/\r?\n/).filter(Boolean);
    eq(linesBefore.length, 2);

    const delRes = core.deleteJuryNote(visRunId, a2.note.id);
    eq(delRes.ok, true, 'deleteJuryNote must succeed for queued note');
    eq(delRes.jury_notes.length, 1);
    eq(delRes.jury_notes[0].id, a1.note.id);

    const linesAfter = readFileSync(notesPath, 'utf8').split(/\r?\n/).filter(Boolean);
    eq(linesAfter.length, linesBefore.length + 1, 'deleteJuryNote must append a tombstone line (never rewrite/truncate)');
    deq(linesAfter.slice(0, linesBefore.length), linesBefore, 'prior JSONL lines must remain byte-identical after tombstone append');
    const tomb = JSON.parse(linesAfter.at(-1));
    eq(tomb.id, a2.note.id, 'tombstone must reference deleted note id');
    eq(tomb.deleted, true, 'tombstone must set deleted: true');
    ok(typeof tomb.deleted_at === 'string' && tomb.deleted_at.length > 0, 'tombstone must carry deleted_at ISO timestamp');

    const afterDelSnap = core.getRunSnapshot(visRunId);
    eq(afterDelSnap.jury_notes.length, 1);
    eq(afterDelSnap.jury_notes[0].id, a1.note.id);
    eq(core.deleteJuryNote(visRunId, a2.note.id).ok, false, 'deleting already-tombstoned note must fail');

    // Append-only status_update lines (cross-PR compat with Python mark_jury_notes_status)
    appendFileSync(
      notesPath,
      `${JSON.stringify({ type: 'status_update', id: a1.note.id, status: 'seen_by_jury', updated_at: new Date().toISOString() })}\n`,
      'utf8'
    );
    const bump1 = new Date(Date.now() + 2000);
    utimesSync(notesPath, bump1, bump1);
    const snapSeen = core.getRunSnapshot(visRunId);
    eq(snapSeen.jury_notes.length, 1, 'status_update line must update existing note without creating duplicate entry');
    eq(snapSeen.jury_notes[0].id, a1.note.id);
    eq(snapSeen.jury_notes[0].status, 'seen_by_jury', 'status_update line must transition note to seen_by_jury');
    eq(core.deleteJuryNote(visRunId, a1.note.id).ok, false, 'note marked seen_by_jury via status_update must reject delete');

    appendFileSync(
      notesPath,
      `${JSON.stringify({ type: 'status_update', id: a1.note.id, status: 'resolved', updated_at: new Date().toISOString() })}\n`,
      'utf8'
    );
    const bump2 = new Date(Date.now() + 4000);
    utimesSync(notesPath, bump2, bump2);
    eq(core.getRunSnapshot(visRunId).jury_notes[0].status, 'resolved', 'subsequent status_update must transition note to resolved');

    // 3. Pre-write path containment & no silent 8 MiB attachment drop
    const travAtt = core.addJuryNote(visRunId, {
      text: 'Path containment test',
      attachments: [{ name: '../../outside_escape.png', mime: 'image/png', dataBase64: MINI_PNG.toString('base64') }],
    });
    eq(existsSync(join(visDir, 'outside_escape.png')), false, 'attachment must never escape jury_attachments/');
    eq(existsSync(join(fakeRunsDir, 'outside_escape.png')), false, 'attachment must never escape run dir');
    if (travAtt.ok && travAtt.note?.attachments?.length) {
      ok(!String(travAtt.note.attachments[0].filename || '').includes('..'));
    }

    const hugeBuf = Buffer.alloc(11 * 1024 * 1024, 0x41);
    MINI_PNG.copy(hugeBuf, 0);
    const hugeRes = core.addJuryNote(visRunId, {
      text: 'Oversized attachment must error, never silently drop',
      attachments: [{ name: 'oversized_11mb.png', mime: 'image/png', dataBase64: hugeBuf.toString('base64') }],
    });
    eq(hugeRes.ok, false, 'attachment > MAX_JURY_ATTACHMENT_BYTES must fail explicitly instead of silently dropping attachment');

    // 4. Per-run note cap triggers deterministically
    const capRunId = '20261222_055303_h3_note_cap';
    const capDir = join(fakeRunsDir, capRunId);
    mkdirSync(capDir, { recursive: true });
    const capPng = join(capDir, 'cap_preview.png');
    writeFileSync(capPng, MINI_PNG);
    writeRunV131(capRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Per-run note cap test', active_studios: ['apps_web_ui'] } },
      { ts: nowIso, type: 'final_render_ready', data: { round: 1, rendered_artifacts: [capPng], artifacts: [capPng], files: [capPng], primary: capPng } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Design Judge' } },
    ]);
    let capHitAt = 0;
    for (let i = 1; i <= 250; i++) {
      const r = core.addJuryNote(capRunId, { text: `Cap check note ${i}` });
      if (!r.ok) { capHitAt = i; break; }
    }
    ok(capHitAt > 0 && capHitAt <= 250, `per-run Jury note cap must reject excess notes (hit at ${capHitAt})`);

    // Static verification of H3 backend write safety (pre-write isInsideDir + wx flag)
    const backendSrc = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');
    ok(backendSrc.includes("flag: 'wx'") || backendSrc.includes('flag:"wx"') || backendSrc.includes('flag: "wx"'), 'H3: attachment persistence must use exclusive flag wx');
    ok(backendSrc.includes('status_update'), 'H3: backend_core.mjs must parse status_update lines');
  });

  it('(4) H4: isSafeMediaUrl allows safe local/raster media and rejects data:image/svg+xml, external https:// beacons & script schemes', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');
    const fnSrc = extractFnV131(appJs, 'isSafeMediaUrl');
    ok(fnSrc, 'ui/app.js must define function isSafeMediaUrl(...)');
    ok(bunHtml.includes('isSafeMediaUrl'), 'ui/foxswarm.html must preserve isSafeMediaUrl identifier verbatim');

    const sb = { URL, RegExp, String, Boolean };
    runInNewContext(`${fnSrc}\nthis.isSafeMediaUrl = isSafeMediaUrl;`, sb, { filename: 'ui/app.js#h4-safe-media' });

    const allowed = [
      '/api/artifact?runId=20261222_055400_demo&artifactId=art_1',
      '/mascots/px_directeur.webp',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    ];
    for (const u of allowed) {
      eq(sb.isSafeMediaUrl(u), true, `isSafeMediaUrl must allow safe URL: ${u}`);
    }

    const blocked = [
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSkvPg==',
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      'DATA:IMAGE/SVG+XML;utf8,<svg/>',
      'https://evil.example/beacon.png',
      'http://evil.example/tracker.gif',
      '//evil.example/protocol-relative.png',
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'vbscript:msgbox(1)',
      '',
      '   ',
      null,
      undefined,
    ];
    for (const u of blocked) {
      eq(sb.isSafeMediaUrl(u), false, `isSafeMediaUrl must reject unsafe URL: ${String(u)}`);
    }
  });

  it('(5) H8/H9: verifies attachBrainConversationIds fast-exit, dbWalKey -wal invalidation & >256KB inode-rotation incremental reopen', () => {
    const nowIso = new Date().toISOString();
    const backendSrc = readFileSync(join(pluginRoot, 'shared', 'backend_core.mjs'), 'utf8');

    // H8: attachBrainConversationIds fast-exit when all agents already carry conversation_id
    const attachSrc = extractFnV131(backendSrc, 'attachBrainConversationIds');
    ok(attachSrc, 'shared/backend_core.mjs must define attachBrainConversationIds');
    ok(
      /if\s*\([\s\S]{0,180}(?:every\s*\([\s\S]{0,80}conversation_id|!needsScan|!missing|missing\.length\s*===?\s*0)[\s\S]{0,80}\)\s*\{?[\s\S]{0,80}\breturn\b/.test(attachSrc),
      'H8: attachBrainConversationIds must fast-exit when all agents already have conversation_id'
    );

    const c1 = 'c5000001-1111-4111-8111-000000000001';
    const c2 = 'c5000001-1111-4111-8111-000000000002';
    const c3 = 'c5000001-1111-4111-8111-000000000003';
    for (const cid of [c1, c2, c3]) {
      writeTranscript(cid, [{ step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Already linked' }]);
    }
    for (let i = 0; i < 12; i++) {
      const decoy = `c5000001-9999-4111-8111-${String(i).padStart(12, '0')}`;
      writeTranscript(decoy, [{ step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: `Decoy ${i}` }]);
    }
    const fastRunId = '20261222_055500_h8_fast_exit';
    writeRunV131(fastRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Fast exit linked run', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 'w1', stage_id: 'stage_2_compete_1', role: 'W1 · A', conversation_id: c1 } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 'w2', stage_id: 'stage_2_compete_2', role: 'W2 · B', conversation_id: c2 } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 'w3', stage_id: 'stage_2_compete_3', role: 'W3 · C', conversation_id: c3 } },
    ]);
    const fastSnap1 = core.getRunSnapshot(fastRunId);
    const fastSnap2 = core.getRunSnapshot(fastRunId);
    eq(fastSnap1.agents.find((a) => a.id === 'w1')?.conversation_id, c1);
    eq(fastSnap1.agents.find((a) => a.id === 'w2')?.conversation_id, c2);
    eq(fastSnap1.agents.find((a) => a.id === 'w3')?.conversation_id, c3);
    eq(fastSnap2.etag, fastSnap1.etag, 'unchanged linked run must return stable cached ETag');

    // Unlinked agent MUST still be discovered via [ARENA_TAG]
    const lateCid = 'c5000001-2222-4111-8111-000000000099';
    const scanRunId = '20261222_055501_h8_unlinked_scan';
    writeTranscript(lateCid, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: `[ARENA_TAG run=${scanRunId} agent=w_late] Late worker` },
    ]);
    writeRunV131(scanRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Unlinked scan run', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 'w_late', stage_id: 'stage_2_compete_1', role: 'W1 · Late' } },
    ]);
    eq(core.getRunSnapshot(scanRunId).agents.find((a) => a.id === 'w_late')?.conversation_id, lateCid, 'unlinked agent must still scan and bind via ARENA_TAG');

    // H9: dbWalKey must include -wal sidecar stat so WAL writes invalidate SQLite cache
    const walFnSrc = extractFnV131(backendSrc, 'dbWalKey');
    ok(walFnSrc && walFnSrc.includes('-wal'), 'H9: shared/backend_core.mjs must define dbWalKey including -wal');
    const walTmp = mkdtempSync(join(tmpdir(), 'foxswarm-wal-test-'));
    try {
      const dbPath = join(walTmp, 'state.vscdb');
      const walPath = `${dbPath}-wal`;
      writeFileSync(dbPath, 'SQLITE_MAIN_HEADER', 'utf8');

      let dbWalKeyFn = typeof core.dbWalKey === 'function' ? core.dbWalKey : null;
      if (!dbWalKeyFn) {
        const walBundle = collectTransitiveFnsV131(backendSrc, ['dbWalKey']);
        const walSb = { statSync, existsSync, String, Number };
        runInNewContext(`${walBundle}\nthis.dbWalKey = dbWalKey;`, walSb, { filename: 'shared/backend_core.mjs#h9-wal' });
        dbWalKeyFn = walSb.dbWalKey;
      }
      const k1 = dbWalKeyFn(dbPath);
      ok(typeof k1 === 'string' && k1.length > 0, 'dbWalKey must return non-empty cache key');

      writeFileSync(walPath, 'WAL_FRAME_1_DATA', 'utf8');
      const k2 = dbWalKeyFn(dbPath);
      neq(k2, k1, 'creating -wal file while main DB is untouched must change dbWalKey');

      appendFileSync(walPath, 'WAL_FRAME_2_APPENDED_BYTES', 'utf8');
      const walBump = new Date(Date.now() + 2000);
      utimesSync(walPath, walBump, walBump);
      const k3 = dbWalKeyFn(dbPath);
      neq(k3, k2, 'updating -wal file while main DB is untouched must change dbWalKey');

      rmSync(walPath, { force: true });
      eq(dbWalKeyFn(dbPath), k1, 'removing -wal file must restore baseline dbWalKey');
    } finally {
      rmSync(walTmp, { recursive: true, force: true });
    }

    // H9: >256KB incremental transcript reopen on atomic inode replacement
    const rotConv = 'c5000001-3333-4111-8111-000000000055';
    const rotDir = join(fakeBrainDir, rotConv, '.system_generated', 'logs');
    mkdirSync(rotDir, { recursive: true });
    const rotPath = join(rotDir, 'transcript.jsonl');
    const makeBigTranscript = (marker) => {
      const pad = 'p'.repeat(1024);
      const rows = [];
      for (let i = 1; i <= 270; i++) {
        rows.push(JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', created_at: nowIso, content: `${marker}_${i}_${pad}` }));
      }
      return `${rows.join('\n')}\n`;
    };
    writeFileSync(rotPath, makeBigTranscript('ROT_GEN_1'), 'utf8');
    const firstRead = core.readTranscriptStepsIncremental(rotPath);
    ok(firstRead.parsedSteps.some((s) => String(s.content || '').includes('ROT_GEN_1')));

    const swapPath = join(rotDir, 'transcript.jsonl.new');
    writeFileSync(swapPath, makeBigTranscript('ROT_GEN_2'), 'utf8');
    const nextDate = new Date(Date.now() + 3000);
    utimesSync(swapPath, nextDate, nextDate);
    renameSync(swapPath, rotPath);

    const secondRead = core.readTranscriptStepsIncremental(rotPath);
    ok(secondRead.parsedSteps.some((s) => String(s.content || '').includes('ROT_GEN_2')), 'atomic inode rotation must refresh >256KB incremental transcript cache');
    eq(secondRead.parsedSteps.some((s) => String(s.content || '').includes('ROT_GEN_1')), false, 'rotated transcript must not keep stale pre-rotation lines');
  });

  it('(6) H11: wires sinceEtag delta sync in bridge_entry.mjs mcp-app mode and preserves key JS identifiers verbatim in ui/foxswarm.html', async () => {
    const bridgeSrc = readFileSync(join(pluginRoot, 'ui', 'bridge_entry.mjs'), 'utf8');
    const buildSrc = readFileSync(join(pluginRoot, 'ui', 'build_ui.mjs'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    // Build two real snapshots and a real delta via backend_core
    const runId = '20261222_055600_h11_mcp_delta';
    const nowIso = new Date().toISOString();
    const runDir = writeRunV131(runId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'MCP App delta test', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_w1', stage_id: 'stage_2_compete_1', role: 'W1 · Core' } },
    ]);
    const snap1 = core.getRunSnapshot(runId);
    appendFileSync(
      join(runDir, 'live_events.jsonl'),
      `${JSON.stringify({ ts: new Date(Date.now() + 1000).toISOString(), type: 'agent_started', data: { agent_key: 's2_w2', stage_id: 'stage_2_compete_2', role: 'W2 · Delta' } })}\n`,
      'utf8'
    );
    const snap2 = core.getRunSnapshot(runId);
    const delta12 = core.computeSnapshotDelta(snap1, snap2);
    ok(delta12 && delta12.delta === true, 'fixture delta12 must be valid');

    // Execute real ui/bridge_entry.mjs inside VM in MCP App mode
    const runnableBridge = bridgeSrc
      .replace(/^\s*import\s+\{([\s\S]*?)\}\s+from\s+['"][^'"]+['"];?/gm, (_m, names) => {
        const idents = names.split(',').map((s) => s.trim().split(/\s+as\s+/).pop().trim()).filter(Boolean);
        return idents
          .map((id) => {
            if (id === 'App') return 'const App = __StubApp;';
            if (id === 'applySnapshotDelta') return 'const applySnapshotDelta = __applySnapshotDelta;';
            return `const ${id} = () => {};`;
          })
          .join('\n');
      })
      .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, '')
      .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '');

    const toolCalls = [];
    let getRunStep = 0;
    class StubMcpApp {
      constructor(info, caps) { this.info = info; this.caps = caps; }
      async connect() {}
      getHostContext() { return {}; }
      getHostCapabilities() { return { serverTools: {} }; }
      sendLog() {}
      openLink() {}
      async callServerTool(req) {
        toolCalls.push(req);
        if (req.name === 'foxswarm_get_run') {
          getRunStep += 1;
          if (getRunStep === 1) return { structuredContent: JSON.parse(JSON.stringify(snap1)) };
          if (getRunStep === 2 && req.arguments?.sinceEtag === snap1.etag) {
            return { structuredContent: JSON.parse(JSON.stringify(delta12)) };
          }
          if (getRunStep === 3 && req.arguments?.etag === snap2.etag) {
            return { structuredContent: { unchanged: true } };
          }
          return { structuredContent: JSON.parse(JSON.stringify(snap2)) };
        }
        return { structuredContent: { runs: [], uiPrefs: {} } };
      }
    }

    const parsedUrl = new URL('https://sandbox.antigravity.local/app.html');
    const loc = {
      protocol: parsedUrl.protocol, origin: parsedUrl.origin, host: parsedUrl.host,
      hostname: parsedUrl.hostname, port: parsedUrl.port, pathname: parsedUrl.pathname,
      search: '', hash: '', href: parsedUrl.href,
    };
    const win = {
      location: loc,
      ARENA_MASCOTS: { directeur: 'data:image/webp;base64,OK' },
      navigator: { userAgent: 'foxswarm-v131-test' },
      history: { replaceState: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
    };
    const parentWin = { postMessage: () => {} };
    win.window = win; win.self = win; win.parent = parentWin; win.top = parentWin;
    runInNewContext(
      runnableBridge,
      {
        __StubApp: StubMcpApp,
        __applySnapshotDelta: core.applySnapshotDelta,
        window: win, globalThis: win, self: win, parent: parentWin, top: parentWin,
        location: loc,
        document: { readyState: 'complete', documentElement: { dataset: {}, style: { setProperty: () => {} } }, head: { appendChild: () => {} }, addEventListener: () => {}, getElementById: () => null, querySelector: () => null },
        URL, URLSearchParams, console, setTimeout, clearTimeout, Map, Set, Object, Array, JSON, Promise,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ runs: [], uiPrefs: {} }), text: async () => '{}' }),
        CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
      },
      { filename: 'ui/bridge_entry.mjs#h11-mcp-delta' }
    );
    await win.ArenaBridge.init({ onRunSelected() {}, onTheme() {}, onConversation() {} });
    eq(win.ArenaBridge.getMode(), 'mcp-app', 'bridge must boot in mcp-app mode');

    const res1 = await win.ArenaBridge.getRun(runId);
    eq(res1.etag, snap1.etag);
    const res2 = await win.ArenaBridge.getRun(runId, { etag: snap1.etag });
    ok(
      toolCalls.some((c) => c.name === 'foxswarm_get_run' && c.arguments?.sinceEtag === snap1.etag),
      'H11: bridge_entry.mjs in mcp-app mode must pass sinceEtag to foxswarm_get_run'
    );
    eq(res2.etag, snap2.etag, 'H11: mcp-app delta response must merge cleanly to snap2.etag');
    eq(res2.delta, undefined, 'H11: merged mcp-app snapshot must expose full snapshot, not raw delta envelope');
    ok((res2.agents || []).some((a) => a.id === 's2_w2'), 'H11: merged mcp-app snapshot must contain new agent from delta');

    const res3 = await win.ArenaBridge.getRun(runId, { etag: snap2.etag });
    eq(res3?.unchanged, true, 'H11: matching etag must preserve unchanged fast-path');

    // H11 bundler + verbatim identifier preservation in ui/foxswarm.html
    ok(/minifyIdentifiers\s*:\s*false/.test(buildSrc), 'H11: ui/build_ui.mjs must set minifyIdentifiers: false');
    const preservedIdentifiers = [
      'buildFocusIslandPayload',
      'commitFocusIslandPayload',
      'computeJuryQualityModel',
      'patchJuryQualityCardInPlace',
      'groupGoalTasksByPhase',
      'isSoloOrchestratorChecklist',
      'classifyTaskPhase',
      'resolveTaskAgentTarget',
      'normalizeRoleForMascotHash',
      'isNonJudgeMascotStage',
      'mascotMetaForKey',
      'packMascotByKey',
      'pickCanonicalRunId',
      'createBackgroundNotifier',
      'syncJuryNotePlaceholder',
      'isSafeMediaUrl',
      'ArenaGraph',
      'FoxSwarmUi',
      'ArenaBridge',
      'sinceEtag',
      'applySnapshotDelta',
      'runSnapshotCache',
    ];
    for (const ident of preservedIdentifiers) {
      ok(bunHtml.includes(ident), `H11: ui/foxswarm.html must preserve JS identifier "${ident}" verbatim`);
    }
    ok(statSync(bundleHtmlPath).size < 4 * 1024 * 1024, 'ui/foxswarm.html must stay < 4 MiB');
    eq((bunHtml.match(/data:image\/webp;base64,/g) || []).length, 23, 'ui/foxswarm.html must embed 23 WebP sprites');
    eq((bunHtml.match(/data:video\/webm/g) || []).length, 0, 'ui/foxswarm.html must embed 0 WebM payloads');
  });

  it('(7) C3: activates Global MCP App run switcher ONLY in Global mode with zero Sidecar header dropdown and zero search bar', () => {
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    // 1. Static shell preserves static <h1 id="sessionTitle"> and ZERO search bar anywhere
    ok(shellHtml.includes('<h1 id="sessionTitle" class="session-title">'), 'shell.html must keep static <h1 id="sessionTitle">');
    for (const [label, txt] of [
      ['ui/shell.html', shellHtml],
      ['ui/styles.css', stylesCss],
      ['ui/app.js', appJs],
      ['ui/graph.js', graphJs],
      ['ui/foxswarm.html', bunHtml],
    ]) {
      eq(/type\s*=\s*["']search["']/i.test(txt), false, `${label} must have 0 type="search"`);
      eq(txt.includes('memberSearch') || txt.includes('members-search'), false, `${label} must have 0 memberSearch / members-search`);
      eq(/\.key\s*===?\s*['"]\/['"]|\.code\s*===?\s*['"]Slash['"]/.test(txt), false, `${label} must have 0 '/' search shortcut`);
    }

    // 2. Behavioral VM verification across Sidecar vs Global MCP App modes
    const runsList = [
      { run_id: '20261222_055700_c3_run_1', title: 'Alpha Sprint', goal_title: 'Alpha Sprint', raw_task: 'Alpha Sprint', status: 'done', execution_mode: 'parallel_builders', updated_at: '2026-12-22T05:57:00.000Z' },
      { run_id: '20261222_055730_c3_run_2', title: 'Beta Polish', goal_title: 'Beta Polish', raw_task: 'Beta Polish', status: 'running', execution_mode: 'focused', updated_at: '2026-12-22T05:57:30.000Z' },
    ];
    const snap2 = {
      run_id: '20261222_055730_c3_run_2',
      etag: 'c3_etag_2',
      status: 'running',
      goal_card: { title: 'Beta Polish', subtitle: 'Active sprint' },
      agents: [{ id: 's2_c1', role: 'W1 · Builder', stage_id: 's2_tournoi', raw_stage: 'stage_2_compete_1', status: 'running', mascot_key: 'codeur' }],
      tasks: [{ id: 's2_c1', title: 'Build UI', status: 'in_progress', agent_role: 'W1 · Builder', mascot_key: 'codeur' }],
      verdicts: [],
      experiment_log: [],
      jury_notes: [],
      jury_chat_open: false,
    };

    const runTitleScenario = ({ bridgeMode, convId, runs }) => {
      const h = loadV131UiHarness({ bridgeMode, search: convId ? `?conversationId=${encodeURIComponent(convId)}` : '' });
      h.hooks.state.mode = bridgeMode;
      h.hooks.state.convId = convId;
      h.hooks.state.runs = runs;
      h.hooks.state.runId = runs[0]?.run_id || snap2.run_id;
      h.hooks.state.snap = snap2;
      for (const fn of h.hooks.sessionTitleFns) {
        try { fn(snap2); } catch {}
      }
      if (typeof h.hooks.renderHeader === 'function') {
        try { h.hooks.renderHeader(snap2); } catch {}
      }
      if (typeof h.hooks.toggleRunSwitcher === 'function') {
        try { h.hooks.toggleRunSwitcher('selected'); } catch {}
      }
      if (typeof h.hooks.renderAll === 'function' && !h.hooks.sessionTitleFns.length) {
        try { h.hooks.renderAll(snap2); } catch {}
      }
      if (typeof h.hooks.render === 'function' && !h.hooks.sessionTitleFns.length) {
        try { h.hooks.render(snap2); } catch {}
      }
      return h.serializeEl(h.nodes.get('sessionTitle')) + '\n' + h.serializeEl(h.nodes.get('headerRow'));
    };

    const hasSwitcherRe = /<select\b|<option\b|global-run-switcher|run-switcher|data-global-run/i;

    // Sidecar HTTP mode with strict convId + 2 runs -> ZERO switcher in #sessionTitle
    const sidecarStrictOut = runTitleScenario({ bridgeMode: 'http', convId: '11111111-2222-4333-8444-555566667777', runs: runsList });
    eq(hasSwitcherRe.test(sidecarStrictOut), false, 'C3: Sidecar right pane must NEVER render a header switcher');

    // Sidecar HTTP mode even with empty convId -> ZERO switcher in Sidecar
    const sidecarNoCidOut = runTitleScenario({ bridgeMode: 'http', convId: '', runs: runsList });
    eq(hasSwitcherRe.test(sidecarNoCidOut), false, 'C3: HTTP Sidecar mode must NEVER activate Global MCP App switcher');

    // Global MCP App mode with only 1 run -> ZERO switcher
    const mcpSingleOut = runTitleScenario({ bridgeMode: 'mcp-app', convId: '', runs: [runsList[0]] });
    eq(hasSwitcherRe.test(mcpSingleOut), false, 'C3: Global MCP App with <= 1 run must not render switcher');

    // MCP App mode with strict convId -> ZERO switcher
    const mcpStrictOut = runTitleScenario({ bridgeMode: 'mcp-app', convId: '11111111-2222-4333-8444-555566667777', runs: runsList });
    eq(hasSwitcherRe.test(mcpStrictOut), false, 'C3: strictly scoped MCP App must not render Global switcher');

    // Global MCP App mode with 2+ runs -> switcher ACTIVATES cleanly with both runs
    const mcpGlobalOut = runTitleScenario({ bridgeMode: 'mcp-app', convId: '', runs: runsList });
    ok(hasSwitcherRe.test(mcpGlobalOut), `C3: Global MCP App with 2+ runs must activate run switcher in #sessionTitle, got: ${mcpGlobalOut}`);
    ok(
      (mcpGlobalOut.includes('20261222_055700_c3_run_1') || mcpGlobalOut.includes('Alpha Sprint')) &&
        (mcpGlobalOut.includes('20261222_055730_c3_run_2') || mcpGlobalOut.includes('Beta Polish')),
      'C3: Global switcher must list all available runs'
    );
    ok(
      mcpGlobalOut.includes('<span class="run-switcher-mode">Parallel</span>') &&
        mcpGlobalOut.includes('<span class="run-switcher-mode">Focused</span>'),
      'C3: Global switcher popover must render Parallel pill for parallel_builders and Focused pill for focused runs'
    );
  });

  it('(8) H12/H5: verifies Focused stage routing, failed state pill & escaped ag.error display, post-run read-only Jury notes & 6-view visual switcher', () => {
    const nowIso = new Date().toISOString();
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    // 1. H12 Focused stage routing (backend + Graph VM)
    const focRunId = '20261222_055800_h12_focused_parity';
    writeRunV131(focRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Focused parity test', execution_mode: 'focused', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_spec', stage_id: 'stage_2_specialist', role: 'Focused Specialist · API' } },
      { ts: nowIso, type: 'agent_finished', data: { agent_key: 's2_spec', stage_id: 'stage_2_specialist', role: 'Focused Specialist · API', ok: true, duration_s: 6 } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Technical Judge' } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j2', stage_id: 'stage_3_r1_judge', role: 'R1 · World Benchmark Judge' } },
    ]);
    const focSnap = core.getRunSnapshot(focRunId);
    eq(focSnap.agents.find((a) => a.id === 's2_spec')?.stage_id, 's2_tournoi', 'H12: Focused specialist must route into s2_tournoi');
    eq(focSnap.agents.some((a) => a.raw_stage === 'stage_2_synth'), false, 'H12: Focused run must have zero stage_2_synth');

    const hFoc = loadV131UiHarness();
    hFoc.hooks.graphCtrl.update(focSnap);
    const focSvg = hFoc.nodes.get('arenaGraphSvg').innerHTML;
    ok(focSvg.includes('data-g-agent="s2_spec"'), 'H12: Focused specialist node must render in Graph');
    eq(focSvg.includes('data-g-col-title="champion"'), false, 'H12: Focused mode Graph must suppress ghost Champion lane');

    // 1b. H12 execution_mode precedence regression: post-director execution_mode_updated / finishEv / state must override preliminary run_started='compete'
    const execUpdNoStateId = '20261222_055804_h12_exec_mode_live_only';
    writeRunV131(execUpdNoStateId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Post-director Focused switch (unflushed state)', execution_mode: 'compete', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'execution_mode_updated', data: { execution_mode: 'focused', previous_execution_mode: 'compete' } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_spec', stage_id: 'stage_2_specialist', role: 'Focused Specialist · Core' } },
    ]);
    eq(core.listRuns().find((r) => r.run_id === execUpdNoStateId)?.execution_mode, 'focused', 'H12: listRuns must prefer execution_mode_updated over run_started when arena_state.json is not flushed');
    const execUpdNoStateSnap = core.getRunSnapshot(execUpdNoStateId);
    eq(execUpdNoStateSnap.execution_mode, 'focused', 'H12: getRunSnapshot must prefer execution_mode_updated over run_started when arena_state.json is not flushed');

    const execUpdFlushedId = '20261222_055805_h12_exec_mode_flushed';
    writeRunV131(
      execUpdFlushedId,
      [
        { ts: nowIso, type: 'run_started', data: { raw_task: 'Post-director Focused switch (flushed state)', execution_mode: 'compete', active_studios: ['code_strategy'] } },
        { ts: nowIso, type: 'execution_mode_updated', data: { execution_mode: 'focused', previous_execution_mode: 'compete' } },
        { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_spec', stage_id: 'stage_2_specialist', role: 'Focused Specialist · Core' } },
      ],
      { execution_mode: 'focused', status: 'running' }
    );
    eq(core.listRuns().find((r) => r.run_id === execUpdFlushedId)?.execution_mode, 'focused', 'H12: listRuns must resolve focused with flushed arena_state.json');
    const execUpdFlushedSnap = core.getRunSnapshot(execUpdFlushedId);
    eq(execUpdFlushedSnap.execution_mode, 'focused', 'H12: getRunSnapshot must resolve focused with flushed arena_state.json');
    hFoc.hooks.state.snap = execUpdFlushedSnap;
    hFoc.hooks.renderHeader(execUpdFlushedSnap);
    eq(hFoc.nodes.get('modeBadge').textContent, 'Focused', 'H12: modeBadge must render Focused after post-director execution_mode_updated');
    eq(hFoc.nodes.get('modeBadge').classList.contains('hidden'), false, 'H12: modeBadge must be visible after post-director execution_mode_updated');

    const execStateOnlyId = '20261222_055806_h12_exec_mode_state_only';
    writeRunV131(
      execStateOnlyId,
      [
        { ts: nowIso, type: 'run_started', data: { raw_task: 'State-over-start execution_mode test', execution_mode: 'compete', active_studios: ['code_strategy'] } },
      ],
      { execution_mode: 'focused', status: 'running' }
    );
    eq(core.listRuns().find((r) => r.run_id === execStateOnlyId)?.execution_mode, 'focused', 'H12: listRuns must prefer state.execution_mode over preliminary run_started.execution_mode');
    eq(core.getRunSnapshot(execStateOnlyId)?.execution_mode, 'focused', 'H12: getRunSnapshot must prefer state.execution_mode over preliminary run_started.execution_mode');

    const execFinishId = '20261222_055807_h12_exec_mode_finish';
    writeRunV131(execFinishId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Run finished execution_mode test', execution_mode: 'compete', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'run_finished', data: { status: 'done', execution_mode: 'parallel_builders', best_min_score: 95 } },
    ]);
    eq(core.listRuns().find((r) => r.run_id === execFinishId)?.execution_mode, 'parallel_builders', 'H12: listRuns must prefer run_finished.execution_mode over run_started.execution_mode');
    eq(core.getRunSnapshot(execFinishId)?.execution_mode, 'parallel_builders', 'H12: getRunSnapshot must prefer run_finished.execution_mode over run_started.execution_mode');

    // 2. H5 Failed state pill + escaped ag.error surfacing
    const failRunId = '20261222_055801_h5_failed_run';
    writeRunV131(failRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: 'Failed pipeline probe', active_studios: ['code_strategy'] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's2_fail', stage_id: 'stage_2_compete_1', role: 'W1 · Compiler' } },
      { ts: nowIso, type: 'agent_finished', data: { agent_key: 's2_fail', stage_id: 'stage_2_compete_1', role: 'W1 · Compiler', ok: false, error: 'SyntaxError: bad <script>alert(1)</script> token' } },
      { ts: nowIso, type: 'run_finished', data: { status: 'failed', ok: false, error: 'Build failed on W1' } },
    ]);
    const failSnap = core.getRunSnapshot(failRunId);
    eq(failSnap.status, 'failed');
    const failAg = failSnap.agents.find((a) => a.id === 's2_fail');
    eq(failAg?.status, 'error');
    ok(String(failAg?.error || '').includes('SyntaxError: bad'), 'backend must preserve failed agent error string');

    ok(/\.live-pill\.is-failed/.test(stylesCss) && /\.live-pill\.is-failed/.test(bunHtml), 'H5: styles.css & bundle must define .live-pill.is-failed');
    const hFail = loadV131UiHarness();
    hFail.hooks.state.snap = failSnap;
    hFail.hooks.renderAgentGroups(failSnap);
    hFail.hooks.renderMembersTab(failSnap);
    const failCombined = `${hFail.nodes.get('agentGroups').innerHTML}\n${hFail.nodes.get('membersRoot').innerHTML}`;
    ok(failCombined.includes('SyntaxError: bad'), 'H5: failed agent error message must surface in rendered agent rows');
    eq(failCombined.includes('<script>alert(1)</script>'), false, 'H5: ag.error must be strictly HTML-escaped');

    // 3. H5 Post-run read-only Jury notes (jury_chat_open === false, existing notes stay visible read-only)
    const doneNotesSnap = {
      run_id: '20261222_055802_h5_readonly_notes',
      etag: 'h5_ro_1',
      status: 'done',
      jury_chat_open: false,
      best_min_score: 96,
      target_score: 93,
      current_run_jury_done: true,
      final_render: {
        ready: true,
        kind: 'image',
        revision: 'r1',
        primary: { id: 'v1', name: 'desktop_dark.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v1' },
        items: [
          { id: 'v1', name: 'desktop_dark.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v1' },
          { id: 'v2', name: 'desktop_light.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v2' },
          { id: 'v3', name: 'mobile_dark.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v3' },
          { id: 'v4', name: 'mobile_light.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v4' },
          { id: 'v5', name: 'tablet_dark.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v5' },
          { id: 'v6', name: 'tablet_light.png', kind: 'image', mime: 'image/png', url_hint: '/api/artifact?runId=20261222_055802_h5_readonly_notes&artifactId=v6' },
        ],
      },
      jury_notes: [
        { id: 'jn_done_1', status: 'addressed', text: 'Post-run preserved Jury note', timecode: '00:12', attachments: [] },
      ],
      verdicts: [{ judge: 'R1 · Design Judge', score: 96, mascot_key: 'juge_design', blocking_issues: [], verdict: 'APPROVE' }],
      experiment_log: [{ round: 1, min_score: 96, avg_score: 96 }],
      agents: [],
      tasks: [],
    };
    const hJury = loadV131UiHarness();
    hJury.hooks.state.snap = doneNotesSnap;
    hJury.hooks.renderJury(doneNotesSnap);
    if (typeof hJury.hooks.renderFinalRender === 'function') hJury.hooks.renderFinalRender(doneNotesSnap);
    if (typeof hJury.hooks.renderJuryChat === 'function') hJury.hooks.renderJuryChat(doneNotesSnap);
    const juryNotesHtml = hJury.serializeEl(hJury.nodes.get('juryNotesList')) + '\n' + hJury.serializeEl(hJury.nodes.get('juryChatBox'));
    ok(juryNotesHtml.includes('Post-run preserved Jury note'), 'H5: finished run must keep historical Jury notes visible in read-only mode');
    eq(/data-del-note="jn_done_1"/.test(juryNotesHtml), false, 'H5: post-run read-only Jury notes must not show delete buttons');

    // 4. H5 6-view visual switcher (UI + backend cap <= 6)
    const renderHtml = hJury.serializeEl(hJury.nodes.get('juryFinalRender'));
    for (const viewName of ['desktop_dark.png', 'desktop_light.png', 'mobile_dark.png', 'mobile_light.png', 'tablet_dark.png', 'tablet_light.png']) {
      ok(renderHtml.includes(viewName) || renderHtml.includes(viewName.replace(/\.png$/, '')), `H5: 6-view visual switcher must surface "${viewName}"`);
    }

    const eightRunId = '20261222_055803_h5_eight_views_cap';
    const eightDir = join(fakeRunsDir, eightRunId);
    mkdirSync(eightDir, { recursive: true });
    const eightFiles = Array.from({ length: 8 }, (_, idx) => {
      const p = join(eightDir, `view_${idx + 1}.png`);
      writeFileSync(p, MINI_PNG);
      return p;
    });
    writeRunV131(eightRunId, [
      { ts: nowIso, type: 'run_started', data: { raw_task: '8 visual views cap test', active_studios: ['apps_web_ui'] } },
      { ts: nowIso, type: 'final_render_ready', data: { round: 1, rendered_artifacts: eightFiles, artifacts: eightFiles, files: eightFiles, primary: eightFiles[0] } },
      { ts: nowIso, type: 'agent_started', data: { agent_key: 's3_j1', stage_id: 'stage_3_r1_judge', role: 'R1 · Design Judge' } },
    ]);
    const eightSnap = core.getRunSnapshot(eightRunId);
    ok(
      Array.isArray(eightSnap.final_render?.items) && eightSnap.final_render.items.length >= 1 && eightSnap.final_render.items.length <= 6,
      `H5: backend final_render.items must stay capped <= 6, got ${eightSnap.final_render?.items?.length}`
    );
    const preflightSummary = hJury.ui.summarizePreflightChecks({
      visual_artifacts: { required: true, verified: ['desktop_dark.png', 'mobile_dark.png'], missing: [] },
      static_checks: { json_errors: [] },
    });
    const visRow = preflightSummary?.rows?.find((r) => r.label === 'Visual artifacts');
    eq(visRow?.value, '2 verified', 'H5: summarizePreflightChecks must read visual_artifacts.verified array count');

    ok(/execution_mode/.test(appJs) && /execution_mode/.test(bunHtml), 'H12: app.js & bundle must wire execution_mode');
  });

  it('(9) H10/M5: enforces dirtyTabs lazy render, JS closure lastMarkup (zero dataset.lastMarkup), SMIL <= 6 cap & Overview video <= 4 cap', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const graphJs = readFileSync(join(pluginRoot, 'ui', 'graph.js'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    // 1. H10/M5 dirtyTabs lazy render & zero dataset.lastMarkup DOM attribute bloat
    ok(appJs.includes('dirtyTabs') && bunHtml.includes('dirtyTabs'), 'H10: app.js & bundle must implement dirtyTabs lazy rendering');
    eq(appJs.includes('dataset.lastMarkup'), false, 'H10: app.js must replace DOM dataset.lastMarkup with JS closure cache');
    eq(graphJs.includes('dataset.lastMarkup'), false, 'H10: graph.js must not store HTML in dataset.lastMarkup');
    eq(bunHtml.includes('dataset.lastMarkup'), false, 'H10: ui/foxswarm.html must contain zero dataset.lastMarkup');

    const videoMascots = {
      directeur: '/mascots/px_directeur.webm',
      codeur: '/mascots/px_codeur.webm',
      designer: '/mascots/px_designer.webm',
      ancrage: '/mascots/px_ancrage.webm',
      fusionneur: '/mascots/px_fusionneur.webm',
      visuel_ab: '/mascots/px_visuel_ab.webm',
      studios: '/mascots/px_studios.webm',
      juge_tech: '/mascots/px_juge_tech.webm',
    };
    const keys = Object.keys(videoMascots);
    const twelveAgents = [
      { id: 's1_dir', role: 'Creative Director', stage_id: 's1_director', raw_stage: 'stage_1_director', status: 'done', mascot_key: 'directeur' },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `s2_w${idx + 1}`,
        role: `W${idx + 1} · Parallel Builder`,
        stage_id: 's2_tournoi',
        raw_stage: `stage_2_compete_${idx + 1}`,
        status: 'running',
        mascot_key: keys[idx % keys.length],
        live_action_fr: `Building module ${idx + 1}`,
        detail_fr: `Building module ${idx + 1}`,
      })),
    ];
    const busySnap = {
      run_id: '20261222_055900_h10_caps',
      etag: 'h10_busy_1',
      status: 'running',
      goal_card: { title: '12-Agent Load Test', subtitle: '60 FPS cap verification' },
      agents: twelveAgents,
      tasks: twelveAgents.map((a) => ({ id: a.id, title: a.role, status: a.status === 'running' ? 'in_progress' : 'done', agent_role: a.role, mascot_key: a.mascot_key })),
      verdicts: [],
      experiment_log: [],
      jury_notes: [],
      jury_chat_open: false,
    };

    const h = loadV131UiHarness({ videoMascots, reducedMotion: false });
    h.hooks.state.snap = busySnap;
    h.hooks.renderGoalCard(busySnap);
    h.hooks.renderAgentGroups(busySnap);
    h.hooks.renderMembersTab(busySnap);
    h.hooks.renderJury(busySnap);

    for (const id of ['goalCard', 'agentGroups', 'membersRoot', 'juryTimeline']) {
      eq(h.nodes.get(id).dataset.lastMarkup, undefined, `H10: #${id} must never write dataset.lastMarkup`);
    }

    // 2. Overview <video> cap <= 4 on 12 simultaneously running agents
    const ovHtml = h.nodes.get('agentGroups').innerHTML;
    const videoCount = (ovHtml.match(/<video\b/gi) || []).length;
    ok(videoCount <= 4, `M5: Overview must cap simultaneous <video> elements at <= 4, got ${videoCount}`);
    ok(videoCount >= 1, 'M5: Overview must still render >= 1 active video mascot when motion is allowed');

    // 3. Graph SMIL <animateMotion> cap <= 6 across both Steps & Network views on 12 running agents
    h.hooks.graphCtrl.setViewMode('steps');
    h.hooks.graphCtrl.update(busySnap);
    const stepsSmil = (h.nodes.get('arenaGraphSvg').innerHTML.match(/<animateMotion\b/gi) || []).length;
    ok(stepsSmil <= 6, `M5: Graph Steps SVG must cap active SMIL <animateMotion> at <= 6, got ${stepsSmil}`);

    h.hooks.graphCtrl.setViewMode('network');
    h.hooks.graphCtrl.update({ ...busySnap, etag: 'h10_busy_2' });
    const netSmil = (h.nodes.get('arenaGraphSvg').innerHTML.match(/<animateMotion\b/gi) || []).length;
    ok(netSmil <= 6, `M5: Graph Network SVG must cap active SMIL <animateMotion> at <= 6, got ${netSmil}`);
  });

  it('(10) H13/M6: enforces WCAG 2.2 AA split sibling agent-row buttons, SVG role=region, lightbox focus trap, off-island aria-live, zero dangling aria-controls & reduced-motion video fallback', () => {
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    const maxButtonNesting = (html) => {
      let depth = 0, maxD = 0;
      for (const m of String(html || '').matchAll(/<(\/?)button\b[^>]*>/gi)) {
        if (m[1] === '/') depth = Math.max(0, depth - 1);
        else { depth += 1; if (depth > maxD) maxD = depth; }
      }
      return maxD;
    };

    // 1. Split sibling agent-row buttons (strictly ZERO nested <button> inside <button>)
    const rowSnap = {
      run_id: '20261222_055930_h13_a11y',
      etag: 'h13_1',
      status: 'running',
      goal_card: { title: 'WCAG 2.2 AA Verification', subtitle: 'Sibling button check' },
      agents: [
        {
          id: 's2_a11y',
          role: 'W1 · Accessibility Builder',
          stage_id: 's2_tournoi',
          raw_stage: 'stage_2_compete_1',
          status: 'running',
          mascot_key: 'designer',
          conversation_id: 'c1300001-1111-4111-8111-000000000001',
          detail_fr: 'Split nested buttons cleanly',
          summary_fr: 'All controls are valid siblings',
        },
      ],
      tasks: [{ id: 's2_a11y', title: 'Split buttons', status: 'in_progress', agent_role: 'W1 · Accessibility Builder', mascot_key: 'designer' }],
      verdicts: [],
      experiment_log: [],
      jury_notes: [],
      jury_chat_open: false,
    };
    const hNorm = loadV131UiHarness({
      videoMascots: { designer: '/mascots/px_designer.webm', directeur: '/mascots/px_directeur.webm' },
      reducedMotion: false,
    });
    hNorm.hooks.state.snap = rowSnap;
    hNorm.hooks.renderAgentGroups(rowSnap);
    hNorm.hooks.renderMembersTab(rowSnap);
    const ovHtml = hNorm.nodes.get('agentGroups').innerHTML;
    const memHtml = hNorm.nodes.get('membersRoot').innerHTML;

    eq(maxButtonNesting(shellHtml), 1, 'ui/shell.html must have zero nested <button> elements');
    eq(maxButtonNesting(ovHtml), 1, 'H13: Overview agent rows must have zero nested <button> inside <button>');
    eq(maxButtonNesting(memHtml), 1, 'H13: Members agent rows must have zero nested <button> inside <button>');
    ok((ovHtml.match(/<button\b/gi) || []).length >= 2, 'H13: interactive Overview agent row with chat link must render split sibling buttons');
    ok((memHtml.match(/<button\b/gi) || []).length >= 2, 'H13: interactive Members agent row with chat link must render split sibling buttons');

    // 2. SVG role="region" on #arenaGraphSvg (never role="img" on interactive graph)
    for (const [label, docHtml] of [['ui/shell.html', shellHtml], ['ui/foxswarm.html', bunHtml]]) {
      const svgTag = (docHtml.match(/<svg\b[^>]*id="arenaGraphSvg"[^>]*>/i) || [''])[0];
      ok(svgTag.length > 0, `${label} missing <svg id="arenaGraphSvg">`);
      ok(/\brole\s*=\s*["']region["']/i.test(svgTag), `H13: ${label} #arenaGraphSvg must declare role="region"`);
      eq(/\brole\s*=\s*["']img["']/i.test(svgTag), false, `H13: ${label} #arenaGraphSvg must not declare role="img"`);
      ok(/\baria-label(?:ledby)?\s*=\s*["'][^"']+["']/i.test(svgTag), `H13: ${label} #arenaGraphSvg must have accessible name`);
    }

    // 3. Lightbox dialog semantics & focus trap (Tab / Shift+Tab / Escape + focus restore)
    for (const [label, docHtml] of [['ui/shell.html', shellHtml], ['ui/foxswarm.html', bunHtml]]) {
      const lbTag = (docHtml.match(/<div\b[^>]*id="renderLightbox"[^>]*>/i) || [''])[0];
      ok(lbTag.length > 0, `${label} missing #renderLightbox`);
      ok(/\brole\s*=\s*["']dialog["']/i.test(lbTag) && /\baria-modal\s*=\s*["']true["']/i.test(lbTag), `H13: ${label} #renderLightbox must declare role="dialog" and aria-modal="true"`);
    }
    ok(
      /['"]Tab['"]/.test(appJs) && /shiftKey/.test(appJs) && /renderLightbox/.test(appJs),
      'H13: ui/app.js must implement Tab / Shift+Tab focus trap inside #renderLightbox'
    );
    ok(bunHtml.includes('shiftKey') && bunHtml.includes('renderLightbox'), 'H13: compiled bundle must include lightbox focus trap');

    // 4. Zero dangling aria-controls in ui/shell.html + off-island aria-live
    const staticIds = new Set([...shellHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const m of shellHtml.matchAll(/\baria-controls="([^"]+)"/g)) {
      ok(staticIds.has(m[1]), `H13: dangling aria-controls="${m[1]}" in ui/shell.html has no matching element id`);
    }
    const islandTag = (shellHtml.match(/<section\b[^>]*id="focusIsland"[^>]*>/i) || [''])[0];
    ok(islandTag.length > 0, 'ui/shell.html missing #focusIsland');
    eq(/\baria-live\s*=/i.test(islandTag), false, 'H13: aria-live must live off #focusIsland to avoid hover-morph spam');
    ok(/\baria-live\s*=\s*["']polite["']/i.test(shellHtml), 'H13: ui/shell.html must provide an off-island aria-live="polite" region');

    // 5. Reduced-motion video fallback (0 <video> emitted when prefers-reduced-motion: reduce)
    const hReduced = loadV131UiHarness({
      videoMascots: { designer: '/mascots/px_designer.webm', directeur: '/mascots/px_directeur.webm' },
      reducedMotion: true,
    });
    hReduced.hooks.state.snap = rowSnap;
    hReduced.hooks.renderAgentGroups(rowSnap);
    const reducedOvHtml = hReduced.nodes.get('agentGroups').innerHTML;
    eq((reducedOvHtml.match(/<video\b/gi) || []).length, 0, 'M6: prefers-reduced-motion: reduce must suppress <video> mascots and fall back to <img>');
    ok(reducedOvHtml.includes('<img'), 'M6: reduced-motion fallback must render calm <img> sprite');
    ok(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i.test(stylesCss), 'M6: styles.css must define prefers-reduced-motion media query');

    // 6. Hygiene check on owned test file & CHANGELOG.md (0 BOM, 0 long dashes)
    for (const rel of [['tests', 'backend_core.test.mjs'], ['CHANGELOG.md']]) {
      const raw = readFileSync(join(pluginRoot, ...rel));
      const txt = raw.toString('utf8');
      eq(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel.join('/')} must have 0 UTF-8 BOM`);
      eq(/[\u2013\u2014]/.test(txt), false, `${rel.join('/')} must have 0 em/en dashes`);
    }
  });

  it('(11) Removes Jury Preflight checks UI block from source and compiled bundle while preserving preflight telemetry helpers', () => {
    const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
    const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');
    const shellHtml = readFileSync(join(pluginRoot, 'ui', 'shell.html'), 'utf8');
    const bunHtml = readFileSync(bundleHtmlPath, 'utf8');

    const forbidden = [
      'Preflight checks',
      'jury-preflight',
      'jury-preflight-toggle',
      'data-toggle-jury-preflight',
      'juryPreflightBody',
      'juryPreflightSection',
      'juryPreflightOpen',
      'lastJuryPreflightSig',
      'renderJuryPreflight',
    ];
    for (const [label, src] of [
      ['ui/app.js', appJs],
      ['ui/styles.css', stylesCss],
      ['ui/shell.html', shellHtml],
      ['ui/foxswarm.html', bunHtml],
    ]) {
      for (const token of forbidden) {
        assert.equal(src.includes(token), false, `${label} must not contain removed Preflight UI token: ${token}`);
      }
      assert.equal(/[\u2013\u2014]/.test(src), false, `${label} must have 0 em/en dashes`);
    }

    assert.ok(appJs.includes('computeJuryPillars'), 'Jury pillar telemetry helper must stay intact');
    assert.ok(appJs.includes('summarizePreflightChecks'), 'Pure preflight summary helper must stay intact');
    assert.ok(bunHtml.includes('computeJuryPillars'), 'Compiled bundle must retain Jury pillar scoring');
  });
});
