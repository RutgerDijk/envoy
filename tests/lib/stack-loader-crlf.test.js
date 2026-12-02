#!/usr/bin/env node
// ABOUTME: Tests that lib/stack-loader.js reads CRLF stack profiles the same as LF ones (#100 code-review).
// ABOUTME: Copies every real profile to a tmp dir with CRLF line ends and compares sections, globs and one-way rules.

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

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
const STACKS_DIR = path.join(REPO_ROOT, 'stacks');
const {
  loadStackSection,
  sensitivePathGlobs,
  oneWayRules,
  profileGlobWarnings,
} = require(path.join(REPO_ROOT, 'lib', 'stack-loader'));

const crlfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-crlf-'));
process.on('exit', () => fs.rmSync(crlfDir, { recursive: true, force: true }));

const stacks = fs.readdirSync(STACKS_DIR).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)).sort();
for (const s of stacks) {
  const lf = fs.readFileSync(path.join(STACKS_DIR, `${s}.md`), 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(path.join(crlfDir, `${s}.md`), lf.replace(/\n/g, '\r\n'));
}

const SECTIONS = ['Common Mistakes', 'Review Checklist', 'Best Practices', 'Sensitive Paths', 'One-Way Changes'];

process.stdout.write('\n\x1b[1mstack-loader: CRLF profiles\x1b[0m\n');

test('the fixture really is CRLF', () => {
  const sample = fs.readFileSync(path.join(crlfDir, 'entity-framework.md'), 'utf8');
  assert.ok(sample.includes('\r\n') && !/[^\r]\n/.test(sample));
});

test('sensitivePathGlobs: CRLF copies give the same globs as the LF originals', () => {
  for (const s of stacks) {
    const want = sensitivePathGlobs([s], STACKS_DIR);
    assert.deepStrictEqual(sensitivePathGlobs([s], crlfDir), want, s);
  }
  assert.ok(sensitivePathGlobs(stacks, STACKS_DIR).length > 0, 'expected some sensitive globs in the real profiles');
});

test('oneWayRules: CRLF copies give the same globs and reasons (no trailing \\r)', () => {
  for (const s of stacks) {
    const got = oneWayRules([s], crlfDir);
    assert.deepStrictEqual(got, oneWayRules([s], STACKS_DIR), s);
    for (const r of got) assert.ok(!/\r/.test(r.glob + r.reason), `${s}: ${JSON.stringify(r)}`);
  }
  assert.ok(oneWayRules(stacks, STACKS_DIR).length > 0, 'expected some one-way rules in the real profiles');
});

test('loadStackSection: every section reads the same from a CRLF copy (line ends aside)', () => {
  let found = 0;
  for (const s of stacks) {
    for (const section of SECTIONS) {
      const want = loadStackSection(s, section, STACKS_DIR);
      const got = loadStackSection(s, section, crlfDir);
      if (want !== null) found++;
      const lf = (v) => (v === null ? null : v.replace(/\r\n/g, '\n'));
      assert.strictEqual(lf(got), lf(want), `${s}: ${section}`);
    }
  }
  assert.ok(found > 0);
});

test('profileGlobWarnings: same warnings for CRLF copies', () => {
  assert.deepStrictEqual(profileGlobWarnings(crlfDir), profileGlobWarnings(STACKS_DIR));
});

process.stdout.write(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
