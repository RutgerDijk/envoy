#!/usr/bin/env node
/**
 * review-findings CLI + module — Test Suite
 *
 * Run: node tests/lib/review-findings.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', '..', 'lib', 'review-findings.js');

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
  process.stdout.write(`\n\x1b[1m${name}\x1b[0m\n`);
}

const tmpDirs = [];
function mkTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'review-findings-test-'));
  tmpDirs.push(d);
  return d;
}

function run(args, input) {
  return spawnSync('node', [CLI, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env },
  });
}

function findingsPath(dir) {
  return path.join(dir, '.envoy', 'review', 'findings.json');
}

function readDoc(dir) {
  return JSON.parse(fs.readFileSync(findingsPath(dir), 'utf8'));
}

function writeJson(dir, name, data) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data));
  return p;
}

function reviewerFinding(overrides = {}) {
  return {
    file: 'lib/a.js',
    line: 10,
    claim: 'c',
    what: 'w',
    why: 'y',
    fix: 'f',
    ifSkipped: 's',
    level: 'issue',
    ...overrides,
  };
}

function mustRun(args, input) {
  const r = run(args, input);
  assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stdout}${r.stderr}`);
  return r;
}

function initWith(dir, findingsBySource, { issue = '100', branch = 'feature/x' } = {}) {
  mustRun(['init', dir, '--issue', issue, '--branch', branch]);
  for (const [source, list] of Object.entries(findingsBySource)) {
    const p = writeJson(dir, `in-${source}-${Date.now()}-${Math.random()}.json`, list);
    mustRun(['add', dir, p, '--source', source]);
  }
}

// ── Module surface ────────────────────────────────────────────────

section('Module surface');

test('file starts with two ABOUTME lines and requires only Node built-ins', () => {
  const src = fs.readFileSync(CLI, 'utf8');
  const lines = src.split('\n');
  assert.ok(lines[0].startsWith('// ABOUTME: '), `line 1: ${lines[0]}`);
  assert.ok(lines[1].startsWith('// ABOUTME: '), `line 2: ${lines[1]}`);
  const builtins = new Set(require('module').builtinModules);
  const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
  for (const r of reqs) {
    const name = r.replace(/^node:/, '');
    const ok = builtins.has(name) || r === './validate-schema' || r === './validate-schema.js';
    assert.ok(ok, `non-builtin dependency: ${r}`);
  }
});

test('exports the pure functions', () => {
  const mod = require(CLI);
  for (const fn of ['initDoc', 'addFindings', 'applyVerdicts', 'waive', 'resolve', 'computeStatus', 'rejected', 'match']) {
    assert.strictEqual(typeof mod[fn], 'function', `${fn} should be exported`);
  }
});

// ── init ──────────────────────────────────────────────────────────

section('init');

test('init writes .envoy/review/findings.json at pass 1', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const doc = readDoc(dir);
  assert.strictEqual(doc.$schemaVersion, '1');
  assert.strictEqual(doc.issueNumber, 100);
  assert.strictEqual(doc.branch, 'feature/x');
  assert.strictEqual(doc.pass, 1);
  assert.deepStrictEqual(doc.findings, []);
});

test('init without --branch is a usage error (exit 2)', () => {
  const dir = mkTmp();
  const r = run(['init', dir, '--issue', '100']);
  assert.strictEqual(r.status, 2, r.stderr);
});

test('init with a non-decimal or non-positive --issue is a usage error (exit 2)', () => {
  for (const bad of ['0', '-1', '1e2', '0x10', '12abc', '1.0', '007']) {
    const dir = mkTmp();
    const r = run(['init', dir, '--issue', bad, '--branch', 'feature/x']);
    assert.strictEqual(r.status, 2, `--issue ${bad}: ${r.stderr}`);
    assert.ok(!fs.existsSync(findingsPath(dir)), `--issue ${bad} wrote a file`);
  }
});

test('unknown command is a usage error (exit 2)', () => {
  const r = run(['bogus']);
  assert.strictEqual(r.status, 2);
});

test('second init on same branch carries only rejected and waived findings and increments pass', () => {
  const dir = mkTmp();
  initWith(dir, {
    'code-reviewer': [reviewerFinding(), reviewerFinding(), reviewerFinding(), reviewerFinding()],
  });
  // 1 rejected, 2 waived, 3 fixed, 4 left open
  const v = writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'rejected', reason: 'not reachable' },
    { id: 'code-reviewer-1-2', verdict: 'confirmed', tier: 'reflex', evidence: 'e' },
    { id: 'code-reviewer-1-3', verdict: 'confirmed', tier: 'floor', evidence: 'e' },
    { id: 'code-reviewer-1-4', verdict: 'confirmed', tier: 'floor', evidence: 'e' },
  ]);
  mustRun(['verdicts', dir, v]);
  mustRun(['waive', dir, 'code-reviewer-1-2', 'out of scope']);
  mustRun(['resolve', dir, 'code-reviewer-1-3', 'abc123']);

  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const doc = readDoc(dir);
  assert.strictEqual(doc.pass, 2);
  assert.deepStrictEqual(doc.findings.map(f => f.id).sort(), ['code-reviewer-1-1', 'code-reviewer-1-2']);
  const rej = doc.findings.find(f => f.id === 'code-reviewer-1-1');
  assert.strictEqual(rej.reason, 'not reachable');
  const wv = doc.findings.find(f => f.id === 'code-reviewer-1-2');
  assert.strictEqual(wv.resolution, 'waived');
  assert.strictEqual(wv.waiverReason, 'out of scope');
});

test('ids continue on pass 2 without colliding with carried findings', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [{ id: 'code-reviewer-1-1', verdict: 'rejected', reason: 'r' }])]);
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  mustRun(['add', dir, writeJson(dir, 'a.json', [reviewerFinding(), reviewerFinding()]), '--source', 'code-reviewer']);
  const ids = readDoc(dir).findings.map(f => f.id);
  assert.deepStrictEqual(ids, ['code-reviewer-1-1', 'code-reviewer-2-1', 'code-reviewer-2-2']);
});

test('init on a different branch starts fresh at pass 1', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [{ id: 'code-reviewer-1-1', verdict: 'rejected', reason: 'r' }])]);
  mustRun(['init', dir, '--issue', '101', '--branch', 'feature/y']);
  const doc = readDoc(dir);
  assert.strictEqual(doc.pass, 1);
  assert.strictEqual(doc.branch, 'feature/y');
  assert.strictEqual(doc.issueNumber, 101);
  assert.deepStrictEqual(doc.findings, []);
});

test('a findings file with a non-integer or zero pass is rejected (exit 1)', () => {
  for (const bad of [0, 1.5]) {
    const dir = mkTmp();
    mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
    const doc = readDoc(dir);
    doc.pass = bad;
    fs.writeFileSync(findingsPath(dir), JSON.stringify(doc));
    const r = run(['status', dir]);
    assert.strictEqual(r.status, 1, `pass=${bad}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /pass/);
  }
});

// A corrupt or schema-invalid findings file must not block every later
// review: init backs it up and starts fresh (#100 review-fix).
function corruptBackups(dir) {
  return fs.readdirSync(path.dirname(findingsPath(dir))).filter(n => /^findings\.corrupt-.+\.json$/.test(n));
}

for (const [label, content] of [
  ['unparseable JSON', '{not json'],
  ['a schema-invalid doc', JSON.stringify({ $schemaVersion: '1', issueNumber: 100, branch: 'feature/x', pass: 0, findings: 'nope' })],
]) {
  test(`init on ${label} backs it up, warns on stderr, writes a fresh doc and exits 0`, () => {
    const dir = mkTmp();
    fs.mkdirSync(path.dirname(findingsPath(dir)), { recursive: true });
    fs.writeFileSync(findingsPath(dir), content);
    const r = run(['init', dir, '--issue', '100', '--branch', 'feature/x']);
    assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stdout}${r.stderr}`);
    const backups = corruptBackups(dir);
    assert.strictEqual(backups.length, 1, `one backup: ${backups}`);
    assert.ok(!/[:\s]/.test(backups[0]), `filesystem-safe name: ${backups[0]}`);
    assert.strictEqual(fs.readFileSync(path.join(path.dirname(findingsPath(dir)), backups[0]), 'utf8'), content);
    assert.ok(r.stderr.includes(backups[0]), `stderr names the backup: ${r.stderr}`);
    assert.match(r.stderr, /waiver/i);
    assert.match(r.stderr, /reject/i);
    const fresh = readDoc(dir);
    assert.strictEqual(fresh.pass, 1);
    assert.deepStrictEqual(fresh.findings, []);
    assert.strictEqual(fresh.branch, 'feature/x');
  });
}

test('status and add on a corrupt findings file still exit 1 and make no backup', () => {
  const dir = mkTmp();
  fs.mkdirSync(path.dirname(findingsPath(dir)), { recursive: true });
  fs.writeFileSync(findingsPath(dir), '{not json');
  assert.strictEqual(run(['status', dir]).status, 1);
  assert.strictEqual(run(['add', dir, writeJson(dir, 'a.json', [reviewerFinding()]), '--source', 'code-reviewer']).status, 1);
  assert.deepStrictEqual(corruptBackups(dir), []);
  assert.strictEqual(fs.readFileSync(findingsPath(dir), 'utf8'), '{not json');
});

test('init on a valid findings file makes no backup and prints no warning', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  const r = mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  assert.deepStrictEqual(corruptBackups(dir), []);
  assert.strictEqual(r.stderr, '');
  assert.strictEqual(readDoc(dir).pass, 2);
});

// ── add ───────────────────────────────────────────────────────────

section('add');

test('add assigns <source>-<pass>-<n> ids and the source, continuing across calls', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  mustRun(['add', dir, writeJson(dir, 'a.json', [reviewerFinding(), reviewerFinding()]), '--source', 'code-reviewer']);
  mustRun(['add', dir, writeJson(dir, 'b.json', [reviewerFinding()]), '--source', 'security-audit']);
  mustRun(['add', dir, writeJson(dir, 'c.json', [reviewerFinding()]), '--source', 'code-reviewer']);
  const doc = readDoc(dir);
  assert.deepStrictEqual(doc.findings.map(f => f.id), [
    'code-reviewer-1-1', 'code-reviewer-1-2', 'security-audit-1-1', 'code-reviewer-1-3',
  ]);
  assert.deepStrictEqual(doc.findings.map(f => f.source), [
    'code-reviewer', 'code-reviewer', 'security-audit', 'code-reviewer',
  ]);
  assert.ok(doc.findings.every(f => f.resolution === 'open'));
});

test('add drops reviewer-supplied verdict, tier, resolution and other non-reviewer fields', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const injected = reviewerFinding({
    verdict: 'rejected', tier: 'finish', resolution: 'waived', waiverReason: 'w', commitSha: 's',
    evidence: 'e', reason: 'r', question: 'q', id: 'mine-1-1', extra: 'x',
  });
  const raw = JSON.stringify([injected]).replace('{', '{"__proto__":{"polluted":true},');
  mustRun(['add', dir, writeJson(dir, 'a.json', raw), '--source', 'code-reviewer']);
  const got = readDoc(dir).findings[0];
  assert.deepStrictEqual(Object.keys(got).sort(), [
    'claim', 'file', 'fix', 'id', 'ifSkipped', 'level', 'line', 'resolution', 'source', 'what', 'why',
  ]);
  assert.strictEqual(got.id, 'code-reviewer-1-1');
  assert.strictEqual(got.resolution, 'open');
  assert.strictEqual(statusOf(dir).status, 'changes-required');
});

test('add reads reviewer JSON from stdin with -', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  mustRun(['add', dir, '-', '--source', 'security-audit'], JSON.stringify([reviewerFinding()]));
  assert.strictEqual(readDoc(dir).findings[0].id, 'security-audit-1-1');
});

test('add with a finding missing required fields exits 1 with schema errors and leaves the file unchanged', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const before = fs.readFileSync(findingsPath(dir), 'utf8');
  const bad = reviewerFinding({ level: 'blocker' });
  delete bad.why;
  const r = run(['add', dir, writeJson(dir, 'a.json', [reviewerFinding(), bad]), '--source', 'code-reviewer']);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /why/);
  assert.match(r.stderr, /level/);
  assert.strictEqual(fs.readFileSync(findingsPath(dir), 'utf8'), before);
});

test('add with a non-integer line exits 1', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const r = run(['add', dir, writeJson(dir, 'a.json', [reviewerFinding({ line: 2.5 })]), '--source', 'code-reviewer']);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /line/);
});

test('add with non-array or unparseable input exits 1 and leaves the file unchanged', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const before = fs.readFileSync(findingsPath(dir), 'utf8');
  for (const input of [JSON.stringify(reviewerFinding()), '{not json']) {
    const r = run(['add', dir, writeJson(dir, 'a.json', input), '--source', 'code-reviewer']);
    assert.strictEqual(r.status, 1, input);
  }
  assert.strictEqual(fs.readFileSync(findingsPath(dir), 'utf8'), before);
});

test('add with an unknown --source is a usage error (exit 2)', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const r = run(['add', dir, writeJson(dir, 'a.json', [reviewerFinding()]), '--source', 'linter']);
  assert.strictEqual(r.status, 2);
});

test('add before init exits 1', () => {
  const dir = mkTmp();
  const r = run(['add', dir, writeJson(dir, 'a.json', [reviewerFinding()]), '--source', 'code-reviewer']);
  assert.strictEqual(r.status, 1);
});

// ── verdicts ──────────────────────────────────────────────────────

section('verdicts');

test('verdicts sets verdict, tier and evidence/reason/question per id', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding(), reviewerFinding(), reviewerFinding({ level: 'concern' })] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'confirmed', tier: 'floor', evidence: 'test fails' },
    { id: 'code-reviewer-1-2', verdict: 'rejected', reason: 'guarded upstream' },
    { id: 'code-reviewer-1-3', verdict: 'needs_validation', question: 'is input trusted?' },
  ])]);
  const [a, b, c] = readDoc(dir).findings;
  assert.strictEqual(a.verdict, 'confirmed');
  assert.strictEqual(a.tier, 'floor');
  assert.strictEqual(a.evidence, 'test fails');
  assert.strictEqual(a.resolution, 'open');
  assert.strictEqual(b.verdict, 'rejected');
  assert.strictEqual(b.reason, 'guarded upstream');
  assert.strictEqual(c.verdict, 'needs_validation');
  assert.strictEqual(c.question, 'is input trusted?');
});

test('a note without a verdict gets tier finish and resolution reported, even when not listed', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding(), reviewerFinding({ level: 'note' })] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'confirmed', tier: 'reflex', evidence: 'e' },
  ])]);
  const note = readDoc(dir).findings[1];
  assert.strictEqual(note.verdict, undefined);
  assert.strictEqual(note.tier, 'finish');
  assert.strictEqual(note.resolution, 'reported');
});

test('a confirmed finish finding gets resolution reported', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding({ level: 'concern' })] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'confirmed', tier: 'finish', evidence: 'e' },
  ])]);
  assert.strictEqual(readDoc(dir).findings[0].resolution, 'reported');
});

test('changing a tier away from finish resets resolution reported to open', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding({ level: 'concern' })] });
  confirm(dir, 'code-reviewer-1-1', 'finish');
  assert.strictEqual(readDoc(dir).findings[0].resolution, 'reported');
  confirm(dir, 'code-reviewer-1-1', 'reflex');
  assert.strictEqual(readDoc(dir).findings[0].resolution, 'open');
  assert.strictEqual(statusOf(dir).counts.open, 1);
});

test('verdicts with an unknown id exits 1 and leaves the file byte-identical', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  const before = fs.readFileSync(findingsPath(dir), 'utf8');
  const r = run(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'confirmed', tier: 'floor', evidence: 'e' },
    { id: 'code-reviewer-9-9', verdict: 'rejected', reason: 'r' },
  ])]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /code-reviewer-9-9/);
  assert.strictEqual(fs.readFileSync(findingsPath(dir), 'utf8'), before);
});

test('verdicts requires a tier for confirmed and a reason for rejected', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  const r1 = run(['verdicts', dir, writeJson(dir, 'v1.json', [{ id: 'code-reviewer-1-1', verdict: 'confirmed' }])]);
  assert.strictEqual(r1.status, 1);
  assert.match(r1.stderr, /tier/);
  const r2 = run(['verdicts', dir, writeJson(dir, 'v2.json', [{ id: 'code-reviewer-1-1', verdict: 'rejected' }])]);
  assert.strictEqual(r2.status, 1);
  assert.match(r2.stderr, /reason/);
  const r3 = run(['verdicts', dir, writeJson(dir, 'v3.json', [{ id: 'code-reviewer-1-1', verdict: 'maybe' }])]);
  assert.strictEqual(r3.status, 1);
});

// ── waive / resolve ───────────────────────────────────────────────

section('waive / resolve');

function confirm(dir, id, tier) {
  mustRun(['verdicts', dir, writeJson(dir, `v-${id}-${tier}.json`, [{ id, verdict: 'confirmed', tier, evidence: 'e' }])]);
}

test('waive sets resolution waived with the reason on a confirmed reflex finding', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  confirm(dir, 'code-reviewer-1-1', 'reflex');
  mustRun(['waive', dir, 'code-reviewer-1-1', 'accepted risk']);
  const f = readDoc(dir).findings[0];
  assert.strictEqual(f.resolution, 'waived');
  assert.strictEqual(f.waiverReason, 'accepted risk');
});

test('a waiver reason that starts with -- is stored verbatim (only --issue/--branch/--source are flags) (#100 code-review)', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  confirm(dir, 'code-reviewer-1-1', 'reflex');
  const r = spawnSync('node', [CLI, 'waive', '.', 'code-reviewer-1-1', '--not reachable in prod'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stdout}${r.stderr}`);
  const f = readDoc(dir).findings[0];
  assert.strictEqual(f.resolution, 'waived');
  assert.strictEqual(f.waiverReason, '--not reachable in prod');
});

test('resolve sets resolution fixed with the commit on a confirmed finding', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  confirm(dir, 'code-reviewer-1-1', 'floor');
  mustRun(['resolve', dir, 'code-reviewer-1-1', 'deadbeef']);
  const f = readDoc(dir).findings[0];
  assert.strictEqual(f.resolution, 'fixed');
  assert.strictEqual(f.commitSha, 'deadbeef');
});

test('waive on a confirmed floor finding exits 1 and leaves the file unchanged', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  confirm(dir, 'code-reviewer-1-1', 'floor');
  const before = fs.readFileSync(findingsPath(dir), 'utf8');
  const r = run(['waive', dir, 'code-reviewer-1-1', 'please']);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /floor/);
  assert.strictEqual(fs.readFileSync(findingsPath(dir), 'utf8'), before);
});

test('waive and resolve on an unverdicted or rejected finding exit 1 and leave the file unchanged', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding(), reviewerFinding()] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [{ id: 'code-reviewer-1-2', verdict: 'rejected', reason: 'r' }])]);
  const before = fs.readFileSync(findingsPath(dir), 'utf8');
  for (const id of ['code-reviewer-1-1', 'code-reviewer-1-2']) {
    const w = run(['waive', dir, id, 'r']);
    assert.strictEqual(w.status, 1, `waive ${id}`);
    assert.match(w.stderr, /confirmed/);
    const s = run(['resolve', dir, id, 'sha']);
    assert.strictEqual(s.status, 1, `resolve ${id}`);
    assert.match(s.stderr, /confirmed/);
  }
  assert.strictEqual(fs.readFileSync(findingsPath(dir), 'utf8'), before);
});

test('waive and resolve on an unknown id exit 1', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  assert.strictEqual(run(['waive', dir, 'nope-1-1', 'r']).status, 1);
  assert.strictEqual(run(['resolve', dir, 'nope-1-1', 'sha']).status, 1);
});

test('waive without a reason is a usage error (exit 2)', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  assert.strictEqual(run(['waive', dir, 'code-reviewer-1-1']).status, 2);
});

// ── status ────────────────────────────────────────────────────────

section('status (CLI)');

function statusOf(dir) {
  const r = mustRun(['status', dir]);
  const lines = r.stdout.trim().split('\n');
  const counts = {};
  for (const l of lines.slice(1)) {
    const m = l.match(/^(\w+): (\d+)$/);
    assert.ok(m, `bad count line: ${l}`);
    counts[m[1]] = Number(m[2]);
  }
  return { status: lines[0], counts };
}

test('empty findings → approved with zero counts', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  const s = statusOf(dir);
  assert.strictEqual(s.status, 'approved');
  assert.deepStrictEqual(s.counts, { open: 0, fixed: 0, waived: 0, rejected: 0, reported: 0, needs_validation: 0 });
});

test('changes-required also exits 0 (read stdout)', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding()] });
  const r = run(['status', dir]);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.split('\n')[0], 'changes-required');
});

test('counts are mutually exclusive across a mixed file', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [
    reviewerFinding(), reviewerFinding(), reviewerFinding(), reviewerFinding(), reviewerFinding(), reviewerFinding({ level: 'note' }),
  ] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'rejected', reason: 'r' },
    { id: 'code-reviewer-1-2', verdict: 'needs_validation', question: 'q' },
    { id: 'code-reviewer-1-3', verdict: 'confirmed', tier: 'floor', evidence: 'e' },
    { id: 'code-reviewer-1-4', verdict: 'confirmed', tier: 'reflex', evidence: 'e' },
    { id: 'code-reviewer-1-5', verdict: 'confirmed', tier: 'reflex', evidence: 'e' },
  ])]);
  mustRun(['resolve', dir, 'code-reviewer-1-4', 'sha']);
  mustRun(['waive', dir, 'code-reviewer-1-5', 'why']);
  const s = statusOf(dir);
  assert.strictEqual(s.status, 'changes-required');
  assert.deepStrictEqual(s.counts, { open: 1, fixed: 1, waived: 1, rejected: 1, reported: 1, needs_validation: 1 });
});

section('computeStatus (every branch)');

const { computeStatus } = (() => { try { return require(CLI); } catch { return {}; } })();

function doc(findings) {
  return { $schemaVersion: '1', issueNumber: 1, branch: 'b', pass: 1, findings };
}
function f(overrides) {
  return { id: 'x', source: 'code-reviewer', ...reviewerFinding(), resolution: 'open', ...overrides };
}

test('confirmed floor is fix-only: open or (hand-edited) waived → changes-required; fixed → approved', () => {
  assert.strictEqual(computeStatus(doc([f({ verdict: 'confirmed', tier: 'floor' })])).status, 'changes-required');
  assert.strictEqual(computeStatus(doc([f({ verdict: 'confirmed', tier: 'floor', resolution: 'fixed' })])).status, 'approved');
  assert.strictEqual(computeStatus(doc([f({ verdict: 'confirmed', tier: 'floor', resolution: 'waived' })])).status, 'changes-required');
});

test('confirmed reflex open → changes-required; fixed or waived → approved', () => {
  assert.strictEqual(computeStatus(doc([f({ verdict: 'confirmed', tier: 'reflex' })])).status, 'changes-required');
  assert.strictEqual(computeStatus(doc([f({ verdict: 'confirmed', tier: 'reflex', resolution: 'fixed' })])).status, 'approved');
  assert.strictEqual(computeStatus(doc([f({ verdict: 'confirmed', tier: 'reflex', resolution: 'waived' })])).status, 'approved');
});

test('any needs_validation → changes-required', () => {
  assert.strictEqual(computeStatus(doc([f({ verdict: 'needs_validation', question: 'q' })])).status, 'changes-required');
  assert.strictEqual(computeStatus(doc([f({ level: 'note', verdict: 'needs_validation', question: 'q' })])).status, 'changes-required');
});

test('unverdicted issue → changes-required', () => {
  assert.strictEqual(computeStatus(doc([f({ level: 'issue' })])).status, 'changes-required');
});

test('unverdicted concern → changes-required', () => {
  assert.strictEqual(computeStatus(doc([f({ level: 'concern' })])).status, 'changes-required');
});

test('unverdicted note, rejected and confirmed finish do not block', () => {
  const d = doc([
    f({ level: 'note', tier: 'finish', resolution: 'reported' }),
    f({ verdict: 'rejected', reason: 'r' }),
    f({ level: 'concern', verdict: 'confirmed', tier: 'finish', resolution: 'reported' }),
  ]);
  const s = computeStatus(d);
  assert.strictEqual(s.status, 'approved');
  assert.strictEqual(s.counts.rejected, 1);
  assert.strictEqual(s.counts.reported, 2);
  assert.strictEqual(s.counts.open, 0);
});

section('atomic write');

test('saveDoc removes the temp file and rethrows when the rename fails', () => {
  const mod = require(CLI);
  const dir = mkTmp();
  const d = { $schemaVersion: '1', issueNumber: 1, branch: 'b', pass: 1, findings: [] };
  const orig = fs.renameSync;
  fs.renameSync = () => { throw new Error('rename boom'); };
  try {
    assert.throws(() => mod.saveDoc(dir, d), /rename boom/);
  } finally {
    fs.renameSync = orig;
  }
  const left = fs.readdirSync(path.join(dir, '.envoy', 'review'));
  assert.deepStrictEqual(left, [], `leftover files: ${left}`);
});

// ── rejected ──────────────────────────────────────────────────────

section('rejected');

test('rejected prints rejected findings with their reasons as JSON', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding(), reviewerFinding({ claim: 'second' })] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'confirmed', tier: 'floor', evidence: 'e' },
    { id: 'code-reviewer-1-2', verdict: 'rejected', reason: 'covered by validator' },
  ])]);
  const out = JSON.parse(mustRun(['rejected', dir]).stdout);
  assert.ok(Array.isArray(out));
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].id, 'code-reviewer-1-2');
  assert.strictEqual(out[0].claim, 'second');
  assert.strictEqual(out[0].reason, 'covered by validator');
});

test('rejected prints [] when none are rejected', () => {
  const dir = mkTmp();
  mustRun(['init', dir, '--issue', '100', '--branch', 'feature/x']);
  assert.deepStrictEqual(JSON.parse(mustRun(['rejected', dir]).stdout), []);
});

// ── match (#100 task-15) ──────────────────────────────────────────

section('match');

const { match } = (() => { try { return require(CLI); } catch { return {}; } })();

const REJECTED = { verdict: 'rejected', reason: 'covered by the validator' };
const WAIVED = { verdict: 'confirmed', tier: 'reflex', resolution: 'waived', waiverReason: 'user: out of scope here' };

test('match hits a rejected finding on the same file at distance 0 and at distance 5', () => {
  const d = doc([f({ id: 'r1', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d, 'lib/a.js', 10).id, 'r1');
  assert.strictEqual(match(d, 'lib/a.js', 10).reason, 'covered by the validator');
  assert.strictEqual(match(d, 'lib/a.js', 15).id, 'r1');
  assert.strictEqual(match(d, 'lib/a.js', 5).id, 'r1');
});

test('match misses at line distance 6 (near miss)', () => {
  const d = doc([f({ id: 'r1', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d, 'lib/a.js', 16), null);
  assert.strictEqual(match(d, 'lib/a.js', 4), null);
});

test('match misses on a different file', () => {
  const d = doc([f({ id: 'r1', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d, 'lib/b.js', 10), null);
});

test('match hits a waived finding and carries its waiverReason', () => {
  const d = doc([f({ id: 'w1', line: 20, ...WAIVED })]);
  const hit = match(d, 'lib/a.js', 22);
  assert.strictEqual(hit.id, 'w1');
  assert.strictEqual(hit.waiverReason, 'user: out of scope here');
});

test('match ignores confirmed, fixed, open and needs_validation findings at the same line', () => {
  const d = doc([
    f({ id: 'o1', line: 10 }),
    f({ id: 'c1', line: 10, verdict: 'confirmed', tier: 'floor' }),
    f({ id: 'x1', line: 10, verdict: 'confirmed', tier: 'reflex', resolution: 'fixed', commitSha: 'abc' }),
    f({ id: 'n1', line: 10, verdict: 'needs_validation', question: 'q' }),
  ]);
  assert.strictEqual(match(d, 'lib/a.js', 10), null);
});

test('match picks the nearest of two candidates; a tie goes to the first in file order', () => {
  const d = doc([
    f({ id: 'far', line: 10, ...REJECTED }),
    f({ id: 'near', line: 13, ...REJECTED }),
  ]);
  assert.strictEqual(match(d, 'lib/a.js', 14).id, 'near');
  const tie = doc([
    f({ id: 'first', line: 10, ...REJECTED }),
    f({ id: 'second', line: 14, ...REJECTED }),
  ]);
  assert.strictEqual(match(tie, 'lib/a.js', 12).id, 'first');
});

test('match normalises a ./ prefix and backslashes on either side', () => {
  const d = doc([f({ id: 'r1', file: './lib/a.js', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d, 'lib/a.js', 10).id, 'r1');
  const d2 = doc([f({ id: 'r2', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d2, './lib/a.js', 10).id, 'r2');
  assert.strictEqual(match(d2, 'lib\\a.js', 10).id, 'r2');
});

test('match returns null for a null, negative or non-integer line', () => {
  const d = doc([f({ id: 'r1', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d, 'lib/a.js', null), null);
  assert.strictEqual(match(d, 'lib/a.js', -1), null);
  assert.strictEqual(match(d, 'lib/a.js', 10.5), null);
  assert.strictEqual(match(d, 'lib/a.js', NaN), null);
});

test('match CLI prints the hit as JSON with its reason and exits 0; prints nothing on no match', () => {
  const dir = mkTmp();
  initWith(dir, { 'code-reviewer': [reviewerFinding({ line: 10 })] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'rejected', reason: 'covered by the validator' },
  ])]);
  const hit = JSON.parse(mustRun(['match', dir, './lib/a.js', '12']).stdout);
  assert.strictEqual(hit.id, 'code-reviewer-1-1');
  assert.strictEqual(hit.reason, 'covered by the validator');
  assert.strictEqual(mustRun(['match', dir, 'lib/a.js', '16']).stdout, '');
});

test('match CLI with no findings file, or a null/garbage line, prints nothing and exits 0', () => {
  const dir = mkTmp();
  assert.strictEqual(mustRun(['match', dir, 'lib/a.js', '10']).stdout, '');
  initWith(dir, { 'code-reviewer': [reviewerFinding({ line: 10 })] });
  mustRun(['verdicts', dir, writeJson(dir, 'v.json', [
    { id: 'code-reviewer-1-1', verdict: 'rejected', reason: 'r' },
  ])]);
  assert.strictEqual(mustRun(['match', dir, 'lib/a.js', 'null']).stdout, '');
  assert.strictEqual(mustRun(['match', dir, 'lib/a.js', '1x']).stdout, '');
});

test('match strips a leading / from either path', () => {
  const d = doc([f({ id: 'r1', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d, '/lib/a.js', 10).id, 'r1');
  const d2 = doc([f({ id: 'r2', file: '/lib/a.js', line: 10, ...REJECTED })]);
  assert.strictEqual(match(d2, 'lib/a.js', 10).id, 'r2');
});

test('match CLI with a corrupt findings file exits 1 and prints nothing on stdout', () => {
  const dir = mkTmp();
  fs.mkdirSync(path.dirname(findingsPath(dir)), { recursive: true });
  fs.writeFileSync(findingsPath(dir), '{not json');
  const r = run(['match', dir, 'lib/a.js', '10']);
  assert.strictEqual(r.status, 1, `exit ${r.status}`);
  assert.strictEqual(r.stdout, '');
});

test('match CLI with a missing argument is a usage error (exit 2)', () => {
  const dir = mkTmp();
  assert.strictEqual(run(['match', dir, 'lib/a.js']).status, 2);
  assert.strictEqual(run(['match', dir]).status, 2);
});

// ═══════════════════════════════════════════════════════════════════

for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });

process.stdout.write(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
