#!/usr/bin/env node
'use strict';

/**
 * ABOUTME: Stop hook — runs the project's affected: command on files edited since the last pass.
 * ABOUTME: Observe-only by default (logs would-block); exits 2 only under ENVOY_HOOK_PROFILE=strict.
 *
 * Ad-hoc work outside pickup gets no test check. post-edit-accumulator
 * appends every Edit/Write path to <root>/.envoy/stop-verify/pending.txt
 * (this hook's own record — stop-batch-lint deletes its shared temp file on
 * every Stop, and Stop hooks may run in parallel). When Claude stops:
 *
 *   1. stop_hook_active true            -> do nothing (Claude is already
 *                                          continuing because of a Stop hook)
 *   2. no pending files                 -> do nothing. Otherwise pending.txt
 *                                          is renamed to pending.<pid>.txt
 *                                          (see claimPending) and the run
 *                                          works from that copy
 *   3. no affected: command             -> do nothing (entries dropped so
 *                                          the file cannot grow without bound)
 *   4. TDD RED step (see isRedStep)     -> do nothing (entries kept)
 *   5. same fingerprint as the last     -> do nothing (entries kept): a
 *      failure (last-fail.json)            known failure is not re-run
 *   6. run `affected: <files>` with a timeout, the whole process group killed
 *      on timeout (lib/affected-runner.js)
 *      pass -> drop the checked entries, clear last-fail.json
 *      fail -> put them back (the next Stop re-checks once a file changes),
 *              store the fingerprint, append a would-block record to
 *              .envoy/observe-log.jsonl; exit 0, or exit 2 with the failure
 *              on stderr under ENVOY_HOOK_PROFILE=strict (ENVOY_OVERRIDE
 *              logs an override record and exits 0). A timeout is a fail.
 *
 * FAIL-OPEN: any thrown error returns 0, even under strict. Never writes to
 * stdout (Stop-hook stdout would pollute context).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..');
const { getProjectRoot, getPendingPath } = require('./post-edit-accumulator');
const { appendObserveLog } = require('./observe-gate');
const { resolveTestCommands, buildAffectedCommand } = require(path.join(PLUGIN_ROOT, 'lib', 'test-commands'));
const { runAffectedCommand, tailLines } = require(path.join(PLUGIN_ROOT, 'lib', 'affected-runner'));

// The command timeout plus the runner's 15 s backstop must stay under the
// hooks.json timeout (90 s) with 10 s to spare for hook startup and git
// calls, so Claude Code never kills the hook before the runner's
// process-group cleanup runs. MAX_TIMEOUT_MS caps the env override.
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 65000;
const TAIL_LINES = 40;
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);

function timeoutMs() {
  const n = Number(process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

/**
 * Is a repo-relative path a test file? Judged on the repo-relative path
 * only, so a temp dir or parent folder named `tests` does not count.
 * True for paths under a test/ tests/ __tests__/ spec/ directory, and for
 * names like *.test.* *.spec.* *_test.* test_*.py.
 * @param {string} rel repo-relative path, `/`-separated
 * @returns {boolean}
 */
function isTestFile(rel) {
  const parts = String(rel).split('/').filter(Boolean);
  if (parts.length === 0) return false;
  const base = parts[parts.length - 1];
  if (parts.slice(0, -1).some((d) => TEST_DIRS.has(d))) return true;
  return /\.(test|spec)\.[^.]+$/.test(base) || /_test\.[^.]+$/.test(base) || /^test_.+\.py$/.test(base);
}

function gitNames(root, extra) {
  const out = execFileSync('git', ['log', '-1', '--name-only', '-z', '--format=', ...extra], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
  });
  return out.split('\0').map((s) => s.replace(/^\n+/, '')).filter(Boolean);
}

