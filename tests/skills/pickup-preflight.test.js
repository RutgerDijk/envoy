#!/usr/bin/env node
/**
 * Pickup preflight — Test Command section — Test Suite (#78 task-5).
 *
 * Run: node tests/skills/pickup-preflight.test.js
 *
 * preflight.js resolves the repo's filtered/full test command via
 * lib/test-commands.js's resolveTestCommands() and prints it under a
 * `### Test Command` section so the orchestrator can thread it into the
 * implementer prompt (see skills/pickup/steps/prompts.md).
 *
 * - Resolved: prints the concrete filtered command.
 * - Unresolved: prints an explicit instruction to determine and report
 *   the narrowest command — never a silent full-suite fallback.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pickup-preflight-'));
  tmpRoots.push(d);
  return d;
}

function writeTasksFile(dir, issueNumber) {
  const tasks = {
    $schemaVersion: '1',
    issueNumber,
    strategy: 'batch',
    tasks: [{ id: 'task-1', title: 'Add feature', files: ['src/foo.ts'], acceptance: ['works'] }],
  };
  fs.mkdirSync(path.join(dir, '.envoy-tasks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.envoy-tasks', `${issueNumber}.json`), JSON.stringify(tasks));
}

function runPreflight(cwd, extraEnv = {}) {
  const env = { ...process.env, ENVOY_REPO_ROOT: REPO_ROOT, ...extraEnv };
  let out;
  try {
    out = execFileSync('node', [PREFLIGHT], { cwd, env, encoding: 'utf8' });
  } catch (err) {
    out = (err.stdout || '') + (err.stderr || '');
  }
  const status = (out.match(/## STATUS: (\w+)/) || [])[1];
  return { status, out };
}

test('resolved test command -> prints ### Test Command section with the filtered command', () => {
  const dir = makeTmpDir();
  writeTasksFile(dir, 30);
  fs.writeFileSync(
    path.join(dir, 'CLAUDE.md'),
    '# Test project\n\n## Test Command\n\nfiltered: npm test -- -t "{{test}}"\nfull: npm test\n'
  );
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '30' });
  assert.strictEqual(status, 'ok');
  assert.ok(/### Test Command/.test(out), 'expected a ### Test Command section');
  assert.ok(out.includes('npm test -- -t "{{test}}"'), 'expected the resolved filtered command in output');
});

test('multi-stack repo -> reports every stack, not just the picked-at-random primary (code-review fix)', () => {
  // testCommands.filtered/.full mirror only commands[0]; printing just
  // those on a dotnet+Playwright repo would hand the implementer one
  // stack's command with no indication another stack's tests exist.
  const dir = makeTmpDir();
  writeTasksFile(dir, 32);
  fs.writeFileSync(
    path.join(dir, 'App.csproj'),
    '<Project><ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>\n'
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ devDependencies: { '@playwright/test': '^1.0.0' } })
  );
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '32' });
  assert.strictEqual(status, 'ok');
  assert.ok(/### Test Command/.test(out), 'expected a ### Test Command section');
  assert.ok(/Multiple stacks/i.test(out), 'expected an explicit multi-stack notice');
  assert.ok(out.includes('testing-dotnet'), 'expected the dotnet stack command listed');
  assert.ok(out.includes('testing-playwright'), 'expected the playwright stack command listed');
});

test('no resolvable test command -> explicit instruction, never a silent full-suite fallback', () => {
  const dir = makeTmpDir();
  writeTasksFile(dir, 31);
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '31' });
  assert.strictEqual(status, 'ok');
  assert.ok(/### Test Command/.test(out), 'expected a ### Test Command section');
  assert.ok(
    /determine.*narrowest|narrowest.*determine/i.test(out),
    'expected explicit instruction to determine and report the narrowest command'
  );
  assert.ok(!/^\s*npm test\s*$/m.test(out), 'must not silently default to a full-suite command');
});

// ── dependency order (#100 task-17) ────────────────────────────────
function writePayload(dir, issueNumber, tasks) {
  fs.mkdirSync(path.join(dir, '.envoy-tasks'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.envoy-tasks', `${issueNumber}.json`),
    JSON.stringify({ $schemaVersion: '1', issueNumber, strategy: 'sequential', tasks })
  );
}

test('cyclic dependsOn -> STATUS fatal naming the ids, no session seeded', () => {
  const dir = makeTmpDir();
  writePayload(dir, 40, [
    { id: 'task-1', title: 'One', files: ['a.js'], acceptance: ['ok'] },
    { id: 'task-2', title: 'Two', files: ['b.js'], acceptance: ['ok'], dependsOn: ['task-3'] },
    { id: 'task-3', title: 'Three', files: ['c.js'], acceptance: ['ok'], dependsOn: ['task-2'] },
  ]);
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '40' });
  assert.strictEqual(status, 'fatal', out);
  assert.ok(/cycle/i.test(out), out);
  assert.ok(out.includes('task-2') && out.includes('task-3'), out);
  assert.ok(!fs.existsSync(path.join(dir, '.envoy', 'pickup', 'session.json')), 'no session on fatal');
});

test('unknown id in dependsOn -> STATUS fatal naming it', () => {
  const dir = makeTmpDir();
  writePayload(dir, 41, [
    { id: 'task-1', title: 'One', files: ['a.js'], acceptance: ['ok'], dependsOn: ['task-9'] },
  ]);
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '41' });
  assert.strictEqual(status, 'fatal', out);
  assert.ok(out.includes('task-9'), out);
});

test('out-of-order payload -> tasks printed and seeded in dependency order', () => {
  const dir = makeTmpDir();
  writePayload(dir, 42, [
    { id: 'task-2', title: 'Second', files: ['b.js'], acceptance: ['ok'], dependsOn: ['task-1'] },
    { id: 'task-1', title: 'First', files: ['a.js'], acceptance: ['ok'] },
  ]);
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '42' });
  assert.strictEqual(status, 'ok', out);
  const tasksBlock = out.slice(out.indexOf('Tasks:'));
  assert.ok(tasksBlock.indexOf('task-1: First') < tasksBlock.indexOf('task-2: Second'), out);
  const session = JSON.parse(fs.readFileSync(path.join(dir, '.envoy', 'pickup', 'session.json'), 'utf8'));
  assert.deepStrictEqual(session.tasks.map(t => t.id), ['task-1', 'task-2']);
});

test('out-of-order file matching the issue block -> no false drift warning after reordering', () => {
  const dir = makeTmpDir();
  const list = [
    { id: 'task-2', title: 'Second', files: ['b.js'], acceptance: ['ok'], dependsOn: ['task-1'] },
    { id: 'task-1', title: 'First', files: ['a.js'], acceptance: ['ok'] },
  ];
  writePayload(dir, 44, list);
  const { renderEmbeddedBlock } = require(path.join(REPO_ROOT, 'lib', 'tasks-embed'));
  const bodyFile = path.join(dir, 'issue-body.md');
  fs.writeFileSync(bodyFile, 'Issue\n\n' + renderEmbeddedBlock({ $schemaVersion: '1', issueNumber: 44, tasks: list }));
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '44', ENVOY_ISSUE_BODY_FILE: bodyFile });
  assert.strictEqual(status, 'ok', out);
  assert.ok(!out.includes('WARNING:'), out);
  const tasksBlock = out.slice(out.indexOf('Tasks:'));
  assert.ok(tasksBlock.indexOf('task-1: First') < tasksBlock.indexOf('task-2: Second'), out);
});

test('cyclic payload recovered from the issue -> fatal and no .envoy-tasks file written', () => {
  const dir = makeTmpDir();
  const { renderEmbeddedBlock } = require(path.join(REPO_ROOT, 'lib', 'tasks-embed'));
  const bodyFile = path.join(dir, 'issue-body.md');
  fs.writeFileSync(bodyFile, 'Issue\n\n' + renderEmbeddedBlock({
    $schemaVersion: '1',
    issueNumber: 45,
    tasks: [
      { id: 'task-1', title: 'One', files: ['a.js'], acceptance: ['ok'], dependsOn: ['task-2'] },
      { id: 'task-2', title: 'Two', files: ['b.js'], acceptance: ['ok'], dependsOn: ['task-1'] },
    ],
  }));
  const { status, out } = runPreflight(dir, { ENVOY_ISSUE_NUMBER: '45', ENVOY_ISSUE_BODY_FILE: bodyFile });
  assert.strictEqual(status, 'fatal', out);
  assert.ok(/cycle/i.test(out) && out.includes('task-1') && out.includes('task-2'), out);
  assert.ok(!fs.existsSync(path.join(dir, '.envoy-tasks', '45.json')), 'no tasks file materialized');
  assert.ok(!fs.existsSync(path.join(dir, '.envoy', 'pickup', 'session.json')), 'no session on fatal');
});

test('--init-scratchpad with a cyclic payload -> not created, names the ids', () => {
  const dir = makeTmpDir();
  writePayload(dir, 43, [
    { id: 'task-1', title: 'One', files: ['a.js'], acceptance: ['ok'], dependsOn: ['task-2'] },
    { id: 'task-2', title: 'Two', files: ['b.js'], acceptance: ['ok'], dependsOn: ['task-1'] },
  ]);
  const env = { ...process.env, ENVOY_REPO_ROOT: REPO_ROOT, ENVOY_ISSUE_NUMBER: '43' };
  let out;
  let code = 0;
  try {
    out = execFileSync('node', [PREFLIGHT, '--init-scratchpad'], { cwd: dir, env, encoding: 'utf8' });
  } catch (err) {
    code = err.status;
    out = (err.stdout || '') + (err.stderr || '');
  }
  assert.strictEqual(code, 1, out);
  assert.ok(/Scratchpad not created/.test(out) && /cycle/i.test(out), out);
  assert.ok(out.includes('task-1') && out.includes('task-2'), out);
  assert.ok(!fs.existsSync(path.join(dir, '.envoy-scratchpad.json')), 'no pad written');
});

for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
