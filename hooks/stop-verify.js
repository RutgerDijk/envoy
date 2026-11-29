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
 *   2. no pending files                 -> do nothing
 *   3. no affected: command             -> do nothing (pending file dropped
 *                                          so it cannot grow without bound)
 *   4. TDD RED step (see isRedStep)     -> do nothing
 *   5. run `affected: <files>` with a timeout, the whole process group killed
 *      on timeout (lib/affected-runner.js)
 *      pass -> clear the checked pending entries
 *      fail -> keep them (the next Stop re-checks), append a would-block
 *              record to .envoy/observe-log.jsonl; exit 0, or exit 2 with
 *              the failure on stderr under ENVOY_HOOK_PROFILE=strict.
 *              A timeout counts as a fail.
 *
 * FAIL-OPEN: any thrown error returns 0, even under strict. Never writes to
 * stdout (Stop-hook stdout would pollute context).
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..');
const { getProjectRoot, getPendingPath } = require('./post-edit-accumulator');
const { appendObserveLog } = require('./observe-gate');
const { resolveTestCommands, buildAffectedCommand } = require(path.join(PLUGIN_ROOT, 'lib', 'test-commands'));
const { runAffectedCommand, tailLines } = require(path.join(PLUGIN_ROOT, 'lib', 'affected-runner'));

// 2 min: plus the runner's 15 s backstop it stays under the hooks.json
// timeout (180 s), so Claude Code never kills the hook before the runner's
// process-group cleanup runs.
const DEFAULT_TIMEOUT_MS = 120000;
const TAIL_LINES = 40;
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);

function timeoutMs() {
  const n = Number(process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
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
  return out.split('\0').map((s) => s.trim()).filter(Boolean);
}

/**
 * RED-step rule (skip the check so a deliberate failing test is not
 * flagged): the newest commit ADDS only files and all of them are test
 * files (git log -1 --diff-filter=A equals all files in it, every one a
 * test file), AND every pending file is either in that commit or a test
 * file. So a RED commit followed by unrelated source edits is still
 * checked. A commit that only modifies an existing test file is not a RED
 * step under this rule. Any git error -> not a RED step (run the check).
 * @param {string} root
 * @param {string[]} files repo-relative pending files
 * @returns {boolean}
 */
function isRedStep(root, files) {
  try {
    const all = gitNames(root, []);
    const added = gitNames(root, ['--diff-filter=A']);
    if (added.length === 0 || added.length !== all.length) return false;
    const addedSet = new Set(added);
    if (!all.every((f) => addedSet.has(f) && isTestFile(f))) return false;
    return files.every((f) => addedSet.has(f) || isTestFile(f));
  } catch {
    return false;
  }
}

/** Remove `checked` lines from the pending file, keeping lines added since. */
function clearPending(pendingPath, checked) {
  let current = '';
  try { current = fs.readFileSync(pendingPath, 'utf8'); } catch { return; }
  const rest = current.split('\n').filter((l) => l && !checked.has(l));
  if (rest.length === 0) fs.rmSync(pendingPath, { force: true });
  else fs.writeFileSync(pendingPath, `${rest.join('\n')}\n`, 'utf8');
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
    if (!fs.existsSync(pendingPath)) return 0;
    const entries = [...new Set(fs.readFileSync(pendingPath, 'utf8').split('\n').filter(Boolean))];
    if (entries.length === 0) return 0;

    const { affected } = resolveTestCommands(root);
    if (!affected) {
      fs.rmSync(pendingPath, { force: true }); // nothing will ever check them
      return 0;
    }

    const checked = new Set(entries);
    const files = toRepoFiles(root, entries);
    if (files.length === 0) {
      clearPending(pendingPath, checked);
      return 0;
    }
    if (isRedStep(root, files)) return 0;

    const command = buildAffectedCommand(affected, files);
    if (!command) return 0;

    const { output, failure, status, timedOut } = runAffectedCommand(command, root, timeoutMs());
    if (!failure) {
      clearPending(pendingPath, checked);
      return 0;
    }

    const tail = [tailLines(output, TAIL_LINES), `[stop-verify] command ${failure}`].filter(Boolean).join('\n');
    appendObserveLog(root, {
      ts: new Date().toISOString(),
      hook: 'stop-verify',
      gate: 'stop-verify',
      kind: 'would-block',
      command,
      files,
      exitCode: status,
      timedOut,
      tail,
    });

    if ((process.env.ENVOY_HOOK_PROFILE || '').toLowerCase() === 'strict') {
      // writeSync: hook-runner calls process.exit right after run() returns.
      fs.writeSync(2, `Envoy stop-verify (strict): the affected tests for files edited since the last passing check failed (command ${failure}).\n`
        + `Command: ${command}\nOutput (last ${TAIL_LINES} lines):\n${tail}\n`
        + 'Fix the failure before finishing.\n');
      return 2;
    }
    return 0;
  } catch {
    return 0; // fail-open, even under strict
  }
}

if (require.main === module) {
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch { input = ''; }
  process.exit(run(input) === 2 ? 2 : 0);
}

module.exports = { run, isTestFile, isRedStep, DEFAULT_TIMEOUT_MS };