/**
 * RED-step rule (skip the check so a deliberate failing test is not
 * flagged): EVERY file in the newest commit is a test file and was added
 * or modified (git log -1 --diff-filter=AM equals all files in it, so any
 * deletion or rename makes it not RED), AND every pending file is either
 * in that commit or a test file. So a RED commit followed by unrelated
 * source edits is still checked. Any git error -> not a RED step.
 * @param {string} root
 * @param {string[]} files repo-relative pending files
 * @returns {boolean}
 */
function isRedStep(root, files) {
  try {
    const all = gitNames(root, []);
    const am = gitNames(root, ['--diff-filter=AM']);
    if (all.length === 0 || am.length !== all.length) return false;
    const amSet = new Set(am);
    if (!all.every((f) => amSet.has(f) && isTestFile(f))) return false;
    return files.every((f) => amSet.has(f) || isTestFile(f));
  } catch {
    return false;
  }
}

// A working copy older than this cannot belong to a live run: Claude Code
// kills the hook at the hooks.json timeout (90 s). It covers a SIGKILLed
// run whose pid the OS has since given to an unrelated live process.
const STALE_COPY_MS = 5 * 60 * 1000;

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function isStale(file, pid) {
  if (!isAlive(pid)) return true;
  try { return Date.now() - fs.statSync(file).mtimeMs > STALE_COPY_MS; } catch { return false; }
}

/**
 * Claim the pending entries: merge any working copy left by a dead run
 * (dead pid, or older than STALE_COPY_MS) back into pending.txt, then
 * atomically rename pending.txt to pending.<pid>.txt and set its mtime to
 * now (rename keeps the old mtime, which would make a live copy look
 * stale). Edits made during the run land in a fresh pending.txt and are
 * never lost. Returns the copy path, or null when there is nothing pending.
 */
function claimPending(pendingPath) {
  const dir = path.dirname(pendingPath);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    const m = /^pending\.(\d+)\.txt$/.exec(name);
    if (!m || Number(m[1]) === process.pid) continue;
    const stale = path.join(dir, name);
    if (!isStale(stale, Number(m[1]))) continue;
    try {
      fs.appendFileSync(pendingPath, fs.readFileSync(stale, 'utf8'), 'utf8');
      fs.rmSync(stale, { force: true });
    } catch { /* skip an unreadable stale copy */ }
  }
  const copy = path.join(dir, `pending.${process.pid}.txt`);
  try {
    fs.renameSync(pendingPath, copy);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try { const now = new Date(); fs.utimesSync(copy, now, now); } catch { /* best effort */ }
  return copy;
}

