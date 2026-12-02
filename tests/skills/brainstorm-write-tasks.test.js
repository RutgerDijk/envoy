#!/usr/bin/env node
// ABOUTME: Tests skills/brainstorm/write-tasks.js rejects payloads pickup would reject: dependsOn cycle, unknown id, duplicate id.
// ABOUTME: Both --check and the write path run lib/task-payload.js orderByDependencies and exit 1 with its message (#100 code-review).

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'skills', 'brainstorm', 'write-tasks.js');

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

function task(id, dependsOn) {
  const t = {
    id,
    title: `Task ${id}`,
    intent: 'do the thing',
    behavior: ['given x, when y, then z'],
    files: ['src/a.js'],
    acceptance: ['z happens'],
  };
  if (dependsOn) t.dependsOn = dependsOn;
  return t;
}

function withPayload(tasks, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-tasks-'));
  try {
    const file = path.join(dir, 'tasks.json');
    fs.writeFileSync(file, JSON.stringify({ $schemaVersion: '1', tasks }, null, 2));
    fn(dir, file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function run(args, cwd) {
  return spawnSync('node', [SCRIPT, ...args], { cwd, encoding: 'utf8' });
}

const BAD = [
  ['a dependsOn cycle', [task('T1', ['T2']), task('T2', ['T1'])], /cycle/i],
  ['an unknown dependsOn id', [task('T1'), task('T2', ['T9'])], /unknown task id.*T9/i],
  ['duplicate task ids', [task('T1'), task('T1')], /duplicate task id.*T1/i],
];

process.stdout.write('\n\x1b[1mwrite-tasks: dependency order checks\x1b[0m\n');

for (const [label, tasks, re] of BAD) {
  test(`--check fails on ${label} (exit 1, names the problem)`, () => {
    withPayload(tasks, (dir, file) => {
      const r = run(['--check', file], dir);
      assert.strictEqual(r.status, 1, `exit ${r.status}\n${r.stderr}`);
      assert.ok(re.test(r.stderr), r.stderr);
    });
  });

  test(`write path fails on ${label} and writes no task file`, () => {
    withPayload(tasks, (dir, file) => {
      const r = run(['42', file], dir);
      assert.strictEqual(r.status, 1, `exit ${r.status}\n${r.stderr}`);
      assert.ok(re.test(r.stderr), r.stderr);
      assert.ok(!fs.existsSync(path.join(dir, '.envoy-tasks', '42.json')), 'no task file may be written');
    });
  });
}

test('--check passes on a valid DAG', () => {
  withPayload([task('T1'), task('T2', ['T1']), task('T3', ['T1', 'T2'])], (dir, file) => {
    const r = run(['--check', file], dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/is valid \(3 tasks\)/.test(r.stderr), r.stderr);
  });
});

process.stdout.write(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
