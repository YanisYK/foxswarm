#!/usr/bin/env node
/**
 * Safe, zero-dependency, SHA-256 verified sync tool for installing FoxSwarm
 * from this repository into the live Antigravity plugin directory.
 *
 * Security & HOL compliance:
 * - Pure Node.js stdlib only (no child_process, no eval, no network calls)
 * - Strict allowlist of plugin files/directories (excludes .git, tests, node_modules, caches)
 * - Containment checks + symlink rejection + atomic rename writes
 * - Post-copy SHA-256 verification for every synced file
 *
 * Usage:
 *   node scripts/sync_live_plugin.mjs [--dry-run] [--verify-only] [--layout <auto|foxswarm|arena-studio-ui>] [--target <dir>] [--json]
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_ROOT_FILES = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'package-lock.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
];

const SYNC_DIRS = [
  'shared',
  'sidecars',
  'mcp',
  'ui',
  'skills',
  'assets',
];

const SKIP_NAMES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.ruff_cache',
  '.mypy_cache',
  '.DS_Store',
  'Thumbs.db',
]);

const SKIP_EXTS = new Set(['.pyc', '.pyo', '.tmp', '.bak']);

const VALID_LAYOUTS = new Set(['auto', 'foxswarm', 'arena-studio-ui']);
const FOXSWARM_SIDECAR_PREFIX = 'sidecars/foxswarm/';
const ARENA_SIDECAR_PREFIX = 'sidecars/arena_board/';
const FOXSWARM_SIDECAR_URI = 'sidecar://foxswarm/foxswarm/';
const ARENA_SIDECAR_URI = 'sidecar://arena-studio-ui/arena_board/';
const FOXSWARM_MONITOR_PATH = 'sidecars/foxswarm/main.mjs';
const ARENA_MONITOR_PATH = 'sidecars/arena_board/main.mjs';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasArenaBoardSidecarDir(targetDir) {
  const arenaBoardDir = join(targetDir, 'sidecars', 'arena_board');
  if (!existsSync(arenaBoardDir)) return false;
  try {
    const st = lstatSync(arenaBoardDir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

export function resolveLayout(rawLayout, targetDir) {
  const requested =
    rawLayout === undefined || rawLayout === null || rawLayout === ''
      ? 'auto'
      : String(rawLayout).trim();
  if (!VALID_LAYOUTS.has(requested)) {
    throw new Error(
      `Invalid layout "${requested}": expected auto, foxswarm, or arena-studio-ui`
    );
  }
  if (requested !== 'auto') {
    return requested;
  }
  if (
    basename(targetDir).toLowerCase() === 'arena-studio-ui' ||
    hasArenaBoardSidecarDir(targetDir)
  ) {
    return 'arena-studio-ui';
  }
  return 'foxswarm';
}

export function mapDestinationRelPath(relPath, layout) {
  if (layout === 'arena-studio-ui' && relPath.startsWith(FOXSWARM_SIDECAR_PREFIX)) {
    return `${ARENA_SIDECAR_PREFIX}${relPath.slice(FOXSWARM_SIDECAR_PREFIX.length)}`;
  }
  return relPath;
}

function transformPackageJsonMonitor(rawText) {
  let pkg;
  try {
    pkg = JSON.parse(rawText);
  } catch {
    return rawText;
  }
  const currentMonitor = pkg?.scripts?.monitor;
  if (typeof currentMonitor !== 'string' || !currentMonitor.includes(FOXSWARM_MONITOR_PATH)) {
    return rawText;
  }
  const nextMonitor = currentMonitor.replaceAll(FOXSWARM_MONITOR_PATH, ARENA_MONITOR_PATH);
  const oldToken = JSON.stringify(currentMonitor);
  const newToken = JSON.stringify(nextMonitor);
  const monitorPattern = new RegExp(`("monitor"\\s*:\\s*)${escapeRegExp(oldToken)}`);
  if (monitorPattern.test(rawText)) {
    const candidate = rawText.replace(monitorPattern, (_, prefix) => `${prefix}${newToken}`);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed?.scripts?.monitor === nextMonitor) {
        return candidate;
      }
    } catch {
      // Fall through to structured serialization
    }
  }
  pkg.scripts.monitor = nextMonitor;
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const trailing = rawText.endsWith('\n') ? eol : '';
  return JSON.stringify(pkg, null, 2).replaceAll('\n', eol) + trailing;
}

export function transformContentForLayout(relPath, srcBuf, layout) {
  if (layout !== 'arena-studio-ui') {
    return srcBuf;
  }
  if (relPath === 'skills/foxswarm/SKILL.md') {
    const rawText = srcBuf.toString('utf8');
    if (!rawText.includes(FOXSWARM_SIDECAR_URI)) {
      return srcBuf;
    }
    return Buffer.from(rawText.replaceAll(FOXSWARM_SIDECAR_URI, ARENA_SIDECAR_URI), 'utf8');
  }
  if (relPath === 'package.json') {
    const rawText = srcBuf.toString('utf8');
    const updated = transformPackageJsonMonitor(rawText);
    return updated === rawText ? srcBuf : Buffer.from(updated, 'utf8');
  }
  return srcBuf;
}

function isInsideDir(baseDir, candidatePath) {
  const rel = relative(resolve(baseDir), resolve(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    verifyOnly: false,
    json: false,
    help: false,
    layout: 'auto',
    target: process.env.FOXSWARM_LIVE_PLUGIN_DIR || '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') {
      opts.dryRun = true;
    } else if (arg === '--verify-only' || arg === '--check') {
      opts.verifyOnly = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--layout' || arg === '-l') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing layout argument after --layout');
      }
      opts.layout = next;
      i += 1;
    } else if (arg.startsWith('--layout=')) {
      const val = arg.slice('--layout='.length);
      if (!val) {
        throw new Error('Missing layout argument after --layout=');
      }
      opts.layout = val;
    } else if (arg === '--target' || arg === '-t') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing directory argument after --target');
      }
      opts.target = next;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.help && !VALID_LAYOUTS.has(String(opts.layout).trim())) {
    throw new Error(
      `Invalid layout "${opts.layout}": expected auto, foxswarm, or arena-studio-ui`
    );
  }
  return opts;
}

function collectAllowlistedFiles(repoRoot) {
  const entries = [];

  for (const relName of SYNC_ROOT_FILES) {
    const absPath = join(repoRoot, relName);
    if (!existsSync(absPath)) continue;
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (!isInsideDir(repoRoot, absPath)) continue;
    entries.push({ rel: relName, src: absPath, size: st.size });
  }

  function walkDir(relDir) {
    const absDir = join(repoRoot, relDir);
    if (!existsSync(absDir)) return;
    const dirSt = lstatSync(absDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
    if (!isInsideDir(repoRoot, absDir)) return;

    const names = readdirSync(absDir).sort();
    for (const name of names) {
      if (SKIP_NAMES.has(name)) continue;
      const childRel = `${relDir}/${name}`;
      const childAbs = join(absDir, name);
      if (!isInsideDir(repoRoot, childAbs)) continue;
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walkDir(childRel);
      } else if (st.isFile()) {
        if (SKIP_EXTS.has(extname(name).toLowerCase())) continue;
        entries.push({ rel: childRel, src: childAbs, size: st.size });
      }
    }
  }

  for (const dirName of SYNC_DIRS) {
    walkDir(dirName);
  }

  return entries;
}

function assertPhysicalContainment(targetDir, relPath) {
  if (existsSync(targetDir)) {
    const rootSt = lstatSync(targetDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new Error(`Refusing non-directory or symlink target root: ${targetDir}`);
    }
  }
  const parts = relPath.split('/').filter(Boolean);
  let cur = targetDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = join(cur, parts[i]);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing symlink or non-directory ancestor in destination: ${parts.slice(0, i + 1).join('/')}`);
      }
    }
  }
  if (existsSync(targetDir)) {
    const realRoot = realpathSync(targetDir);
    let checkDir = dirname(join(targetDir, ...parts));
    while (!existsSync(checkDir) && checkDir !== targetDir && dirname(checkDir) !== checkDir) {
      checkDir = dirname(checkDir);
    }
    if (existsSync(checkDir)) {
      const realParent = realpathSync(checkDir);
      if (realParent !== realRoot && !isInsideDir(realRoot, realParent)) {
        throw new Error(`Destination parent escapes target root: ${relPath}`);
      }
    }
  }
}

function atomicWriteFile(destPath, dataBuffer, targetDir) {
  const parentDir = dirname(destPath);
  mkdirSync(parentDir, { recursive: true });
  if (targetDir && existsSync(targetDir)) {
    const realRoot = realpathSync(targetDir);
    const realParent = realpathSync(parentDir);
    if (realParent !== realRoot && !isInsideDir(realRoot, realParent)) {
      throw new Error(`Refusing write outside physical target root: ${destPath}`);
    }
  }
  const tmpPath = `${destPath}.sync.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, dataBuffer);
    renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function syncSingleFile(item, ctx, summary) {
  const destRel = mapDestinationRelPath(item.rel, ctx.layout);
  const destPath = join(ctx.targetDir, ...destRel.split('/'));
  if (!isInsideDir(ctx.targetDir, destPath)) {
    summary.ok = false;
    summary.errors.push(`Containment check failed for ${destRel}`);
    return;
  }
  try {
    assertPhysicalContainment(ctx.targetDir, destRel);
  } catch (err) {
    summary.ok = false;
    summary.errors.push(String(err?.message || err));
    return;
  }

  const srcBuf = readFileSync(item.src);
  const expectedBuf = transformContentForLayout(item.rel, srcBuf, ctx.layout);
  const expectedHash = sha256Buffer(expectedBuf);
  let destExists = false;
  let destHash = '';

  if (existsSync(destPath)) {
    const dstSt = lstatSync(destPath);
    if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
      summary.ok = false;
      summary.errors.push(`Refusing to overwrite non-regular destination: ${destRel}`);
      return;
    }
    destExists = true;
    destHash = sha256File(destPath);
  }

  if (destExists && destHash === expectedHash) {
    summary.unchanged += 1;
    summary.verifiedSha256 += 1;
    return;
  }

  const reason = destExists ? 'modified' : 'missing';
  if (ctx.verifyOnly) {
    summary.ok = false;
    if (destExists) {
      summary.mismatched += 1;
    } else {
      summary.missing += 1;
    }
    summary.changes.push({ path: destRel, action: reason, sha256: expectedHash });
    return;
  }

  if (ctx.dryRun) {
    summary.copied += 1;
    summary.changes.push({ path: destRel, action: `would_copy:${reason}`, sha256: expectedHash });
    return;
  }

  atomicWriteFile(destPath, expectedBuf, ctx.targetDir);
  const verifiedHash = sha256File(destPath);
  if (verifiedHash !== expectedHash) {
    summary.ok = false;
    summary.mismatched += 1;
    summary.errors.push(`SHA-256 verification failed after copy: ${destRel}`);
    return;
  }
  summary.copied += 1;
  summary.verifiedSha256 += 1;
  summary.changes.push({ path: destRel, action: `copied:${reason}`, sha256: verifiedHash });
}

export function syncLivePlugin(options = {}) {
  const scriptPath = fileURLToPath(import.meta.url);
  const repoRoot = resolve(options.repoRoot || join(dirname(scriptPath), '..'));
  const dryRun = Boolean(options.dryRun);
  const verifyOnly = Boolean(options.verifyOnly);

  const manifestPath = join(repoRoot, 'plugin.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing plugin.json in source repo: ${repoRoot}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest?.name !== 'foxswarm') {
    throw new Error(`Unexpected plugin.json name: ${String(manifest?.name || '')}`);
  }

  const rawTarget = String(options.target || '').trim();
  const targetDir = resolve(
    rawTarget || join(homedir(), '.gemini', 'config', 'plugins', 'foxswarm')
  );
  if (!targetDir || parse(targetDir).root === targetDir) {
    throw new Error(`Refusing unsafe target root directory: ${targetDir}`);
  }
  if (targetDir === repoRoot || isInsideDir(repoRoot, targetDir)) {
    throw new Error(`Target directory cannot be inside source repository: ${targetDir}`);
  }

  const layout = resolveLayout(options.layout, targetDir);
  const files = collectAllowlistedFiles(repoRoot);
  const summary = {
    ok: true,
    mode: verifyOnly ? 'verify_only' : dryRun ? 'dry_run' : 'sync',
    layout,
    version: String(manifest.version || ''),
    repoRoot,
    targetDir,
    totalFiles: files.length,
    copied: 0,
    unchanged: 0,
    mismatched: 0,
    missing: 0,
    verifiedSha256: 0,
    changes: [],
    errors: [],
  };

  const ctx = { targetDir, layout, dryRun, verifyOnly };
  for (const item of files) {
    syncSingleFile(item, ctx, summary);
  }

  return summary;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/sync_live_plugin.mjs [--dry-run] [--verify-only] ' +
      '[--layout <auto|foxswarm|arena-studio-ui>] [--target <dir>] [--json]\n'
    );
    return;
  }
  const result = syncLivePlugin(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[sync_live_plugin] mode=${result.mode} layout=${result.layout} version=${result.version} ` +
      `total=${result.totalFiles} copied=${result.copied} unchanged=${result.unchanged} ` +
      `verified_sha256=${result.verifiedSha256} errors=${result.errors.length}\n`
    );
    for (const ch of result.changes.slice(0, 25)) {
      process.stdout.write(`  - ${ch.action} ${ch.path} (${ch.sha256.slice(0, 12)})\n`);
    }
    if (result.changes.length > 25) {
      process.stdout.write(`  ... and ${result.changes.length - 25} more file(s)\n`);
    }
    for (const err of result.errors) {
      process.stderr.write(`ERROR: ${err}\n`);
    }
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[sync_live_plugin] ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
