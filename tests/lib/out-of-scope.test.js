#!/usr/bin/env node
/**
 * Out-of-scope ledger — Test Suite (#100 task-20).
 *
 * Run: node tests/lib/out-of-scope.test.js
 *
 * lib/out-of-scope.js appends the ideas an issue left out to
 * docs/out-of-scope.md, so a later brainstorm does not propose them again.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

const MODULE = path.join(__dirname, '..', '..', 'lib', 'out-of-scope.js');
const tmpRoots = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'envoy-oos-'));
  tmpRoots.push(d);
  return d;
}
function load() {
  return require(MODULE);
}
function ledger(root) {
  return path.join(root, 'docs', 'out-of-scope.md');
}
function cli(cwd, args) {
  return spawnSync(process.execPath, [MODULE, ...args], { cwd, encoding: 'utf8' });
}

// --- append() ---------------------------------------------------------------

test('append creates docs/ and docs/out-of-scope.md with a one-line heading when missing', () => {
  const root = tmp();
  const added = load().append(root, 42, [{ item: 'Dark mode', reason: 'not needed yet' }]);
  const text = fs.readFileSync(ledger(root), 'utf8');
  const lines = text.split('\n');
  assert.ok(/^# \S/.test(lines[0]), `first line is a heading: ${lines[0]}`);
  assert.ok(text.includes('- #42: Dark mode — not needed yet\n'), text);
  assert.deepStrictEqual(added, ['- #42: Dark mode — not needed yet']);
});

test('append adds one line per item to an existing file and keeps what was there', () => {
  const root = tmp();
  const { append } = load();
  append(root, 1, [{ item: 'A', reason: 'ra' }]);
  const added = append(root, 2, [{ item: 'B', reason: 'rb' }, { item: 'C', reason: 'rc' }]);
  const text = fs.readFileSync(ledger(root), 'utf8');
  assert.ok(text.includes('- #1: A — ra\n'), text);
  assert.ok(text.includes('- #2: B — rb\n'), text);
  assert.ok(text.includes('- #2: C — rc\n'), text);
  assert.strictEqual((text.match(/^# /gm) || []).length, 1, 'only one heading');
  assert.deepStrictEqual(added, ['- #2: B — rb', '- #2: C — rc']);
});

test('append does not add a line that is already present', () => {
  const root = tmp();
  const { append } = load();
  append(root, 5, [{ item: 'X', reason: 'rx' }]);
  const added = append(root, 5, [{ item: 'X', reason: 'rx' }, { item: 'Y', reason: 'ry' }]);
  const text = fs.readFileSync(ledger(root), 'utf8');
  assert.strictEqual((text.match(/- #5: X — rx/g) || []).length, 1, text);
  assert.deepStrictEqual(added, ['- #5: Y — ry']);
});

test('append with no new line leaves the file byte-identical', () => {
  const root = tmp();
  const { append } = load();
  append(root, 5, [{ item: 'X', reason: 'rx' }]);
  const before = fs.readFileSync(ledger(root), 'utf8');
  const added = append(root, 5, [{ item: 'X', reason: 'rx' }]);
  assert.deepStrictEqual(added, []);
  assert.strictEqual(fs.readFileSync(ledger(root), 'utf8'), before);
});

test('append adds a missing trailing newline before its first line', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(ledger(root), '# Out of scope\n- #1: A — ra');
  load().append(root, 2, [{ item: 'B', reason: 'rb' }]);
  assert.strictEqual(fs.readFileSync(ledger(root), 'utf8'), '# Out of scope\n- #1: A — ra\n- #2: B — rb\n');
});

// --- CLI --------------------------------------------------------------------

function tasksFile(root, extra) {
  const p = path.join(root, 'tasks.json');
  fs.writeFileSync(p, JSON.stringify(Object.assign({ $schemaVersion: '1', issueNumber: 9, tasks: [] }, extra)));
  return p;
}

test('CLI `append <n> <tasks.json>` appends the top-level outOfScope relative to cwd', () => {
  const root = tmp();
  const p = tasksFile(root, { outOfScope: [{ item: 'Sync to cloud', reason: 'separate issue' }] });
  const r = cli(root, ['append', '9', p]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.readFileSync(ledger(root), 'utf8').includes('- #9: Sync to cloud — separate issue\n'));
});

test('CLI with no top-level outOfScope prints a note, exits 0 and creates no file', () => {
  const root = tmp();
  const r = cli(root, ['append', '9', tasksFile(root, {})]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok((r.stdout + r.stderr).trim().length > 0, 'prints a note');
  assert.ok(!fs.existsSync(ledger(root)), 'no file created');
});

test('CLI with an empty outOfScope list exits 0 and creates no file', () => {
  const root = tmp();
  const r = cli(root, ['append', '9', tasksFile(root, { outOfScope: [] })]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(ledger(root)), 'no file created');
});

test('CLI usage errors exit 2', () => {
  const root = tmp();
  const p = tasksFile(root, { outOfScope: [{ item: 'a', reason: 'b' }] });
  for (const args of [[], ['append'], ['append', '9'], ['bogus', '9', p], ['append', '0', p], ['append', '#9', p], ['append', '9x', p]]) {
    const r = cli(root, args);
    assert.strictEqual(r.status, 2, `args ${JSON.stringify(args)} exit ${r.status}`);
  }
  assert.ok(!fs.existsSync(ledger(root)), 'no file created on usage errors');
});

// --- input hygiene (#100 task-20 fix round) -------------------------------

test('append collapses a newline and runs of whitespace in item and reason to one space', () => {
  const root = tmp();
  const added = load().append(root, 3, [{ item: '  Dark\n  mode ', reason: 'not\tneeded\r\n yet' }]);
  assert.deepStrictEqual(added, ['- #3: Dark mode — not needed yet']);
  const lines = fs.readFileSync(ledger(root), 'utf8').split('\n');
  assert.ok(lines.includes('- #3: Dark mode — not needed yet'), 'one entry stays one line');
});

test('append treats a CRLF file line as present and does not add it again', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(ledger(root), '# Out of scope\r\n- #1: A — ra\r\n');
  const added = load().append(root, 1, [{ item: 'A', reason: 'ra' }]);
  assert.deepStrictEqual(added, []);
});

test('append throws on an item or reason that is not a string or is empty, and writes nothing', () => {
  const { append } = load();
  for (const bad of [{ item: 42, reason: 'r' }, { item: 'i', reason: null }, { item: '', reason: 'r' }, { item: 'i', reason: '  \n ' }, { item: 'i' }]) {
    const root = tmp();
    assert.throws(() => append(root, 1, [{ item: 'ok', reason: 'fine' }, bad]), /item|reason/, JSON.stringify(bad));
    assert.ok(!fs.existsSync(ledger(root)), `no file written for ${JSON.stringify(bad)}`);
  }
});

test('CLI exits 2 with the reason when an entry is not a non-empty string', () => {
  const root = tmp();
  const r = cli(root, ['append', '9', tasksFile(root, { outOfScope: [{ item: 'a', reason: 7 }] })]);
  assert.strictEqual(r.status, 2, r.stderr);
  assert.ok(/reason/.test(r.stderr), r.stderr);
  assert.ok(!fs.existsSync(ledger(root)), 'no file created');
});

// append writes the whole file to a temp file and renames it over the
// target, so a reader never sees a half-written ledger (#100 review-fix).
test('two appends with overlapping items give no duplicate lines and leave no temp file', () => {
  const root = tmp();
  const { append } = load();
  append(root, 7, [{ item: 'A', reason: 'ra' }, { item: 'B', reason: 'rb' }]);
  const added = append(root, 7, [{ item: 'B', reason: 'rb' }, { item: 'C', reason: 'rc' }, { item: 'A', reason: 'ra' }]);
  assert.deepStrictEqual(added, ['- #7: C — rc']);
  const text = fs.readFileSync(ledger(root), 'utf8');
  for (const l of ['- #7: A — ra', '- #7: B — rb', '- #7: C — rc']) {
    assert.strictEqual(text.split('\n').filter((x) => x === l).length, 1, `${l} once:\n${text}`);
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'docs')), ['out-of-scope.md']);
});

test('append to an existing file replaces it by rename (new inode), keeping CRLF lines as they were', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(ledger(root), '# Out of scope\r\n- #1: A — ra\r\n');
  const before = fs.statSync(ledger(root)).ino;
  load().append(root, 2, [{ item: 'B', reason: 'rb' }]);
  assert.notStrictEqual(fs.statSync(ledger(root)).ino, before, 'the target was replaced, not appended in place');
  assert.strictEqual(fs.readFileSync(ledger(root), 'utf8'), '# Out of scope\r\n- #1: A — ra\r\n- #2: B — rb\n');
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'docs')), ['out-of-scope.md']);
});

for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
