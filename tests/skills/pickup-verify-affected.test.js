#!/usr/bin/env node
/**
 * Pickup preflight — `--verify-affected <rev>` mode — Test Suite (#101 task-4).
 *
 * Run: node tests/skills/pickup-verify-affected.test.js
 *
 * Pickup tracks tasks in .envoy-tasks/<n>.json, so Claude Code's
 * TaskCompleted hook never fires for it. Before Step 13 marks a task done,
 * the orchestrator runs `preflight.js --verify-affected <task-base-sha>`:
 * it resolves the project's `affected:` command (lib/test-commands.js),
 * runs it on the task's diff (<rev>..HEAD, deleted files excluded) and
 * prints `## STATUS: ok|degraded|fatal`. The happy/failing/no-command
 * paths are covered by tests/evals/pickup/scenarios.json; this file covers
 * the edges.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync, execFileSync } = require('child_process');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  \x1b[32m✓\x1b[0m ${name}\n`);
  } catch (err) {
    failed++;
    process.stdout.write(`  \x1b[31m✗\x1b[0m ${name}\n    ${err.message}\n`);
  }
}

const REPO_ROOT = path.join(__dirname, '..', '..');
const PREFLIGHT = path.join(REPO_ROOT, 'skills', 'pickup', 'preflight.js');

const tmpRoots = [];
function makeTmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pickup-affected-'));
  tmpRoots.push(d);
  return d;
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=envoy-test', '-c', 'user.email=envoy-test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    // Ignore the user's global and system git config (hooks, templates, signing).
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

function write(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// Repo with a base commit (CLAUDE.md + recorder script) and returns the base sha.
function makeRepo(claudeMd) {
  const dir = makeTmpDir();
  git(dir, ['init', '-q']);
  if (claudeMd !== null) write(dir, 'CLAUDE.md', claudeMd);
  // Records its argv so a test can see exactly which files were passed.
  write(dir, 'record.js', "require('fs').writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));\n");
  write(dir, 'old.js', 'old\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return { dir, base: git(dir, ['rev-parse', 'HEAD']) };
}

function run(cwd, args, extraEnv = {}) {
  const r = spawnSync('node', [PREFLIGHT, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, ENVOY_REPO_ROOT: REPO_ROOT, ...extraEnv },
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const first = (r.stdout || '').split('\n').find((l) => l.trim() !== '') || '';
  return { code: r.status, out, first, status: (out.match(/## STATUS: (\w+)/) || [])[1] };
}

const RECORD_MD = '# P\n\n## Test Command\n\naffected: node record.js\n';

test('--verify-affected with no <rev> -> usage error exit 2, no session state touched', () => {
  const { dir } = makeRepo(RECORD_MD);
  const r = run(dir, ['--verify-affected']);
  assert.strictEqual(r.code, 2, r.out);
  assert.ok(!fs.existsSync(path.join(dir, '.envoy', 'pickup', 'session.json')));
});

test('--verify-affected with an extra argument -> usage error exit 2', () => {
  const { dir, base } = makeRepo(RECORD_MD);
  const r = run(dir, ['--verify-affected', base, 'extra']);
  assert.strictEqual(r.code, 2, r.out);
});

test('unresolvable <rev> -> degraded (never a silent pass), command not run', () => {
  const { dir } = makeRepo(RECORD_MD);
  const r = run(dir, ['--verify-affected', 'no-such-rev']);
  assert.strictEqual(r.first, '## STATUS: degraded', r.out);
  assert.notStrictEqual(r.code, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'argv.json')), 'affected command must not run');
});

test('option-looking <rev> is rejected as degraded, not passed to git as a flag', () => {
  const { dir } = makeRepo(RECORD_MD);
  const r = run(dir, ['--verify-affected', '--output=/tmp/x']);
  assert.strictEqual(r.first, '## STATUS: degraded', r.out);
});

test('not a git repo -> degraded', () => {
  const dir = makeTmpDir();
  write(dir, 'CLAUDE.md', RECORD_MD);
  const r = run(dir, ['--verify-affected', 'HEAD~1']);
  assert.strictEqual(r.first, '## STATUS: degraded', r.out);
});

test('no affected: line + unresolvable <rev> -> ok, skipped (behaves as today, not degraded)', () => {
  const { dir } = makeRepo('# P\n');
  const r = run(dir, ['--verify-affected', 'no-such-rev']);
  assert.strictEqual(r.first, '## STATUS: ok', r.out);
  assert.strictEqual(r.code, 0);
  assert.ok(/skipped: no affected: command/i.test(r.out), r.out);
});

test('no affected: line + not a git repo -> ok, skipped (behaves as today, not degraded)', () => {
  const dir = makeTmpDir();
  const r = run(dir, ['--verify-affected', 'HEAD~1']);
  assert.strictEqual(r.first, '## STATUS: ok', r.out);
  assert.strictEqual(r.code, 0);
  assert.ok(/skipped: no affected: command/i.test(r.out), r.out);
});

test('deleted files are excluded; changed paths are passed one per argument', () => {
  const { dir, base } = makeRepo(RECORD_MD);
  fs.rmSync(path.join(dir, 'old.js'));
  write(dir, 'src/a b.js', 'a\n');
  write(dir, 'src/c.js', 'c\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'task']);
  const r = run(dir, ['--verify-affected', base]);
  assert.strictEqual(r.first, '## STATUS: ok', r.out);
  assert.strictEqual(r.code, 0);
  const argv = JSON.parse(fs.readFileSync(path.join(dir, 'argv.json'), 'utf8'));
  assert.deepStrictEqual(argv.sort(), ['src/a b.js', 'src/c.js']);
});

test('no changed files since <rev> -> ok, skipped, command not run', () => {
  const { dir, base } = makeRepo(RECORD_MD);
  const r = run(dir, ['--verify-affected', base]);
  assert.strictEqual(r.first, '## STATUS: ok', r.out);
  assert.ok(/skipped: no changed files/i.test(r.out), r.out);
  assert.ok(!fs.existsSync(path.join(dir, 'argv.json')));
});

test('unsafe affected: line -> warning printed, skipped (never executed)', () => {
  const { dir, base } = makeRepo('# P\n\n## Test Command\n\naffected: node record.js && touch pwned\n');
  write(dir, 'src/c.js', 'c\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'task']);
  const r = run(dir, ['--verify-affected', base]);
  assert.strictEqual(r.first, '## STATUS: ok', r.out);
  assert.ok(/WARNING:/.test(r.out), 'expected the rejected-template warning');
  assert.ok(!fs.existsSync(path.join(dir, 'pwned')));
  assert.ok(!fs.existsSync(path.join(dir, 'argv.json')));
});

test('command exceeding the timeout -> fatal (not ok)', () => {
  const { dir, base } = makeRepo('# P\n\n## Test Command\n\naffected: node hang.js\n');
  write(dir, 'hang.js', 'setTimeout(() => {}, 60000);\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'task']);
  const r = run(dir, ['--verify-affected', base], { ENVOY_AFFECTED_TIMEOUT_MS: '500' });
  assert.strictEqual(r.first, '## STATUS: fatal', r.out);
  assert.ok(/timed out/i.test(r.out), r.out);
});

// Read worker.pid right after run(), before any assertion, so the finally
// block can always kill the worker. null when the file is missing.
function readPid(dir, name = 'worker.pid') {
  try { return Number(fs.readFileSync(path.join(dir, name), 'utf8')) || null; } catch (_) { return null; }
}

// Test-side cleanup: kill the worker and (if recorded) its spawner.
function reap(dir, pid) {
  for (const p of [pid, readPid(dir, 'spawner.pid')]) {
    if (p && alive(p)) { try { process.kill(p, 'SIGKILL'); } catch (_) {} }
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

test('timeout kills the whole process group: a background worker does not survive', () => {
  const { dir, base } = makeRepo('# P\n\n## Test Command\n\naffected: node spawner.js\n');
  // Starts a worker in the same process group, records its pid, then hangs.
  write(dir, 'spawner.js', [
    "const { spawn } = require('child_process');",
    "const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "require('fs').writeFileSync('worker.pid', String(w.pid));",
    "require('fs').writeFileSync('spawner.pid', String(process.pid));",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'task']);
  let pid = null;
  try {
    const r = run(dir, ['--verify-affected', base], { ENVOY_AFFECTED_TIMEOUT_MS: '1500' });
    pid = readPid(dir);
    assert.strictEqual(r.first, '## STATUS: fatal', r.out);
    assert.ok(/timed out/i.test(r.out), r.out);
    const deadline = Date.now() + 2000;
    while (alive(pid) && Date.now() < deadline) { /* wait for the kill to land */ }
    assert.ok(!alive(pid), `worker ${pid} survived the timeout`);
  } finally {
    reap(dir, pid);
  }
});

