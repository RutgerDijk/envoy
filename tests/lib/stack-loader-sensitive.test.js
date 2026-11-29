#!/usr/bin/env node
// ABOUTME: Tests the Sensitive Paths section of stack profiles: loadStackSection, sensitivePathGlobs and matchesSensitivePath.
// ABOUTME: Also checks that each of the ten listed stack profiles carries a non-empty bullet list of globs (#100 task-9).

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

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-sensitive-'));
fs.writeFileSync(path.join(fixtureDir, 'alpha.md'), [
  '# Alpha',
  '',
  '## Best Practices',
  '',
  '- be nice',
  '',
  '## Sensitive Paths',
  '',
  '- `**/auth/**`',
  '- **/*.env',
  '- `**/Controllers/**`',
  '',
  '## Resources',
  '',
  '- https://example.com',
  '',
].join('\n'));
fs.writeFileSync(path.join(fixtureDir, 'beta.md'), [
  '# Beta',
  '',
  '## Sensitive Paths',
  '',
  '- `**/auth/**`',
  '- `scripts/**`',
  '',
].join('\n'));
fs.writeFileSync(path.join(fixtureDir, 'gamma.md'), '# Gamma\n\n## Best Practices\n\n- no sensitive section here\n');

test('exports sensitivePathGlobs and matchesSensitivePath', () => {
  assert.strictEqual(typeof stackLoader.sensitivePathGlobs, 'function');
  assert.strictEqual(typeof stackLoader.matchesSensitivePath, 'function');
});

test("loadStackSection(name, 'Sensitive Paths') returns the section body only", () => {
  const s = stackLoader.loadStackSection('alpha', 'Sensitive Paths', fixtureDir);
  assert.ok(s, 'expected a section');
  assert.ok(s.includes('**/auth/**'), s);
  assert.ok(!s.includes('example.com'), `section must stop at the next ## heading\n${s}`);
});

test('sensitivePathGlobs merges, strips backticks and dedupes', () => {
  const globs = stackLoader.sensitivePathGlobs(['alpha', 'beta'], fixtureDir);
  assert.deepStrictEqual(globs, ['**/auth/**', '**/*.env', '**/Controllers/**', 'scripts/**']);
});

test('sensitivePathGlobs returns no globs for a stack without the section, and no throw', () => {
  assert.deepStrictEqual(stackLoader.sensitivePathGlobs(['gamma'], fixtureDir), []);
  assert.deepStrictEqual(stackLoader.sensitivePathGlobs(['gamma', 'beta'], fixtureDir), ['**/auth/**', 'scripts/**']);
});

test('sensitivePathGlobs ignores unknown stacks and non-array input', () => {
  assert.deepStrictEqual(stackLoader.sensitivePathGlobs(['does-not-exist'], fixtureDir), []);
  assert.deepStrictEqual(stackLoader.sensitivePathGlobs(undefined, fixtureDir), []);
});

test('sensitivePathGlobs defaults to the repo stacks/ directory', () => {
  const globs = stackLoader.sensitivePathGlobs(['security']);
  assert.ok(globs.length > 0, 'security profile must yield globs');
});

const m = (file, glob) => stackLoader.matchesSensitivePath(file, [glob]);

test('matcher: **/ matches zero or more directories', () => {
  assert.strictEqual(m('auth/login.ts', '**/auth/**'), true);
  assert.strictEqual(m('src/auth/session.ts', '**/auth/**'), true);
  assert.strictEqual(m('a/b/c/auth/x/y.ts', '**/auth/**'), true);
  assert.strictEqual(m('.env', '**/.env'), true);
  assert.strictEqual(m('apps/web/.env', '**/.env'), true);
});

test('matcher: * stays within one path segment', () => {
  assert.strictEqual(m('deploy.sh', '*.sh'), true);
  assert.strictEqual(m('scripts/deploy.sh', '*.sh'), false);
  assert.strictEqual(m('src/a.ts', 'src/*'), true);
  assert.strictEqual(m('src/a/b.ts', 'src/*'), false);
});

test('matcher: ? matches one non-slash character', () => {
  assert.strictEqual(m('a1.sql', 'a?.sql'), true);
  assert.strictEqual(m('a/.sql', 'a?.sql'), false);
});

