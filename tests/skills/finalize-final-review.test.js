#!/usr/bin/env node
/**
 * Finalize final CodeRabbit review — contract tests.
 *
 * Repos that switch CodeRabbit's incremental reviews off get one review when
 * the PR opens and none after. Step 8b asks CodeRabbit for ONE full review of
 * the green head when the PR's own change since its last reviewed commit is
 * significant (lib/coderabbit-final-review.js check), confirms the review
 * really happened (reviewed --since), feeds its findings into one more
 * remediation cycle, and records the round in .envoy/finalize/state.json so it
 * is never asked for twice.
 *
 * Run: node tests/skills/finalize-final-review.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const squash = (s) => s.replace(/\s+/g, ' ');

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

const STEP = 'skills/finalize/steps/final-review.md';
const step = exists(STEP) ? read(STEP) : '';
const flat = squash(step);

section('Step 8b: the final review step file');

test('steps/final-review.md exists', () => {
  assert.ok(step.length > 0, `${STEP} must exist`);
});

test('the check runs through lib/coderabbit-final-review.js with the ENVOY_ROOT guard', () => {
  assert.ok(step.includes('node "$ENVOY_ROOT/lib/coderabbit-final-review.js" check "$PR_NUMBER"'));
  assert.ok(step.includes('ENVOY_ROOT="<plugin root from SKILL.md>"'));
  assert.ok(step.includes(`case "$ENVOY_ROOT" in '<'*|*'$'*|/..*)`));
});

test('a significant change asks for a FULL review, never a plain incremental one', () => {
  assert.ok(step.includes('@coderabbitai full review'));
  assert.ok(!/body[^\n]*@coderabbitai review\b/.test(step),
    'only `@coderabbitai full review` may be posted here (an incremental review re-reads main\'s merged files)');
});

test('the request time comes from GitHub (the posted comment), not the local clock', () => {
  assert.ok(/gh api [^\n]*issues\/\$PR_NUMBER\/comments[^\n]*full review[^\n]*--jq '\.created_at'/.test(step));
});

test('the round is recorded in state.json and never asked for twice', () => {
  assert.ok(step.includes('.finalReview'), 'state.json carries finalReview');
  assert.ok(/requestedAt/.test(step));
  assert.ok(/never ask(?:s|ed)? (?:for it )?again/i.test(flat), 'must say a requested round is never asked for again');
});

test('the review is confirmed with reviewed --since <requestedAt> and the retrigger count', () => {
  assert.ok(step.includes('node "$ENVOY_ROOT/lib/coderabbit-final-review.js" reviewed "$PR_NUMBER" --since "$SINCE" --retrigger-count "$RETRIGGER_COUNT"'));
});

test('every confirm action is handled, and a limited or missing review is never clean', () => {
  for (const action of ['none', 'pending', 'expired', 'wait', 'retrigger', 'capped', 'handoff']) {
    assert.ok(step.includes(`\`${action}\``), `action ${action} must be handled`);
  }
  assert.ok(/never (?:call|count|report)[^.]*clean/i.test(flat), 'a review that did not happen is never reported as clean');
});

test('the wait is one background pr-poll call, no sleep', () => {
  assert.ok(step.includes('node "$ENVOY_ROOT/lib/pr-poll.js" "$PR_NUMBER" --target coderabbit'));
  assert.ok(/run_in_background: true/.test(step));
  assert.ok(!/sleep/i.test(step));
});

test('the findings go through one more remediation cycle, test-first, outside the 3-cycle cap', () => {
  assert.ok(/Step 3c/.test(step) && /test-driven-development|test first|test-first/i.test(flat));
  assert.ok(/not count(?:ed)? toward the 3-cycle cap/i.test(flat));
});

test('a change that is not significant is reported with its numbers', () => {
  assert.ok(/ownChangedLines/.test(step) && /Step 11/.test(step));
});

section('wiring: SKILL.md, Step 8, the full-suite step, the report, the schema');

test('SKILL.md lists Step 8b in the checklist and the process table', () => {
  const skill = read('skills/finalize/SKILL.md');
  assert.ok(/- \[ \] Step 8b:[^[]*steps\/final-review\.md/.test(skill), 'checklist item');
  assert.ok(/\| 8b \| `steps\/final-review\.md` \|/.test(skill), 'process table row');
});

test('Step 8 runs Step 8b before the full-suite last step', () => {
  const md = read('skills/finalize/steps/coderabbit.md');
  const i8b = md.indexOf('steps/final-review.md');
  const iFull = md.indexOf('**Last step before merge:**');
  assert.ok(i8b > 0 && iFull > 0 && i8b < iFull, 'Step 8b must come before the full-suite last step');
});

test('the full-suite last step waits for Step 8b', () => {
  assert.ok(/Step 8b/.test(read('skills/finalize/steps/ci.md')));
});

test('the Step 11 report has a CodeRabbit final review row', () => {
  assert.ok(/\| CodeRabbit final review \|/.test(read('skills/finalize/steps/verify.md')));
});

test('the finalize-state schema describes finalReview', () => {
  const schema = JSON.parse(read('lib/schemas/finalize-state.json'));
  const fr = schema.properties.finalReview;
  assert.ok(fr && fr.type === 'object');
  assert.deepStrictEqual(fr.properties.status.enum, ['not-needed', 'requested', 'reviewed', 'not-performed']);
});

test('a state.json with a finalReview validates', () => {
  const { validate } = require(path.join(ROOT, 'lib', 'validate-schema.js'));
  const result = validate('finalize-state', {
    $schemaVersion: '1', issueNumber: 1, branch: 'b', prNumber: 2,
    finalReview: { status: 'requested', requestedAt: '2026-12-15T10:00:00Z', significant: true, ownChangedLines: 200, reason: 'x' },
  });
  assert.deepStrictEqual(result.errors, []);
});

section('docs');

test('the wiki and README document the CLAUDE.md section and its knobs', () => {
  for (const rel of ['docs/wiki/Workflow.md', 'README.md']) {
    const text = read(rel);
    assert.ok(text.includes('## CodeRabbit Final Review'), `${rel} names the section`);
    for (const knob of ['lines:', 'new-files:', 'stack-sensitive-paths:']) assert.ok(text.includes(knob), `${rel} documents ${knob}`);
  }
});

test('CLAUDE.md lists the lib with the review and shipping libs', () => {
  assert.ok(/`lib\/coderabbit-final-review\.js` —/.test(read('CLAUDE.md')));
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
