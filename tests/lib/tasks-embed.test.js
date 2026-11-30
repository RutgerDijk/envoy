#!/usr/bin/env node
/**
 * Tasks embed/render helpers + spec-field enforcement — Test Suite.
 *
 * Run: node tests/lib/tasks-embed.test.js
 *
 * Single source for the spec-driven task fields (intent/behavior), the human
 * `## Tasks` section rendered from the payload, and the machine-readable block
 * embedded in the issue that pickup can recover from.
 */

const assert = require('assert');
const path = require('path');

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

const LIB = path.join(__dirname, '..', '..', 'lib');
const {
  enforceSpecFields,
  renderTasksSection,
  renderEmbeddedBlock,
  extractEmbeddedBlock,
} = require(path.join(LIB, 'tasks-embed'));
const { validate } = require(path.join(LIB, 'validate-schema'));

const specPayload = {
  $schemaVersion: '1',
  issueNumber: 99,
  strategy: 'sequential',
  tasks: [
    {
      id: 'task-1',
      title: 'Add the widget',
      intent: 'Users need a widget to do the thing.',
      behavior: ['Given no widget, when the page loads, then a widget appears'],
      files: ['src/widget.js'],
      acceptance: ['Widget renders', 'Widget is clickable'],
    },
  ],
};

const oldPayload = {
  $schemaVersion: '1',
  issueNumber: 40,
  strategy: 'sequential',
  tasks: [{ id: 'task-1', title: 'Old task', files: ['a.js'], acceptance: ['works'] }],
};

// ── schema backward compatibility ─────────────────────────────────
test('schema still accepts an old-style payload (no intent/behavior)', () => {
  const r = validate('tasks', oldPayload);
  assert.ok(r.valid, 'old-schema files must remain valid: ' + JSON.stringify(r.errors));
});

test('schema accepts the new spec-driven fields', () => {
  const r = validate('tasks', specPayload);
  assert.ok(r.valid, 'spec payload must validate: ' + JSON.stringify(r.errors));
});

// ── authoring-time enforcement ────────────────────────────────────
test('enforceSpecFields passes when intent+behavior+acceptance present', () => {
  const r = enforceSpecFields(specPayload);
  assert.ok(r.ok, 'should pass: ' + JSON.stringify(r.errors));
});

test('enforceSpecFields rejects a task missing intent', () => {
  const bad = JSON.parse(JSON.stringify(specPayload));
  delete bad.tasks[0].intent;
  const r = enforceSpecFields(bad);
  assert.ok(!r.ok, 'missing intent must fail');
  assert.ok(r.errors.join(' ').includes('intent'), 'error names intent');
});

test('enforceSpecFields rejects a task with empty behavior', () => {
  const bad = JSON.parse(JSON.stringify(specPayload));
  bad.tasks[0].behavior = [];
  const r = enforceSpecFields(bad);
  assert.ok(!r.ok, 'empty behavior must fail');
});

// ── rendering ─────────────────────────────────────────────────────
test('renderTasksSection renders intent + behavior + acceptance', () => {
  const md = renderTasksSection(specPayload);
  assert.ok(md.includes('## Tasks'), 'has a Tasks heading');
  assert.ok(md.includes('Add the widget'), 'includes task title');
  assert.ok(md.includes('Users need a widget'), 'includes intent');
  assert.ok(md.includes('Given no widget'), 'includes behavior');
});

// ── embed roundtrip ───────────────────────────────────────────────
test('extractEmbeddedBlock recovers the payload embedded by renderEmbeddedBlock', () => {
  const body = 'Some issue text\n\n' + renderEmbeddedBlock(specPayload) + '\n\nmore text';
  const recovered = extractEmbeddedBlock(body);
  assert.ok(recovered, 'a payload should be recovered');
  assert.strictEqual(recovered.issueNumber, 99);
  assert.strictEqual(recovered.tasks[0].intent, 'Users need a widget to do the thing.');
});

test('extractEmbeddedBlock returns null when no block present', () => {
  assert.strictEqual(extractEmbeddedBlock('no block here'), null);
});

// ── constraints + reviewFocus (#100 task-17) ──────────────────────
const richPayload = JSON.parse(JSON.stringify(specPayload));
richPayload.constraints = ['No new npm dependencies', 'lib/ stays backward compatible'];
richPayload.tasks[0].reviewFocus = ['Off-by-one in the loop', 'Error path names the id'];

