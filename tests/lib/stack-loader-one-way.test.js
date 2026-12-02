#!/usr/bin/env node
// ABOUTME: Tests the One-Way Changes section of stack profiles: loadStackSection and oneWayRules.
// ABOUTME: Also checks that each of the six listed stack profiles carries one-way bullets with a glob and a reason (#100 task-21).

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
const stackLoader = require(path.join(REPO_ROOT, 'lib', 'stack-loader'));

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-one-way-'));
fs.writeFileSync(path.join(fixtureDir, 'alpha.md'), [
  '# Alpha',
  '',
  '## Best Practices',
  '',
  '- be nice',
  '',
  '## One-Way Changes',
  '',
  'Intro prose is ignored.',
  '',
  '- `**/Migrations/**` — schema migration, needs a down-migration to undo',
  '- `**/keys/*.pem`: signing key format',
  '- `**/a/**/b/**/c/**` — refused, too many double stars',
  '- `deploy/**`',
  '',
  '## Resources',
  '',
  '- https://example.com',
  '',
].join('\n'));
fs.writeFileSync(path.join(fixtureDir, 'beta.md'), [
  '# Beta',
  '',
  '## One-Way Changes',
  '',
  '- `**/Migrations/**` — schema migration, needs a down-migration to undo',
  '- `**/*.sql` - schema DDL',
  '',
].join('\n'));
fs.writeFileSync(path.join(fixtureDir, 'gamma.md'), '# Gamma\n\n## Best Practices\n\n- no one-way section\n');

test('exports oneWayRules', () => {
  assert.strictEqual(typeof stackLoader.oneWayRules, 'function');
});

test("loadStackSection returns the 'One-Way Changes' section body", () => {
  const body = stackLoader.loadStackSection('alpha', 'One-Way Changes', fixtureDir);
  assert.ok(body, 'section returned');
  assert.ok(body.includes('**/Migrations/**'), body);
  assert.ok(!body.includes('https://example.com'), 'stops at the next ## heading');
});

test("loadStackSection returns null when a profile has no 'One-Way Changes' section", () => {
  assert.strictEqual(stackLoader.loadStackSection('gamma', 'One-Way Changes', fixtureDir), null);
});

test('existing sections still load (no change to existing extractors)', () => {
  assert.strictEqual(stackLoader.loadStackSection('alpha', 'Best Practices', fixtureDir), '- be nice');
});

test('oneWayRules returns {glob, reason, stack} per bullet, separator stripped', () => {
  const rules = stackLoader.oneWayRules(['alpha'], fixtureDir);
  assert.deepStrictEqual(rules[0], {
    glob: '**/Migrations/**',
    reason: 'schema migration, needs a down-migration to undo',
    stack: 'alpha',
  });
  assert.deepStrictEqual(rules[1], { glob: '**/keys/*.pem', reason: 'signing key format', stack: 'alpha' });
});

test('oneWayRules skips a refused glob (more than two **)', () => {
  const rules = stackLoader.oneWayRules(['alpha'], fixtureDir);
  assert.ok(!rules.some((r) => r.glob.includes('/c/')), JSON.stringify(rules));
});

test('oneWayRules gives a bullet without a reason a generic reason', () => {
  const rules = stackLoader.oneWayRules(['alpha'], fixtureDir);
  const deploy = rules.find((r) => r.glob === 'deploy/**');
  assert.ok(deploy, JSON.stringify(rules));
  assert.ok(deploy.reason.length > 0, 'reason not empty');
});

test('oneWayRules merges stacks and drops a duplicate glob+reason', () => {
  const rules = stackLoader.oneWayRules(['alpha', 'beta', 'gamma', 'missing'], fixtureDir);
  assert.strictEqual(rules.filter((r) => r.glob === '**/Migrations/**').length, 1);
  assert.ok(rules.some((r) => r.glob === '**/*.sql' && r.reason === 'schema DDL' && r.stack === 'beta'));
});

