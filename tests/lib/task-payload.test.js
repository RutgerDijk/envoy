#!/usr/bin/env node
/**
 * lib/task-payload.js — Test Suite
 *
 * Pure helpers for slimming agent prompt payloads: a one-line-per-task
 * sibling index instead of injecting every task's full spec.
 *
 * Run: node tests/lib/task-payload.test.js
 */

const assert = require('assert');
const path = require('path');

const fs = require('fs');

const { buildSiblingIndex, buildTaskSlice, orderByDependencies, readyTasks } = require(
  path.join(__dirname, '..', '..', 'lib', 'task-payload.js')
);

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

function section(name) {
  process.stdout.write(`\n${name}\n`);
}

const TASKS = [
  { id: 'T1', title: 'Add login form', description: 'full spec text for T1 that is long' },
  { id: 'T2', title: 'Wire up auth API', description: 'full spec text for T2 that is long' },
  { id: 'T3', title: 'Add logout button', description: 'full spec text for T3 that is long' },
];

section('buildSiblingIndex');

test('produces one line per sibling task (excluding current)', () => {
  const index = buildSiblingIndex(TASKS, 'T2');
  const lines = index.split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 2);
});

test('each line contains only task id and title, not full spec', () => {
  const index = buildSiblingIndex(TASKS, 'T2');
  assert.ok(index.includes('T1'));
  assert.ok(index.includes('Add login form'));
  assert.ok(index.includes('T3'));
  assert.ok(index.includes('Add logout button'));
  assert.ok(!index.includes('full spec text'));
});

test('excludes the current task from the sibling list', () => {
  const index = buildSiblingIndex(TASKS, 'T2');
  assert.ok(!index.includes('Wire up auth API'));
});

test('marks current task distinctly when includeCurrent option is used', () => {
  const index = buildSiblingIndex(TASKS, 'T2', { includeCurrent: true });
  assert.ok(/T2.*\(current\)/.test(index) || /\(current\).*T2/.test(index));
});

test('handles empty task list', () => {
  assert.strictEqual(buildSiblingIndex([], 'T1'), '');
});

test('handles single-task list (no siblings)', () => {
  const index = buildSiblingIndex([TASKS[0]], 'T1');
  assert.strictEqual(index, '');
});

test('is a pure function — does not mutate input', () => {
  const copy = JSON.parse(JSON.stringify(TASKS));
  buildSiblingIndex(TASKS, 'T1');
  assert.deepStrictEqual(TASKS, copy);
});

section('buildTaskSlice');

const FULL_TASK = {
  id: 'T2',
  title: 'Wire up auth API',
  description: 'ignored legacy field',
  intent: 'Let users authenticate',
  behavior: ['Given a valid token, when login is called, then session is created'],
  contracts: ['POST /auth/login returns 200'],
  outOfScope: ['Password reset flow'],
  files: ['src/auth.js'],
  acceptance: ['Login succeeds with valid credentials'],
  dependsOn: ['T1'],
};

test('uses only intent/behavior/files/acceptance/contracts/outOfScope fields', () => {
  const slice = buildTaskSlice(FULL_TASK);
  assert.ok(slice.includes('Let users authenticate'));
  assert.ok(slice.includes('session is created'));
  assert.ok(slice.includes('src/auth.js'));
  assert.ok(slice.includes('Login succeeds with valid credentials'));
  assert.ok(slice.includes('POST /auth/login returns 200'));
  assert.ok(slice.includes('Password reset flow'));
});

test('does not include ad-hoc description field', () => {
  const slice = buildTaskSlice(FULL_TASK);
  assert.ok(!slice.includes('ignored legacy field'));
});

test('handles missing optional fields gracefully', () => {
  const slice = buildTaskSlice({ id: 'T9', title: 'Minimal task', files: ['a.js'], acceptance: ['works'] });
  assert.ok(slice.includes('Minimal task'));
  assert.ok(slice.includes('a.js'));
  assert.ok(slice.includes('works'));
});