test('renderTasksSection puts ## Constraints before ## Tasks when constraints exist', () => {
  const md = renderTasksSection(richPayload);
  const c = md.indexOf('## Constraints');
  const t = md.indexOf('## Tasks');
  assert.ok(c !== -1, 'has a Constraints heading');
  assert.ok(c < t, 'Constraints come before Tasks');
  assert.ok(md.includes('- No new npm dependencies'), 'constraint rendered as bullet');
  assert.ok(md.includes('- lib/ stays backward compatible'), 'second constraint rendered');
});

test('renderTasksSection shows each task\'s Review focus lines', () => {
  const md = renderTasksSection(richPayload);
  assert.ok(md.includes('**Review focus:**'), 'has a Review focus label');
  assert.ok(md.includes('- Off-by-one in the loop'), 'focus line rendered');
  assert.ok(md.includes('- Error path names the id'), 'second focus line rendered');
});

test('renderTasksSection omits Constraints and Review focus when absent or empty', () => {
  const md = renderTasksSection(specPayload);
  assert.ok(!md.includes('## Constraints'), 'no Constraints heading without constraints');
  assert.ok(!md.includes('Review focus'), 'no Review focus without reviewFocus');
  const empty = JSON.parse(JSON.stringify(specPayload));
  empty.constraints = [];
  empty.tasks[0].reviewFocus = [];
  const md2 = renderTasksSection(empty);
  assert.ok(!md2.includes('## Constraints'), 'empty constraints render nothing');
  assert.ok(!md2.includes('Review focus'), 'empty reviewFocus renders nothing');
  assert.ok(md2.startsWith('## Tasks'), 'section still starts with ## Tasks');
});

test('the embedded block carries constraints and reviewFocus and the payload stays valid', () => {
  const recovered = extractEmbeddedBlock(renderEmbeddedBlock(richPayload));
  assert.deepStrictEqual(recovered.constraints, richPayload.constraints);
  assert.deepStrictEqual(recovered.tasks[0].reviewFocus, richPayload.tasks[0].reviewFocus);
  const r = validate('tasks', recovered);
  assert.ok(r.valid, JSON.stringify(r.errors));
  assert.ok(enforceSpecFields(recovered).ok, 'enforceSpecFields accepts the new fields');
});

// ── top-level out-of-scope list (#100 task-20) ────────────────────
const oosPayload = JSON.parse(JSON.stringify(specPayload));
oosPayload.outOfScope = [
  { item: 'Dark mode', reason: 'not needed yet' },
  { item: 'Cloud sync', reason: 'separate issue' },
];

test('renderTasksSection renders ## Out of scope after the tasks, one bullet per entry', () => {
  const md = renderTasksSection(oosPayload);
  const o = md.indexOf('## Out of scope');
  const t = md.indexOf('## Tasks');
  assert.ok(o !== -1, 'has an Out of scope heading');
  assert.ok(t < o, 'Out of scope comes after Tasks');
  assert.ok(md.includes('- Dark mode — not needed yet'), 'first entry rendered');
  assert.ok(md.includes('- Cloud sync — separate issue'), 'second entry rendered');
});

test('renderTasksSection omits ## Out of scope when absent or empty', () => {
  assert.ok(!renderTasksSection(specPayload).includes('## Out of scope'), 'absent renders nothing');
  const empty = JSON.parse(JSON.stringify(specPayload));
  empty.outOfScope = [];
  assert.ok(!renderTasksSection(empty).includes('## Out of scope'), 'empty renders nothing');
});

test('the embedded block carries the top-level outOfScope and the payload stays valid', () => {
  const recovered = extractEmbeddedBlock(renderEmbeddedBlock(oosPayload));
  assert.deepStrictEqual(recovered.outOfScope, oosPayload.outOfScope);
  const r = validate('tasks', recovered);
  assert.ok(r.valid, JSON.stringify(r.errors));
  assert.ok(enforceSpecFields(recovered).ok, 'enforceSpecFields accepts outOfScope');
});

test('bullets collapse whitespace so one entry stays one bullet, and escape a leading # or >', () => {
  const p = JSON.parse(JSON.stringify(specPayload));
  p.constraints = ['Keep\n  the CLI\tstable', '# not a heading', '> not a quote'];
  p.outOfScope = [{ item: 'Dark\nmode', reason: 'not\r\n  needed' }, { item: '#42 idea', reason: 'later' }];
  const md = renderTasksSection(p);
  assert.ok(md.includes('- Keep the CLI stable\n'), md);
  assert.ok(md.includes('- \\# not a heading\n'), md);
  assert.ok(md.includes('- \\> not a quote\n'), md);
  assert.ok(md.includes('- Dark mode — not needed\n'), md);
  assert.ok(md.includes('- \\#42 idea — later'), md);
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