test('passing command that leaves a background worker -> ok, worker cleaned up, no hang', () => {
  const { dir, base } = makeRepo('# P\n\n## Test Command\n\naffected: node leaver.js\n');
  write(dir, 'leaver.js', [
    "const { spawn } = require('child_process');",
    "const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
    "require('fs').writeFileSync('worker.pid', String(w.pid));",
    'w.unref();',
    "console.log('done');",
    '',
  ].join('\n'));
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'task']);
  let pid = null;
  try {
    const started = Date.now();
    const r = run(dir, ['--verify-affected', base], { ENVOY_AFFECTED_TIMEOUT_MS: '8000' });
    pid = readPid(dir);
    assert.strictEqual(r.first, '## STATUS: ok', r.out);
    assert.ok(Date.now() - started < 6000, 'must not wait for the leftover worker');
    const deadline = Date.now() + 2000;
    while (alive(pid) && Date.now() < deadline) { /* wait */ }
    assert.ok(!alive(pid), `worker ${pid} survived`);
  } finally {
    reap(dir, pid);
  }
});

test('SIGHUP to the preflight process group kills the command group (runner cleanup)', () => {
  // The command runs in its own process group, so a hangup sent to the
  // preflight's group reaches only preflight + runner; the runner must
  // pass it on as a group kill.
  const { dir, base } = makeRepo('# P\n\n## Test Command\n\naffected: node spawner.js\n');
  write(dir, 'spawner.js', [
    "const { spawn } = require('child_process');",
    "const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "require('fs').writeFileSync('worker.pid', String(w.pid));",
    "require('fs').writeFileSync('spawner.pid', String(process.pid));",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'task']);
  const driver = `
    const { spawn } = require('child_process');
    const fs = require('fs');
    const [preflight, base] = process.argv.slice(1);
    const p = spawn(process.execPath, [preflight, '--verify-affected', base], { detached: true, stdio: 'ignore' });
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (fs.existsSync('worker.pid') || Date.now() - t0 > 8000) {
        clearInterval(iv);
        setTimeout(() => { try { process.kill(-p.pid, 'SIGHUP'); } catch (_) {} }, 200);
        setTimeout(() => process.exit(0), 1500);
      }
    }, 50);
  `;
  spawnSync(process.execPath, ['-e', driver, '--', PREFLIGHT, base], {
    cwd: dir, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, ENVOY_REPO_ROOT: REPO_ROOT, ENVOY_AFFECTED_TIMEOUT_MS: '20000' },
  });
  const pid = readPid(dir);
  try {
    assert.ok(pid, 'worker never started');
    const deadline = Date.now() + 2000;
    while (alive(pid) && Date.now() < deadline) { /* wait */ }
    assert.ok(!alive(pid), `worker ${pid} survived SIGHUP`);
  } finally {
    reap(dir, pid);
  }
});