test('without a payload the slice has no Constraints or Review focus (one-argument form unchanged)', () => {
  const slice = buildTaskSlice(FULL_TASK);
  assert.ok(!slice.includes('Constraints:'));
  assert.ok(!slice.includes('Review focus:'));
  assert.strictEqual(buildTaskSlice(FULL_TASK, undefined), slice);
  assert.strictEqual(buildTaskSlice(FULL_TASK, {}), slice);
});

test('with a payload the slice includes the constraints and the task reviewFocus', () => {
  const task = Object.assign({}, FULL_TASK, { reviewFocus: ['Token expiry edge case'] });
  const slice = buildTaskSlice(task, { constraints: ['No new dependencies', 'Keep CLI flags stable'] });
  assert.ok(slice.includes('Constraints:\n- No new dependencies\n- Keep CLI flags stable'), slice);
  assert.ok(slice.includes('Review focus:\n- Token expiry edge case'), slice);
});

test('reviewFocus appears even when the payload carries no constraints', () => {
  const task = Object.assign({}, FULL_TASK, { reviewFocus: ['Look at the retry loop'] });
  const slice = buildTaskSlice(task);
  assert.ok(slice.includes('Review focus:\n- Look at the retry loop'), slice);
  assert.ok(!slice.includes('Constraints:'));
});

section('orderByDependencies');

const ids = (list) => list.map(t => t.id);

test('keeps a list with no dependencies in its original order', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepStrictEqual(ids(orderByDependencies(list)), ['a', 'b', 'c']);
});

test('orders a linear chain written backwards', () => {
  const list = [
    { id: 'c', dependsOn: ['b'] },
    { id: 'b', dependsOn: ['a'] },
    { id: 'a' },
  ];
  assert.deepStrictEqual(ids(orderByDependencies(list)), ['a', 'b', 'c']);
});

test('orders a diamond stably (ready tasks keep their original order)', () => {
  const list = [
    { id: 'd', dependsOn: ['b', 'c'] },
    { id: 'c', dependsOn: ['a'] },
    { id: 'b', dependsOn: ['a'] },
    { id: 'a' },
  ];
  assert.deepStrictEqual(ids(orderByDependencies(list)), ['a', 'c', 'b', 'd']);
});

test('does not mutate its input', () => {
  const list = [{ id: 'b', dependsOn: ['a'] }, { id: 'a' }];
  const copy = JSON.parse(JSON.stringify(list));
  orderByDependencies(list);
  assert.deepStrictEqual(list, copy);
});

test('throws on a cycle and names the ids in it', () => {
  const list = [
    { id: 'a' },
    { id: 'b', dependsOn: ['c'] },
    { id: 'c', dependsOn: ['b'] },
  ];
  assert.throws(() => orderByDependencies(list), (err) => {
    assert.ok(/cycle/i.test(err.message), err.message);
    assert.ok(err.message.includes('b') && err.message.includes('c'), err.message);
    assert.ok(!/\ba\b/.test(err.message.replace(/^[^:]*:/, '')), 'a is not part of the cycle: ' + err.message);
    return true;
  });
});

test('throws on an unknown id in dependsOn and names it', () => {
  const list = [{ id: 'a' }, { id: 'b', dependsOn: ['ghost'] }];
  assert.throws(() => orderByDependencies(list), (err) => {
    assert.ok(err.message.includes('ghost'), err.message);
    assert.ok(err.message.includes('b'), err.message);
    return true;
  });
});

test('throws on repeated task ids and names the id', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'a' }];
  assert.throws(() => orderByDependencies(list), (err) => {
    assert.ok(/duplicate/i.test(err.message), err.message);
    assert.ok(/\ba\b/.test(err.message), err.message);
    assert.ok(!/\bb\b/.test(err.message.replace(/^[^:]*:/, '')), err.message);
    return true;
  });
});

test('throws on a self-dependency and names the id', () => {
  const list = [{ id: 'x' }, { id: 'a', dependsOn: ['a'] }];
  assert.throws(() => orderByDependencies(list), (err) => {
    assert.ok(/cycle/i.test(err.message), err.message);
    assert.ok(err.message.includes('a -> a'), err.message);
    return true;
  });
});

