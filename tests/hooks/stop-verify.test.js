#!/usr/bin/env node
/**
 * stop-verify Stop hook — Test Suite (#101 task-5).
 *
 * Run: node tests/hooks/stop-verify.test.js
 *
 * post-edit-accumulator records every Edit/Write path in a pending file that
 * stop-verify owns (.envoy/stop-verify/pending.txt). When Claude stops,
 * stop-verify runs the project's `affected:` command on the pending files.
 * Default profile: a failure is logged as a would-block record in
 * .envoy/observe-log.jsonl and the hook exits 0. ENVOY_HOOK_PROFILE=strict:
 * exit 2 with the failure on stderr. Pending entries clear only on a pass.
 *
 * Every "does nothing" test has a positive control in the same fixture: the
 * command is first shown to run, so a missing hook cannot pass the skip test.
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
const HOOK_RUNNER = path.join(REPO_ROOT, 'hooks', 'hook-runner.js');
const HOOKS_JSON = path.join(REPO_ROOT, 'hooks', 'hooks.json');
const SESSION = `stop-verify-test-${process.pid}`;

const tmpRoots = [];
function makeTmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-verify-'));
  tmpRoots.push(d);
  return d;
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=envoy-test', '-c', 'user.email=envoy-test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

function write(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// check.js: appends its argv as one JSON line to runs.jsonl, prints BOOM and
// exits 1 when a FAIL file exists, else exits 0.
const CHECK_JS = [
  "const fs = require('fs');",
  "fs.appendFileSync('runs.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');",
  "if (fs.existsSync('FAIL')) { console.log('line one'); console.error('BOOM last line'); process.exit(1); }",
  "console.log('all good');",
  '',
].join('\n');
const AFFECTED_MD = '# P\n\n## Test Command\n\naffected: node check.js\n';

// Repo with a base commit: CLAUDE.md, check.js, src/a.js.
function makeRepo(claudeMd = AFFECTED_MD) {
  const dir = makeTmpDir();
  git(dir, ['init', '-q']);
  if (claudeMd !== null) write(dir, 'CLAUDE.md', claudeMd);
  write(dir, 'check.js', CHECK_JS);
  write(dir, 'src/a.js', 'a\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['ENVOY_HOOK_PROFILE', 'ENVOY_DISABLED_HOOKS', 'ENVOY_OVERRIDE', 'ENVOY_STOP_VERIFY_TIMEOUT_MS', 'CLAUDE_SESSION_ID']) delete env[k];
  return {
    ...env,
    CLAUDE_SESSION_ID: SESSION,
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function hook(name, cwd, payload, extraEnv = {}) {
  const r = spawnSync(process.execPath, [HOOK_RUNNER, name], {
    cwd, encoding: 'utf8', input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: cleanEnv(extraEnv), timeout: 30000,
  });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Simulate a PostToolUse Edit/Write on <rel> (absolute path, like Claude Code).
function edit(dir, rel, tool = 'Edit') {
  return hook('post-edit-accumulator', dir, {
    tool_name: tool, cwd: dir, tool_input: { file_path: path.join(dir, rel) },
  });
}

function stop(dir, extraEnv = {}, payload = {}) {
  return hook('stop-verify', dir, { hook_event_name: 'Stop', cwd: dir, stop_hook_active: false, ...payload }, extraEnv);
}

function runs(dir) {
  const p = path.join(dir, 'runs.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function observeLog(dir) {
  const p = path.join(dir, '.envoy', 'observe-log.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const PENDING = path.join('.envoy', 'stop-verify', 'pending.txt');
function pending(dir) {
  const p = path.join(dir, PENDING);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const LAST_FAIL = path.join('.envoy', 'stop-verify', 'last-fail.json');

process.stdout.write('\n\x1b[1mregistration\x1b[0m\n');

test('hooks.json registers stop-verify under Stop via hook-runner, standard+strict, with a timeout', () => {
  const cfg = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  const entries = (cfg.hooks.Stop || []).flatMap((g) => g.hooks || []);
  const e = entries.find((h) => /hook-runner\.js" stop-verify$/.test(h.command));
  assert.ok(e, 'no stop-verify Stop entry');
  assert.deepStrictEqual(e._profiles, ['standard', 'strict']);
  assert.ok(Number.isInteger(e.timeout) && e.timeout > 0, 'explicit timeout (seconds) required');
  assert.ok(!e._async, 'stop-verify must not be async: strict needs its exit code');
});

test('hook-runner HOOK_PROFILES has stop-verify for standard+strict', () => {
  const { HOOK_PROFILES } = require(HOOK_RUNNER);
  assert.deepStrictEqual(HOOK_PROFILES['stop-verify'], ['standard', 'strict']);
});

test('ENVOY_STOP_VERIFY_TIMEOUT_MS is capped below the hooks.json backstop', () => {
  const cfg = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  const e = cfg.hooks.Stop.flatMap((g) => g.hooks).find((h) => /stop-verify$/.test(h.command));
  const { timeoutMs, MAX_TIMEOUT_MS } = require(path.join(REPO_ROOT, 'hooks', 'stop-verify.js'));
  assert.ok(e.timeout * 1000 - (MAX_TIMEOUT_MS + 15000) >= 10000, `${MAX_TIMEOUT_MS} ms cap leaves under 10 s for hook startup before the runner backstop`);
  const prev = process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS;
  try {
    process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS = '600000';
    assert.strictEqual(timeoutMs(), MAX_TIMEOUT_MS);
    process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS = '3000';
    assert.strictEqual(timeoutMs(), 3000);
  } finally {
    if (prev === undefined) delete process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS; else process.env.ENVOY_STOP_VERIFY_TIMEOUT_MS = prev;
  }
});

test('hooks.json timeout exceeds the default command timeout plus the runner backstop', () => {
  const cfg = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  const e = cfg.hooks.Stop.flatMap((g) => g.hooks).find((h) => /stop-verify$/.test(h.command));
  const { DEFAULT_TIMEOUT_MS } = require(path.join(REPO_ROOT, 'hooks', 'stop-verify.js'));
  assert.strictEqual(DEFAULT_TIMEOUT_MS, 60000);
  assert.ok(e.timeout * 1000 > DEFAULT_TIMEOUT_MS + 15000, `${e.timeout}s too short`);
  assert.ok(e.timeout <= 90, `${e.timeout}s backstop holds a stuck Stop longer than needed`);
});

process.stdout.write('\n\x1b[1maccumulator -> pending file\x1b[0m\n');

test('post-edit-accumulator records every Edit/Write path (any extension) in the pending file', () => {
  const dir = makeRepo();
  write(dir, 'README.md', 'x\n');
  edit(dir, 'src/a.js');
  edit(dir, 'README.md', 'Write');
  const p = pending(dir).map((f) => path.basename(f));
  assert.ok(p.includes('a.js'), p.join(','));
  assert.ok(p.includes('README.md'), p.join(','));
});

test('edit inside a nested worktree (own .git file) -> entry goes to the nested root, not the cwd root', () => {
  const dir = makeRepo();
  const wt = path.join(dir, '.worktrees', 'wt');
  write(wt, '.git', 'gitdir: /nonexistent/worktrees/wt\n');
  write(wt, 'src/x.js', 'x\n');
  hook('post-edit-accumulator', dir, { tool_name: 'Edit', cwd: dir, tool_input: { file_path: path.join(wt, 'src/x.js') } });
  assert.deepStrictEqual(pending(dir), [], 'main root pending must stay empty');
  assert.deepStrictEqual(pending(wt).map((f) => path.basename(f)), ['x.js']);
});

test('edited file outside any git repo -> entry falls back to the cwd root', () => {
  const dir = makeRepo();
  const outside = makeTmpDir();
  write(outside, 'y.js', 'y\n');
  hook('post-edit-accumulator', dir, { tool_name: 'Edit', cwd: dir, tool_input: { file_path: path.join(outside, 'y.js') } });
  assert.ok(!fs.existsSync(path.join(outside, '.envoy')), 'must not create .envoy next to a stray file');
  assert.strictEqual(pending(dir).length, 1);
});

test('deleting the stop-batch-lint accumulator file does not hide edits from stop-verify', () => {
  const dir = makeRepo();
  const { getAccumulatorPath } = require(path.join(REPO_ROOT, 'hooks', 'post-edit-accumulator.js'));
  const prev = process.env.CLAUDE_SESSION_ID;
  process.env.CLAUDE_SESSION_ID = SESSION;
  const accPath = getAccumulatorPath();
  if (prev === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = prev;
  edit(dir, 'src/a.js');
  assert.ok(fs.existsSync(accPath), 'batch-lint accumulator should exist after the edit');
  hook('stop-batch-lint', dir, { hook_event_name: 'Stop', cwd: dir });
  assert.ok(!fs.existsSync(accPath), 'stop-batch-lint should have deleted its own file');
  const r = stop(dir);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
});

process.stdout.write('\n\x1b[1mrun and outcome\x1b[0m\n');

test('edits + affected: -> command runs on the pending files (repo-relative, deduped)', () => {
  const dir = makeRepo();
  edit(dir, 'src/a.js');
  edit(dir, 'src/a.js');
  const r = stop(dir);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
  assert.strictEqual(r.stdout, '', 'must not print to stdout');
});

test('pass clears pending; the next Stop does not re-run', () => {
  const dir = makeRepo();
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(pending(dir), []);
  assert.strictEqual(stop(dir).code, 0);
  assert.strictEqual(runs(dir).length, 1, 'second Stop must not re-run');
  assert.deepStrictEqual(observeLog(dir), []);
});

test('observe (default profile): failure -> would-block record appended, exit 0, nothing on stdout', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  const r = stop(dir);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const log = observeLog(dir);
  assert.strictEqual(log.length, 1, JSON.stringify(log));
  const rec = log[0];
  assert.strictEqual(rec.hook, 'stop-verify');
  assert.strictEqual(rec.kind, 'would-block');
  assert.strictEqual(rec.gate, 'stop-verify', 'gate field, like the other observe-log records');
  assert.ok(typeof rec.ts === 'string' && !Number.isNaN(Date.parse(rec.ts)));
  assert.ok(/node check\.js/.test(rec.command), rec.command);
  assert.deepStrictEqual(rec.files, ['src/a.js']);
  assert.strictEqual(rec.exitCode, 1);
  assert.ok(/BOOM last line/.test(rec.tail), rec.tail);
});

test('fail keeps pending; the next Stop re-checks', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  stop(dir);
  assert.strictEqual(pending(dir).length, 1, 'pending must survive a failure');
  fs.rmSync(path.join(dir, 'FAIL'));
  // the fix is an edit: new size/mtime, so the fingerprint changes
  write(dir, 'src/a.js', 'a fixed\n');
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.strictEqual(runs(dir).length, 2, 'second Stop must re-run');
  assert.deepStrictEqual(pending(dir), [], 'pass clears pending');
  assert.ok(!fs.existsSync(path.join(dir, LAST_FAIL)), 'pass clears last-fail.json');
});

test('known failure is not re-run: same fingerprint -> no run, no new log line (both modes)', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.strictEqual(runs(dir).length, 1);
  assert.ok(fs.existsSync(path.join(dir, LAST_FAIL)), 'fingerprint stored on fail');
  assert.strictEqual(stop(dir).code, 0);
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 0, 'strict also skips a known failure');
  assert.strictEqual(runs(dir).length, 1, 'unchanged failing set must not re-run');
  assert.strictEqual(observeLog(dir).length, 1, 'no new log line');
  assert.strictEqual(pending(dir).length, 1, 'pending kept');
  // touch the file (new mtime) -> runs again
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, 'src/a.js'), later, later);
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
  assert.strictEqual(runs(dir).length, 2);
  assert.strictEqual(observeLog(dir).length, 2);
});

test('race: an entry appended to pending.txt during the run survives a pass (partial clear)', () => {
  const dir = makeRepo('# P\n\n## Test Command\n\naffected: node appender.js\n');
  write(dir, 'src/b.js', 'b\n');
  write(dir, 'appender.js', [
    "const fs = require('fs'); const path = require('path');",
    "fs.appendFileSync('runs.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');",
    "const p = path.join('.envoy', 'stop-verify', 'pending.txt');",
    "fs.mkdirSync(path.dirname(p), { recursive: true });",
    "fs.appendFileSync(p, JSON.stringify(path.join(process.cwd(), 'src/b.js')) + '\\n');",
    '',
  ].join('\n'));
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
  const left = pending(dir).map((f) => path.basename(f));
  assert.deepStrictEqual(left, ['b.js'], 'checked entry cleared, the new one kept');
  const leftovers = fs.readdirSync(path.join(dir, '.envoy', 'stop-verify')).filter((f) => /^pending\.\d+\.txt$/.test(f));
  assert.deepStrictEqual(leftovers, [], 'working copy removed');
});

test('a stale pending.<pid>.txt from a dead run is merged in', () => {
  const dir = makeRepo();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  write(dir, path.join('.envoy', 'stop-verify', `pending.${deadPid}.txt`), JSON.stringify(path.join(dir, 'src/a.js')) + '\n');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
  assert.ok(!fs.existsSync(path.join(dir, '.envoy', 'stop-verify', `pending.${deadPid}.txt`)));
});

test('a working copy owned by a LIVE pid (a concurrent Stop) is neither merged nor deleted', () => {
  const dir = makeRepo();
  write(dir, 'src/c.js', 'c\n');
  const live = path.join(dir, '.envoy', 'stop-verify', `pending.${process.pid}.txt`);
  const liveText = JSON.stringify(path.join(dir, 'src/c.js')) + '\n';
  write(dir, path.relative(dir, live), liveText);
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a.js']], 'live copy must not be merged');
  assert.strictEqual(fs.readFileSync(live, 'utf8'), liveText, 'live copy must stay untouched');
});

test('a working copy older than any live run is merged even if its pid is alive (pid reuse)', () => {
  const dir = makeRepo();
  write(dir, 'src/c.js', 'c\n');
  // process.pid is alive, standing in for an unrelated process that reused a SIGKILLed run's pid.
  const old = path.join(dir, '.envoy', 'stop-verify', `pending.${process.pid}.txt`);
  write(dir, path.relative(dir, old), JSON.stringify(path.join(dir, 'src/c.js')) + '\n');
  const tenMinAgo = (Date.now() - 10 * 60 * 1000) / 1000;
  fs.utimesSync(old, tenMinAgo, tenMinAgo);
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/c.js']], 'stranded copy merged and checked');
  assert.ok(!fs.existsSync(old), 'stranded copy removed');
});

test('claiming refreshes the working copy mtime, so an old pending.txt is not taken as stale mid-run', () => {
  const dir = makeRepo('# P\n\n## Test Command\n\naffected: node mtime.js\n');
  write(dir, 'mtime.js', [
    "const fs = require('fs'); const path = require('path');",
    "const d = path.join('.envoy', 'stop-verify');",
    "const copy = fs.readdirSync(d).find((f) => /^pending\\.\\d+\\.txt$/.test(f));",
    "fs.writeFileSync('age.txt', String(Date.now() - fs.statSync(path.join(d, copy)).mtimeMs));",
    '',
  ].join('\n'));
  edit(dir, 'src/a.js');
  const p = path.join(dir, PENDING);
  const tenMinAgo = (Date.now() - 10 * 60 * 1000) / 1000;
  fs.utimesSync(p, tenMinAgo, tenMinAgo);
  assert.strictEqual(stop(dir).code, 0);
  const age = Number(fs.readFileSync(path.join(dir, 'age.txt'), 'utf8'));
  assert.ok(age < 60 * 1000, `working copy mtime refreshed on claim (age ${age} ms)`);
});

test('claimed copy that cannot be read is kept, not deleted', () => {
  if (process.getuid && process.getuid() === 0) return; // root reads mode-000 files: cannot force the failure
  const dir = makeRepo();
  edit(dir, 'src/a.js');
  const svDir = path.join(dir, '.envoy', 'stop-verify');
  const before = fs.readFileSync(path.join(svDir, 'pending.txt'), 'utf8');
  fs.chmodSync(path.join(svDir, 'pending.txt'), 0o000); // rename keeps the mode, so the copy is unreadable
  const r = stop(dir);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  const copies = fs.readdirSync(svDir).filter((f) => /^pending\.\d+\.txt$/.test(f));
  assert.strictEqual(copies.length, 1, `copy must be kept: ${fs.readdirSync(svDir).join(',')}`);
  fs.chmodSync(path.join(svDir, copies[0]), 0o644);
  assert.strictEqual(fs.readFileSync(path.join(svDir, copies[0]), 'utf8'), before);
  // control: once readable, the next Stop merges the dead run's copy and checks it
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
});

test('strict + ENVOY_OVERRIDE -> not blocked, override record logged, exit 0', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict', ENVOY_OVERRIDE: '1' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 1);
  const log = observeLog(dir);
  assert.ok(log.some((x) => x.kind === 'override' && x.hook === 'stop-verify'), JSON.stringify(log));
  assert.deepStrictEqual(pending(dir).map((f) => path.basename(f)), ['a.js'], 'override path puts the entries back');
});

test('strict + ENVOY_OVERRIDE=0 -> still blocks (falsy string means off)', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict', ENVOY_OVERRIDE: '0' }).code, 2);
});

test('symlink pointing outside the root is dropped', () => {
  const dir = makeRepo();
  const outside = makeTmpDir();
  write(outside, 'x.js', 'x\n');
  fs.symlinkSync(path.join(outside, 'x.js'), path.join(dir, 'src', 'link.js'));
  write(dir, 'FAIL', '');
  edit(dir, 'src/link.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 0);
  assert.strictEqual(runs(dir).length, 0);
  // control: a real file runs; the link is not passed
  fs.rmSync(path.join(dir, 'FAIL'));
  edit(dir, 'src/link.js');
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
});

test('a path containing a newline reaches the command as one argument', () => {
  const dir = makeRepo();
  write(dir, 'src/a\nb.js', 'n\n');
  edit(dir, 'src/a\nb.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a\nb.js']]);
});

test('a path starting with - reaches the command as ./-x', () => {
  const dir = makeRepo();
  write(dir, '-x.js', 'x\n');
  edit(dir, '-x.js');
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['./-x.js']]);
});

test('strict: failure -> exit 2, command and output tail on stderr', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 2, r.stderr);
  assert.ok(/node check\.js/.test(r.stderr), r.stderr);
  assert.ok(/BOOM last line/.test(r.stderr), r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('strict: pass -> exit 0', () => {
  const dir = makeRepo();
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 1);
});

test('timeout counts as a failure (would-block in observe)', () => {
  const dir = makeRepo('# P\n\n## Test Command\n\naffected: node hang.js\n');
  write(dir, 'hang.js', "require('fs').appendFileSync('runs.jsonl', '[]\\n'); setTimeout(() => {}, 60000);\n");
  edit(dir, 'src/a.js');
  const started = Date.now();
  // 3 s, not less: under load the shell + node start can take over 500 ms, and a kill before hang.js runs leaves no runs.jsonl line.
  const r = stop(dir, { ENVOY_STOP_VERIFY_TIMEOUT_MS: '3000' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.ok(Date.now() - started < 10000, 'timeout must stop the command');
  assert.strictEqual(runs(dir).length, 1, 'command should have started');
  const log = observeLog(dir);
  assert.strictEqual(log.length, 1);
  assert.ok(/timed out/i.test(log[0].tail) || log[0].timedOut === true, JSON.stringify(log[0]));
});

process.stdout.write('\n\x1b[1mskips (each with a positive control)\x1b[0m\n');

test('stop_hook_active true -> does nothing, even under strict with a failing command', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }, { stop_hook_active: true });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  assert.deepStrictEqual(observeLog(dir), []);
  // control: same fixture without the flag runs and blocks
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
  assert.strictEqual(runs(dir).length, 1);
});

test('no files changed since the last pass -> does nothing', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  assert.deepStrictEqual(observeLog(dir), []);
  // control: after an edit it runs
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('pending files that no longer exist are dropped; nothing left -> does nothing', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  write(dir, 'src/gone.js', 'g\n');
  edit(dir, 'src/gone.js');
  fs.rmSync(path.join(dir, 'src/gone.js'));
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  // control: an existing file runs, and the missing one is not passed
  edit(dir, 'src/gone.js');
  edit(dir, 'src/a.js');
  fs.rmSync(path.join(dir, 'FAIL'));
  assert.strictEqual(stop(dir).code, 0);
  assert.deepStrictEqual(runs(dir), [['src/a.js']]);
});

test('RED step (newest commit adds only test files) -> skips', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  write(dir, 'tests/a.test.js', 't\n');
  edit(dir, 'tests/a.test.js', 'Write');
  git(dir, ['add', 'tests/a.test.js']);
  git(dir, ['commit', '-q', '-m', 'test: red']);
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  assert.deepStrictEqual(observeLog(dir), []);
  assert.deepStrictEqual(pending(dir).map((f) => path.basename(f)), ['a.test.js'], 'RED skip puts the entries back');
  // control: once the pending edits leave the RED set, the same fixture is checked
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('RED commit plus an unrelated source edit -> still checked (control)', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  write(dir, 'tests/a.test.js', 't\n');
  edit(dir, 'tests/a.test.js', 'Write');
  git(dir, ['add', 'tests/a.test.js']);
  git(dir, ['commit', '-q', '-m', 'test: red']);
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 2, r.stderr);
  assert.strictEqual(runs(dir).length, 1);
});

test('newest commit adds a test AND a source file -> not a RED step, checked', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  write(dir, 'tests/a.test.js', 't\n');
  write(dir, 'src/b.js', 'b\n');
  edit(dir, 'tests/a.test.js', 'Write');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'mixed']);
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('newest commit only MODIFIES an existing test file -> RED step, skipped', () => {
  const dir = makeRepo();
  write(dir, 'tests/a.test.js', 't\n');
  write(dir, 'FAIL', '');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'add test + FAIL marker']);
  write(dir, 'tests/a.test.js', 't2\n');
  edit(dir, 'tests/a.test.js');
  git(dir, ['add', 'tests/a.test.js']);
  git(dir, ['commit', '-q', '-m', 'test: modify']);
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 0);
  assert.strictEqual(runs(dir).length, 0);
  // control: a source edit leaves the RED set
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('newest commit deletes a test file -> not a RED step, checked', () => {
  const dir = makeRepo();
  write(dir, 'tests/a.test.js', 't\n');
  write(dir, 'tests/b.test.js', 'b\n');
  write(dir, 'FAIL', '');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'tests + FAIL marker']);
  write(dir, 'tests/a.test.js', 't2\n');
  edit(dir, 'tests/a.test.js');
  git(dir, ['rm', '-q', 'tests/b.test.js']);
  git(dir, ['add', 'tests/a.test.js']);
  git(dir, ['commit', '-q', '-m', 'modify + delete']);
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('test-file predicate: dirs and name patterns, judged on repo-relative paths', () => {
  const { isTestFile } = require(path.join(REPO_ROOT, 'hooks', 'stop-verify.js'));
  for (const f of ['tests/a.js', 'test/a.js', 'src/__tests__/a.js', 'spec/a.rb', 'src/a.test.ts', 'src/a.spec.js', 'pkg/a_test.go', 'pkg/test_a.py']) {
    assert.ok(isTestFile(f), `${f} should be a test file`);
  }
  for (const f of ['src/a.js', 'src/test_a.js', 'src/contest.js', 'testing/a.js', 'src/latest.py']) {
    assert.ok(!isTestFile(f), `${f} should not be a test file`);
  }
});

test('no affected: line -> no-op (no run, no log, exit 0)', () => {
  const dir = makeRepo('# P\n');
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  assert.deepStrictEqual(observeLog(dir), []);
  // the pending file is dropped so it cannot grow without bound
  assert.deepStrictEqual(pending(dir), []);
  // control: with the affected: line declared, a new edit is checked
  write(dir, 'CLAUDE.md', AFFECTED_MD);
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('ENVOY_DISABLED_HOOKS=stop-verify -> disabled', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict', ENVOY_DISABLED_HOOKS: 'stop-verify' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(runs(dir).length, 0);
  // control
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

test('stop-verify disabled -> accumulator does not grow the pending file', () => {
  const dir = makeRepo();
  hook('post-edit-accumulator', dir, {
    tool_name: 'Edit', cwd: dir, tool_input: { file_path: path.join(dir, 'src/a.js') },
  }, { ENVOY_DISABLED_HOOKS: 'stop-verify' });
  assert.deepStrictEqual(pending(dir), []);
  // control
  edit(dir, 'src/a.js');
  assert.strictEqual(pending(dir).length, 1);
});

test('minimal profile -> does not run', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'minimal' }).code, 0);
  assert.strictEqual(runs(dir).length, 0);
  // control
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
});

process.stdout.write('\n\x1b[1mfail-open\x1b[0m\n');

test('hook throws (pending path is a directory) -> exit 0 even under strict', () => {
  const dir = makeRepo();
  write(dir, 'FAIL', '');
  edit(dir, 'src/a.js');
  // control: the fixture would block
  assert.strictEqual(stop(dir, { ENVOY_HOOK_PROFILE: 'strict' }).code, 2);
  fs.rmSync(path.join(dir, PENDING));
  fs.mkdirSync(path.join(dir, PENDING));
  const r = stop(dir, { ENVOY_HOOK_PROFILE: 'strict' });
  assert.strictEqual(r.code, 0, r.stderr);
});

test('run() called directly with garbage input returns 0 and never throws', () => {
  const sv = require(path.join(REPO_ROOT, 'hooks', 'stop-verify.js'));
  assert.strictEqual(sv.run('{not json'), 0);
  // hermetic: point cwd at an empty temp dir, never at the real worktree
  assert.strictEqual(sv.run(JSON.stringify({ cwd: makeTmpDir() })), 0);
  assert.strictEqual(sv.run('null'), 0);
});

// The accumulator also writes stop-batch-lint's temp file for SESSION.
try {
  const prevSession = process.env.CLAUDE_SESSION_ID;
  process.env.CLAUDE_SESSION_ID = SESSION;
  const acc = require(path.join(REPO_ROOT, 'hooks', 'post-edit-accumulator.js')).getAccumulatorPath();
  if (prevSession === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = prevSession;
  fs.rmSync(acc, { force: true });
} catch (_) {}
for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
