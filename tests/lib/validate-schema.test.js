#!/usr/bin/env node
/**
 * Schema Validator — Test Suite
 *
 * Run: node tests/lib/validate-schema.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const LIB = path.join(__dirname, '..', '..', 'lib');
const SCHEMAS_DIR = path.join(LIB, 'schemas');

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

const { validate, loadSchema, validateFile } = require(path.join(LIB, 'validate-schema'));

section('Schema loading');

test('loadSchema returns a schema object for known name', () => {
  const schema = loadSchema('tasks');
  assert.ok(schema, 'schema should be returned');
  assert.strictEqual(schema.$schemaVersion, '1');
  assert.ok(schema.properties, 'schema should have properties');
});

test('loadSchema throws for unknown schema name', () => {
  assert.throws(() => loadSchema('does-not-exist'), /schema not found/i);
});

section('Required fields');

test('validate passes when all required fields are present', () => {
  const result = validate('tasks', {
    $schemaVersion: '1',
    issueNumber: 23,
    tasks: [{ id: 'task-1', title: 'x', files: [], acceptance: [] }],
  });
  assert.strictEqual(result.valid, true, JSON.stringify(result.errors));
});

test('validate fails when required top-level field is missing', () => {
  const result = validate('tasks', { tasks: [] });
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => /issueNumber/.test(e)), 'should flag missing issueNumber');
});

test('validate fails when a task entry is missing required sub-field', () => {
  const result = validate('tasks', {
    $schemaVersion: '1',
    issueNumber: 23,
    tasks: [{ id: 'task-1' }],
  });
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => /title/.test(e)));
});

section('Type checks');

test('validate fails when a field has wrong type', () => {
  const result = validate('tasks', {
    $schemaVersion: '1',
    issueNumber: 'not-a-number',
    tasks: [],
  });
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => /issueNumber/.test(e) && /number/i.test(e)));
});

test('validate fails when array field is a scalar', () => {
  const result = validate('tasks', {
    $schemaVersion: '1',
    issueNumber: 23,
    tasks: 'not-an-array',
  });
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => /tasks/.test(e)));
});

section('Schema version');

test('validate fails when $schemaVersion is missing', () => {
  const result = validate('tasks', { issueNumber: 23, tasks: [] });
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => /\$schemaVersion/.test(e)));
});

test('validate fails when $schemaVersion is wrong', () => {
  const result = validate('tasks', {
    $schemaVersion: '99',
    issueNumber: 23,
    tasks: [],
  });
  assert.strictEqual(result.valid, false);
});

section('validateFile');

test('validateFile reads JSON from disk and validates', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-test-'));
  const file = path.join(tmp, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({
    $schemaVersion: '1',
    issueNumber: 23,
    tasks: [{ id: 't1', title: 'x', files: [], acceptance: [] }],
  }));
  try {
    const result = validateFile('tasks', file);
    assert.strictEqual(result.valid, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateFile returns invalid when file does not exist', () => {
  const result = validateFile('tasks', '/tmp/does-not-exist-12345.json');
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => /not found|ENOENT/i.test(e)));
});

test('validateFile returns invalid for malformed JSON', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-test-'));
  const file = path.join(tmp, 'bad.json');
  fs.writeFileSync(file, '{not valid json');
  try {
    const result = validateFile('tasks', file);
    assert.strictEqual(result.valid, false);
    assert.ok(result.errors.some(e => /JSON/i.test(e)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

section('Known schemas exist on disk');

const expectedSchemas = [
  'tasks',
  'session',
  'handoff-pickup-to-review',
  'handoff-review-to-finalize',
  'finalize-state',
  'search-decision',
  'active-skill',
  'review-findings',
];

for (const name of expectedSchemas) {
  test(`schema file exists: ${name}.json`, () => {
    const p = path.join(SCHEMAS_DIR, `${name}.json`);
    assert.ok(fs.existsSync(p), `${p} should exist`);
    const schema = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.strictEqual(schema.$schemaVersion, '1', `${name} should declare $schemaVersion: "1"`);
  });
}

section('requiredItemNames — array must contain a named item (code-review fix M3)');

test('handoff-review-to-finalize requires a "tests" entry in layers', () => {
  const base = {
    $schemaVersion: '1',
    issueNumber: 1,
    branch: 'x',
    reviewStatus: 'approved',
    layers: [
      { name: 'lint', status: 'passed' },
      { name: 'cleanup', status: 'fixed' },
      { name: 'ai-review', status: 'fixed' },
    ],
  };
  const result = validate('handoff-review-to-finalize', base);
  assert.strictEqual(result.valid, false, 'expected validation to fail without a tests layer entry');
  assert.ok(
    result.errors.some(e => e.includes('tests')),
    `expected an error mentioning the missing "tests" layer, got: ${JSON.stringify(result.errors)}`
  );
});

test('handoff-review-to-finalize passes once a "tests" entry is present', () => {
  const base = {
    $schemaVersion: '1',
    issueNumber: 1,
    branch: 'x',
    reviewStatus: 'approved',
    layers: [
      { name: 'lint', status: 'passed' },
      { name: 'cleanup', status: 'fixed' },
      { name: 'tests', status: 'passed' },
      { name: 'ai-review', status: 'fixed' },
    ],
  };
  const result = validate('handoff-review-to-finalize', base);
  assert.strictEqual(result.valid, true, `expected validation to pass: ${JSON.stringify(result.errors)}`);
});

section('handoff-review-to-finalize — computed status and Layer 1 counts (#100 task-14)');

function tierHandoff(reviewStatus, aiReview) {
  return {
    $schemaVersion: '1',
    issueNumber: 100,
    branch: 'feature/x',
    reviewStatus,
    layers: [
      { name: 'lint', status: 'passed', findings: 0 },
      { name: 'tests', status: 'passed', findings: 0 },
      aiReview,
    ],
  };
}

test('handoff without waived/rejected counts still validates', () => {
  const r = validate('handoff-review-to-finalize', tierHandoff('approved', { name: 'ai-review', status: 'fixed', findings: 3 }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('handoff with waived and rejected counts on the Layer 1 entry validates', () => {
  const r = validate('handoff-review-to-finalize',
    tierHandoff('approved', { name: 'ai-review', status: 'fixed', findings: 5, waived: 1, rejected: 2 }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('handoff with a non-number waived or rejected count fails', () => {
  const w = validate('handoff-review-to-finalize',
    tierHandoff('approved', { name: 'ai-review', status: 'fixed', findings: 5, waived: 'one' }));
  assert.strictEqual(w.valid, false, 'waived must be a number');
  const r = validate('handoff-review-to-finalize',
    tierHandoff('approved', { name: 'ai-review', status: 'fixed', findings: 5, rejected: '2' }));
  assert.strictEqual(r.valid, false, 'rejected must be a number');
});

test('reviewStatus "changes-required" (first word of review-findings status) validates', () => {
  const r = validate('handoff-review-to-finalize',
    tierHandoff('changes-required', { name: 'ai-review', status: 'failed', findings: 2, waived: 0, rejected: 0 }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('reviewStatus "needs-fixes" still validates (other-layer gate, back-compat)', () => {
  const r = validate('handoff-review-to-finalize', tierHandoff('needs-fixes', { name: 'ai-review', status: 'passed', findings: 0 }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('an unknown reviewStatus value still fails', () => {
  const r = validate('handoff-review-to-finalize', tierHandoff('looks-good', { name: 'ai-review', status: 'passed', findings: 0 }));
  assert.strictEqual(r.valid, false, 'unknown reviewStatus must fail');
});

section('review-findings schema');

function sampleFindings() {
  return {
    $schemaVersion: '1',
    issueNumber: 100,
    branch: 'feature/x',
    pass: 1,
    findings: [
      {
        id: 'code-reviewer-1-1',
        source: 'code-reviewer',
        file: 'lib/a.js',
        line: 12,
        claim: 'null deref',
        what: 'x may be null',
        why: 'crash on empty input',
        fix: 'guard x',
        ifSkipped: 'crash',
        level: 'issue',
        verdict: 'confirmed',
        tier: 'reflex',
        evidence: 'repro',
        resolution: 'fixed',
        commitSha: 'abc123',
      },
    ],
  };
}

test('review-findings accepts a valid findings file', () => {
  const result = validate('review-findings', sampleFindings());
  assert.strictEqual(result.valid, true, JSON.stringify(result.errors));
});

test('review-findings rejects a missing pass and a bad finding enum', () => {
  const doc = sampleFindings();
  delete doc.pass;
  doc.findings[0].source = 'linter';
  doc.findings[0].level = 'blocker';
  delete doc.findings[0].ifSkipped;
  const result = validate('review-findings', doc);
  assert.strictEqual(result.valid, false);
  assert.ok(result.errors.some(e => e.includes('pass')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('source')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('level')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('ifSkipped')), JSON.stringify(result.errors));
});

test('review-findings rejects unknown verdict, tier and resolution values', () => {
  const doc = sampleFindings();
  doc.findings[0].verdict = 'maybe';
  doc.findings[0].tier = 'later';
  doc.findings[0].resolution = 'ignored';
  const result = validate('review-findings', doc);
  assert.strictEqual(result.valid, false);
  for (const k of ['verdict', 'tier', 'resolution']) {
    assert.ok(result.errors.some(e => e.includes(k)), `${k}: ${JSON.stringify(result.errors)}`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// maxItems keyword + tasks constraints/reviewFocus (#100 task-17)
// ═══════════════════════════════════════════════════════════════════

const { validateAgainst } = require(path.join(LIB, 'validate-schema'));

test('maxItems: an array at the limit is accepted', () => {
  const r = validateAgainst({ type: 'array', items: { type: 'string' }, maxItems: 2 }, ['a', 'b']);
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('maxItems: an array over the limit is rejected with "expected at most N items"', () => {
  const r = validateAgainst({ type: 'object', properties: { xs: { type: 'array', maxItems: 2 } } }, { xs: [1, 2, 3] });
  assert.strictEqual(r.valid, false);
  assert.deepStrictEqual(r.errors, ['xs: expected at most 2 items']);
});

test('maxItems: absent keyword places no limit', () => {
  const r = validateAgainst({ type: 'array' }, new Array(50).fill('x'));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

function tasksWith(extra, taskExtra) {
  return Object.assign({
    $schemaVersion: '1',
    issueNumber: 7,
    tasks: [Object.assign({ id: 'task-1', title: 'T', files: ['a.js'], acceptance: ['ok'] }, taskExtra || {})],
  }, extra || {});
}

test('tasks accepts a top-level constraints array of strings', () => {
  const r = validate('tasks', tasksWith({ constraints: ['No new dependencies', 'Keep the CLI stable'] }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('tasks rejects constraints that are not strings', () => {
  const r = validate('tasks', tasksWith({ constraints: [42] }));
  assert.strictEqual(r.valid, false);
  assert.ok(r.errors.some(e => e.startsWith('constraints[0]')), JSON.stringify(r.errors));
});

test('tasks accepts a reviewFocus of 5 lines', () => {
  const r = validate('tasks', tasksWith(null, { reviewFocus: ['a', 'b', 'c', 'd', 'e'] }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('tasks rejects a reviewFocus of 6 lines', () => {
  const r = validate('tasks', tasksWith(null, { reviewFocus: ['a', 'b', 'c', 'd', 'e', 'f'] }));
  assert.strictEqual(r.valid, false);
  assert.ok(r.errors.includes('tasks[0].reviewFocus: expected at most 5 items'), JSON.stringify(r.errors));
});

test('tasks accepts a top-level outOfScope list of { item, reason } (#100 task-20)', () => {
  const r = validate('tasks', tasksWith({ outOfScope: [{ item: 'Dark mode', reason: 'not needed yet' }] }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

test('tasks rejects a top-level outOfScope item without a reason (#100 task-20)', () => {
  const r = validate('tasks', tasksWith({ outOfScope: [{ item: 'Dark mode' }] }));
  assert.strictEqual(r.valid, false);
  assert.ok(r.errors.some(e => e.startsWith('outOfScope[0]') && e.includes('reason')), JSON.stringify(r.errors));
});

test('tasks rejects a top-level outOfScope of plain strings (#100 task-20)', () => {
  const r = validate('tasks', tasksWith({ outOfScope: ['Dark mode'] }));
  assert.strictEqual(r.valid, false);
  assert.ok(r.errors.some(e => e.startsWith('outOfScope[0]')), JSON.stringify(r.errors));
});

test('tasks keeps per-task outOfScope as a string list (#100 task-20)', () => {
  const r = validate('tasks', tasksWith(null, { outOfScope: ['not this'] }));
  assert.strictEqual(r.valid, true, JSON.stringify(r.errors));
});

// ═══════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════

process.stdout.write(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