test('oneWayRules tolerates a non-array argument', () => {
  assert.deepStrictEqual(stackLoader.oneWayRules(undefined, fixtureDir), []);
});

test('oneWayRules globs match with matchesSensitivePath semantics', () => {
  const rules = stackLoader.oneWayRules(['alpha'], fixtureDir);
  assert.ok(stackLoader.matchesSensitivePath('src/Data/migrations/001_init.cs', [rules[0].glob]), 'case-insensitive');
  assert.ok(!stackLoader.matchesSensitivePath('src/Data/Migrator.cs', [rules[0].glob]));
});

const SIX = {
  'entity-framework': 'src/Data/Migrations/20260101_Init.cs',
  postgresql: 'db/migrations/001_init.sql',
  'jwt-oauth': 'config/keys/signing.pem',
  'docker-compose': 'deploy/docker-compose.prod.yml',
  'github-actions': '.github/workflows/release.yml',
  openapi: 'api/openapi.yaml',
};

/** Paths that are NOT one-way: tests, docs, plain queries, a dev compose file, CI. */
const NOT_ONE_WAY = {
  postgresql: ['db/queries/report.sql', 'db/schema.sql', 'docs/db.md'],
  'jwt-oauth': ['src/Auth/JwtServiceTests.cs', 'docs/jwt.md', 'src/Auth/ClaimsMapperTests.cs', 'src/Auth/JwtTokenService.cs'],
  'docker-compose': ['docker-compose.yml', 'docker-compose.override.yml'],
  'github-actions': ['.github/workflows/ci.yml'],
};

for (const [stack, paths] of Object.entries(NOT_ONE_WAY)) {
  test(`stacks/${stack}.md one-way globs do not hit ${paths.join(', ')}`, () => {
    const globs = stackLoader.oneWayRules([stack]).map((r) => r.glob);
    for (const p of paths) assert.ok(!stackLoader.matchesSensitivePath(p, globs), `${stack}: ${p} matched`);
  });
}

test('postgresql one-way rules are migrations only', () => {
  for (const r of stackLoader.oneWayRules(['postgresql'])) assert.ok(/migrations/i.test(r.glob), r.glob);
});

test('github-actions one-way reasons name what the workflow publishes and what a revert cannot undo', () => {
  for (const r of stackLoader.oneWayRules(['github-actions'])) {
    assert.ok(/publish|deploy|release|tag/i.test(r.reason), `names the outward action: ${r.reason}`);
    assert.ok(/revert/i.test(r.reason), `says what a revert does not undo: ${r.reason}`);
  }
});

for (const [stack, sample] of Object.entries(SIX)) {
  test(`stacks/${stack}.md has a One-Way Changes section with glob + reason bullets`, () => {
    const body = stackLoader.loadStackSection(stack, 'One-Way Changes', STACKS_DIR);
    assert.ok(body, `stacks/${stack}.md: missing ## One-Way Changes`);
    const rules = stackLoader.oneWayRules([stack]);
    assert.ok(rules.length > 0, `${stack}: no rules`);
    for (const r of rules) {
      assert.strictEqual(r.stack, stack);
      assert.ok(r.reason && r.reason !== 'one-way change', `${stack}: ${r.glob} needs a short reason`);
    }
    assert.ok(
      rules.some((r) => stackLoader.matchesSensitivePath(sample, [r.glob])),
      `${stack}: no rule matches the sample ${sample}`
    );
  });

  test(`stacks/${stack}.md keeps Best Practices, Common Mistakes and Review Checklist`, () => {
    for (const s of ['Best Practices', 'Common Mistakes', 'Review Checklist']) {
      assert.ok(stackLoader.loadStackSection(stack, s, STACKS_DIR), `${stack}: ${s}`);
    }
  });
}

fs.rmSync(fixtureDir, { recursive: true, force: true });
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