test('matcher: segment names do not match partial directory names', () => {
  assert.strictEqual(m('src/author/x.ts', '**/auth/**'), false);
});

test('matcher: case-insensitive, and backslash paths are normalised', () => {
  assert.strictEqual(m('src/Controllers/UserController.cs', '**/controllers/**'), true);
  assert.strictEqual(m('src\\Auth\\Login.cs', '**/auth/**'), true);
});

test('matcher: regex metacharacters in globs are literal', () => {
  assert.strictEqual(m('appsettings.json', 'appsettings.json'), true);
  assert.strictEqual(m('appsettingsXjson', 'appsettings.json'), false);
});

test('matcher: empty or missing globs never match', () => {
  assert.strictEqual(stackLoader.matchesSensitivePath('src/auth/x.ts', []), false);
  assert.strictEqual(stackLoader.matchesSensitivePath('src/auth/x.ts', undefined), false);
});

const LISTED = [
  'dotnet', 'react', 'typescript', 'jwt-oauth', 'api-patterns',
  'security', 'entity-framework', 'postgresql', 'docker-compose', 'github-actions',
];

for (const name of LISTED) {
  test(`stacks/${name}.md has a non-empty ## Sensitive Paths section of bullet globs`, () => {
    const body = stackLoader.loadStackSection(name, 'Sensitive Paths', STACKS_DIR);
    assert.ok(body, `stacks/${name}.md has no ## Sensitive Paths section`);
    const bullets = body.split('\n').filter((l) => /^\s*-\s+\S/.test(l));
    assert.ok(bullets.length > 0, `stacks/${name}.md Sensitive Paths has no bullets`);
    assert.ok(stackLoader.sensitivePathGlobs([name], STACKS_DIR).length === bullets.length,
      `every bullet in stacks/${name}.md must be one glob`);
  });
}

// The union the review preflight uses for a React-only diff: an ordinary
// component must not trip any glob.
test('an ordinary React component matches no glob of react, typescript or security', () => {
  const globs = stackLoader.sensitivePathGlobs(['react', 'typescript', 'security'], STACKS_DIR);
  for (const f of ['src/components/Button.tsx', 'src/components/ui/Card.tsx', 'src/pages/Home.tsx']) {
    assert.strictEqual(stackLoader.matchesSensitivePath(f, globs), false, `${f} must not be sensitive`);
  }
});

// A full-stack TS repo (react + typescript + api-patterns + jwt-oauth +
// security): ordinary routes, config, design tokens and data hooks are not
// security-sensitive, so the flag does not fire on every frontend diff.
test('ordinary routes, config, design tokens and data hooks match no glob of the union set', () => {
  const globs = stackLoader.sensitivePathGlobs(['react', 'typescript', 'api-patterns', 'jwt-oauth', 'security'], STACKS_DIR);
  for (const f of ['src/routes/Home.tsx', 'src/config/theme.ts', 'src/styles/design-tokens.ts', 'src/api/useTodos.ts', 'src/hooks/useTodos.ts']) {
    assert.strictEqual(stackLoader.matchesSensitivePath(f, globs), false, `${f} must not be sensitive`);
  }
});

test('controller, auth file and .env are sensitive under their stacks', () => {
  const dotnet = stackLoader.sensitivePathGlobs(['dotnet', 'api-patterns', 'security'], STACKS_DIR);
  assert.strictEqual(stackLoader.matchesSensitivePath('src/Controllers/UserController.cs', dotnet), true);
  const ts = stackLoader.sensitivePathGlobs(['typescript', 'security'], STACKS_DIR);
  assert.strictEqual(stackLoader.matchesSensitivePath('src/auth/session.ts', ts), true);
  const sec = stackLoader.sensitivePathGlobs(['security'], STACKS_DIR);
  assert.strictEqual(stackLoader.matchesSensitivePath('.env', sec), true);
  assert.strictEqual(stackLoader.matchesSensitivePath('.env.production', sec), true);
  assert.strictEqual(stackLoader.matchesSensitivePath('hooks/pre-commit.sh', sec), true);
});

try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch (_) {}

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
