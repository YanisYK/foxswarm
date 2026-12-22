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
 *   node scripts/sync_live_plugin.mjs [--dry-run] [--verify-only] [--target <dir>] [--json]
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
import { dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path';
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

  const files = collectAllowlistedFiles(repoRoot);
  const summary = {
    ok: true,
    mode: verifyOnly ? 'verify_only' : dryRun ? 'dry_run' : 'sync',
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

  for (const item of files) {
    const destPath = join(targetDir, ...item.rel.split('/'));
    if (!isInsideDir(targetDir, destPath)) {
      summary.ok = false;
      summary.errors.push(`Containment check failed for ${item.rel}`);
      continue;
    }
    try {
      assertPhysicalContainment(targetDir, item.rel);
    } catch (err) {
      summary.ok = false;
      summary.errors.push(String(err?.message || err));
      continue;
    }

    const srcBuf = readFileSync(item.src);
    const srcHash = sha256Buffer(srcBuf);
    let destExists = false;
    let destHash = '';

    if (existsSync(destPath)) {
      const dstSt = lstatSync(destPath);
      if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
        summary.ok = false;
        summary.errors.push(`Refusing to overwrite non-regular destination: ${item.rel}`);
        continue;
      }
      destExists = true;
      destHash = sha256File(destPath);
    }

    if (destExists && destHash === srcHash) {
      summary.unchanged += 1;
      summary.verifiedSha256 += 1;
      continue;
    }

    const reason = destExists ? 'modified' : 'missing';
    if (verifyOnly) {
      summary.ok = false;
      if (destExists) {
        summary.mismatched += 1;
      } else {
        summary.missing += 1;
      }
      summary.changes.push({ path: item.rel, action: reason, sha256: srcHash });
      continue;
    }

    if (dryRun) {
      summary.copied += 1;
      summary.changes.push({ path: item.rel, action: `would_copy:${reason}`, sha256: srcHash });
      continue;
    }

    atomicWriteFile(destPath, srcBuf, targetDir);
    const verifiedHash = sha256File(destPath);
    if (verifiedHash !== srcHash) {
      summary.ok = false;
      summary.mismatched += 1;
      summary.errors.push(`SHA-256 verification failed after copy: ${item.rel}`);
      continue;
    }
    summary.copied += 1;
    summary.verifiedSha256 += 1;
    summary.changes.push({ path: item.rel, action: `copied:${reason}`, sha256: verifiedHash });
  }

  return summary;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/sync_live_plugin.mjs [--dry-run] [--verify-only] [--target <dir>] [--json]\n'
    );
    return;
  }
  const result = syncLivePlugin(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[sync_live_plugin] mode=${result.mode} version=${result.version} ` +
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