section('readyTasks');

const rIds = (list) => list.map(t => t.id);

test('readyTasks is exported as a function', () => {
  assert.strictEqual(typeof readyTasks, 'function');
});

test('a disjoint task that depends on a batched task is not ready until that task is done', () => {
  // A overlaps C, so A and C go to the batch; B is disjoint but dependsOn A.
  const list = [{ id: 'A' }, { id: 'B', dependsOn: ['A'] }, { id: 'C' }];
  assert.deepStrictEqual(rIds(readyTasks(list, [])), ['A', 'C']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['C'])), ['A']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['A', 'C'])), ['B']);
});

test('a chain releases one task at a time', () => {
  const list = [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['b'] }];
  assert.deepStrictEqual(rIds(readyTasks(list, [])), ['a']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['a'])), ['b']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['a', 'b'])), ['c']);
});

test('a diamond waits for both branches before the join', () => {
  const list = [
    { id: 'top' },
    { id: 'left', dependsOn: ['top'] },
    { id: 'right', dependsOn: ['top'] },
    { id: 'join', dependsOn: ['left', 'right'] },
  ];
  assert.deepStrictEqual(rIds(readyTasks(list, ['top'])), ['left', 'right']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['top', 'left'])), ['right']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['top', 'left', 'right'])), ['join']);
});

test('all done returns an empty list', () => {
  const list = [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }];
  assert.deepStrictEqual(readyTasks(list, ['a', 'b']), []);
});

test('keeps the input order, accepts a Set, and does not mutate the input', () => {
  const list = [{ id: 'z' }, { id: 'm' }, { id: 'a', dependsOn: ['z'] }];
  const before = JSON.stringify(list);
  assert.deepStrictEqual(rIds(readyTasks(list, new Set(['z']))), ['m', 'a']);
  assert.strictEqual(JSON.stringify(list), before);
});

test('an unknown dependency is never ready, even when a stale done id names it', () => {
  const list = [{ id: 'a', dependsOn: ['ghost'] }, { id: 'b' }];
  assert.deepStrictEqual(rIds(readyTasks(list, [])), ['b']);
  assert.deepStrictEqual(rIds(readyTasks(list, ['ghost'])), ['b']);
});

test('tolerates a missing task list or done list', () => {
  assert.deepStrictEqual(readyTasks(undefined, []), []);
  assert.deepStrictEqual(rIds(readyTasks([{ id: 'a' }], undefined)), ['a']);
});

section('pickup prompts pass constraints and reviewFocus');

const PROMPTS = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'pickup', 'steps', 'prompts.md'), 'utf8');
const TDD = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'pickup', 'steps', 'tdd.md'), 'utf8');

test('prompts.md and tdd.md never build a slice from the task alone', () => {
  assert.ok(!PROMPTS.includes('buildTaskSlice(task)'), 'prompts.md still calls buildTaskSlice(task)');
  assert.ok(!TDD.includes('buildTaskSlice(task)'), 'tdd.md still calls buildTaskSlice(task)');
  assert.ok(TDD.includes('buildTaskSlice(task, payload)'), 'tdd.md names buildTaskSlice(task, payload)');
});

test('implementer objective and spec reviewer get buildTaskSlice(task, payload)', () => {
  const objectiveRow = PROMPTS.split('\n').find(l => l.startsWith('| `objective.md`'));
  assert.ok(objectiveRow && objectiveRow.includes('buildTaskSlice(task, payload)'), objectiveRow);
  assert.ok(/\*\*Original spec:\*\*[^\n]*buildTaskSlice\(task, payload\)/.test(PROMPTS), 'spec reviewer original spec');
});

test('the code-quality reviewer prompt carries Constraints and Review focus', () => {
  const start = PROMPTS.indexOf('## Code Quality Reviewer Prompt');
  assert.ok(start !== -1);
  const body = PROMPTS.slice(start);
  assert.ok(body.includes('**Constraints:**'), 'code-quality reviewer has Constraints');
  assert.ok(body.includes('**Review focus:**'), 'code-quality reviewer has Review focus');
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