test('default timeout plus the 15 s backstop stays under the Bash tool 600 s maximum', () => {
  const src = fs.readFileSync(PREFLIGHT, 'utf8');
  const m = src.match(/const DEFAULT_AFFECTED_TIMEOUT_MS = ([\d *]+);/);
  assert.ok(m, 'DEFAULT_AFFECTED_TIMEOUT_MS not found');
  const ms = m[1].split('*').reduce((acc, x) => acc * Number(x.trim()), 1);
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'affected-runner.js'), 'utf8');
  assert.ok(/timeout: timeoutMs \+ 15000/.test(runnerSrc), 'backstop changed: update this test');
  assert.ok(ms + 15000 < 600000, `default ${ms} ms + 15 s backstop must be < 600000 ms`);
});

test('briefing prints the affected command even when only affected: is declared', () => {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, '.envoy-tasks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.envoy-tasks', '40.json'), JSON.stringify({
    $schemaVersion: '1', issueNumber: 40, strategy: 'batch',
    tasks: [{ id: 'task-1', title: 'Add feature', files: ['src/foo.ts'], acceptance: ['works'] }],
  }));
  write(dir, 'CLAUDE.md', '# P\n\n## Test Command\n\naffected: scripts/test-affected.sh\n');
  const r = run(dir, [], { ENVOY_ISSUE_NUMBER: '40' });
  assert.strictEqual(r.status, 'ok', r.out);
  assert.ok(/Affected: scripts\/test-affected\.sh/.test(r.out), r.out);
});

test('briefing says the affected check is inactive when no affected: command resolves', () => {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, '.envoy-tasks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.envoy-tasks', '41.json'), JSON.stringify({
    $schemaVersion: '1', issueNumber: 41, strategy: 'batch',
    tasks: [{ id: 'task-1', title: 'Add feature', files: ['src/foo.ts'], acceptance: ['works'] }],
  }));
  write(dir, 'CLAUDE.md', '# P\n\n## Test Command\n\nfull: npm test\n');
  const r = run(dir, [], { ENVOY_ISSUE_NUMBER: '41' });
  assert.strictEqual(r.status, 'ok', r.out);
  assert.ok(/affected check inactive/.test(r.out), r.out);
});

for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