/** One JSON-encoded path per line; a bare (legacy) line is taken as-is. */
function parseEntries(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let p = line;
    try { const v = JSON.parse(line); if (typeof v === 'string') p = v; } catch { /* bare path */ }
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Pending entries -> existing, deduped, repo-relative `/` paths inside root. */
function toRepoFiles(root, entries) {
  const realRoot = fs.realpathSync(root);
  const files = [];
  for (const entry of entries) {
    if (!fs.existsSync(entry)) continue; // deleted since the edit: drop it
    const rel = path.relative(realRoot, fs.realpathSync(entry));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue; // outside the project
    const posix = rel.split(path.sep).join('/');
    if (!files.includes(posix)) files.push(posix);
  }
  return files;
}

/**
 * Fingerprint of a check: the command plus each file's size and mtime. The
 * same fingerprint as the last failure means nothing changed, so the run
 * (and its log line) is skipped.
 */
function fingerprint(root, command, files) {
  const parts = [...files].sort().map((f) => {
    const st = fs.statSync(path.join(root, f));
    return [f, st.mtimeMs, st.size];
  });
  return crypto.createHash('sha1').update(JSON.stringify({ command, parts })).digest('hex');
}

function readLastFail(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')).fingerprint || null; } catch { return null; }
}

function overrideSet() {
  const ov = (process.env.ENVOY_OVERRIDE || '').trim().toLowerCase();
  return ov !== '' && ov !== '0' && ov !== 'false';
}

/**
 * Check the claimed entries. Returns {code, keep}: keep=true puts the
 * entries back into pending.txt (the next Stop re-checks them).
 */
function check(root, entries, lastFailPath) {
  const { affected } = resolveTestCommands(root);
  if (!affected) return { code: 0, keep: false }; // nothing will ever check them

  const files = toRepoFiles(root, entries);
  if (files.length === 0) return { code: 0, keep: false };
  if (isRedStep(root, files)) return { code: 0, keep: true };

  const command = buildAffectedCommand(affected, files);
  if (!command) return { code: 0, keep: false };

  const fp = fingerprint(root, command, files);
  if (readLastFail(lastFailPath) === fp) return { code: 0, keep: true }; // known failure, unchanged

  const { output, failure, status, timedOut } = runAffectedCommand(command, root, timeoutMs());
  if (!failure) {
    fs.rmSync(lastFailPath, { force: true });
    return { code: 0, keep: false };
  }
  fs.writeFileSync(lastFailPath, `${JSON.stringify({ fingerprint: fp, ts: new Date().toISOString() })}\n`);

  const tail = [tailLines(output, TAIL_LINES), `[stop-verify] command ${failure}`].filter(Boolean).join('\n');
  const record = {
    ts: new Date().toISOString(),
    hook: 'stop-verify',
    gate: 'stop-verify',
    kind: 'would-block',
    command,
    files,
    exitCode: status,
    timedOut,
    tail,
  };
  appendObserveLog(root, record);

  if ((process.env.ENVOY_HOOK_PROFILE || '').toLowerCase() !== 'strict') return { code: 0, keep: true };
  // Escape hatch, as in observe-gate.js: ENVOY_OVERRIDE logs and allows.
  if (overrideSet()) {
    appendObserveLog(root, { ...record, kind: 'override' });
    return { code: 0, keep: true };
  }
  // writeSync: hook-runner calls process.exit right after run() returns.
  fs.writeSync(2, `Envoy stop-verify (strict): the affected tests for files edited since the last passing check failed (command ${failure}).\n`
    + `Command: ${command}\nOutput (last ${TAIL_LINES} lines):\n${tail}\n`
    + 'Fix the failure before finishing. To override: set ENVOY_OVERRIDE=1.\n');
  return { code: 2, keep: true };
}

/**
 * Hook entry point. Never throws.
 * @param {string} rawInput Stop event JSON
 * @returns {number} 0, or 2 under strict when the affected command fails
 */
function run(rawInput) {
  try {
    let input;
    try { input = JSON.parse(rawInput || '{}'); } catch { return 0; }
    if (!input || typeof input !== 'object') return 0;
    if (input.stop_hook_active === true) return 0;

    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    const root = getProjectRoot(cwd);
    const pendingPath = getPendingPath(root);
    const copy = claimPending(pendingPath);
    if (!copy) return 0;

    let keep = true; // on any error the entries go back to pending.txt
    let text = '';
    try {
      text = fs.readFileSync(copy, 'utf8');
      const entries = parseEntries(text);
      if (entries.length === 0) { keep = false; return 0; }
      // Put back the deduplicated entries, so repeated re-queueing never grows the file.
      text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
      const result = check(root, entries, path.join(path.dirname(pendingPath), 'last-fail.json'));
      keep = result.keep;
      return result.code;
    } finally {
      try {
        // keep with no text means the copy could not be read: leave it on
        // disk so a later Stop merges it back (claimPending, dead pid).
        if (!(keep && !text)) {
          if (keep) fs.appendFileSync(pendingPath, text, 'utf8');
          fs.rmSync(copy, { force: true });
        }
      } catch { /* fail-open */ }
    }
  } catch {
    return 0; // fail-open, even under strict
  }
}

if (require.main === module) {
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch { input = ''; }
  process.exit(run(input) === 2 ? 2 : 0);
}

module.exports = { run, isTestFile, isRedStep, timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS };
