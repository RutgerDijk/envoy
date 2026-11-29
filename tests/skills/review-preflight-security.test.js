#!/usr/bin/env node
// ABOUTME: Tests that review preflight prints securitySensitive under ### Security from the changed paths and stack Sensitive Paths globs.
// ABOUTME: Runs preflight in temp git repos with fixture diffs and checks .envoy/active-skill.json carries the same flag (#100 task-9).

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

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
const PREFLIGHT = path.join(REPO_ROOT, 'skills', 'review', 'preflight.js');
const { validate } = require(path.join(REPO_ROOT, 'lib', 'validate-schema'));

const tmpRoots = [];
function makeTmpDir(prefix = 'review-security-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function git(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}

function commitAll(dir, msg) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function writeHandoff(dir, baseSha, headSha) {
  writeFile(dir, '.envoy/pickup/handoff-to-review.json', JSON.stringify({
    $schemaVersion: '1',
    issueNumber: 42,
    branch: 'feature/42-x',
    baseSha,
    headSha,
    tasksCompleted: [{ id: 'task-1', commitSha: headSha }],
    stackProfiles: [],
    producedAt: '2026-04-23T00:00:00Z',
  }));
}

function runPreflight(cwd, repoRoot = REPO_ROOT) {
  const home = makeTmpDir('review-security-home-');
  const env = { ...process.env, ENVOY_REPO_ROOT: repoRoot, HOME: home, USERPROFILE: home };
  delete env.ENVOY_HOOK_PROFILE;
  let out;
  try {
    out = execFileSync('node', [PREFLIGHT], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    out = (err.stdout || '') + (err.stderr || '');
  }
  const status = (out.match(/## STATUS: (\w+)/) || [])[1];
  return { status, out };
}

function securityFlag(out) {
  // The flag line is exact: nothing after the value (task-12 parses it).
  const m = out.match(/### Security\n\n?securitySensitive: (true|false)$/m);
  return m ? m[1] === 'true' : null;
}

function activeSkill(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, '.envoy', 'active-skill.json'), 'utf8'));
}

// Base repo: a React app with an untouched controller and README, so
// repo-level stack detection sees react + typescript.
function fixture(changes, { deletes = [], renames = [] } = {}) {
  const dir = makeTmpDir();
  git(dir, ['init', '-q']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFile(dir, '.gitignore', '.envoy/\n');
  writeFile(dir, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '18.3.1' } }));
  writeFile(dir, 'tsconfig.json', '{}\n');
  writeFile(dir, 'src/components/Button.tsx', 'export const Button = () => null;\n');
  writeFile(dir, 'src/auth/legacy.ts', 'export const legacy = 1;\n');
  writeFile(dir, 'README.md', '# app\n');
  const baseSha = commitAll(dir, 'base');
  for (const [rel, content] of Object.entries(changes)) writeFile(dir, rel, content);
  for (const rel of deletes) fs.rmSync(path.join(dir, rel));
  for (const [from, to] of renames) {
    fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
    git(dir, ['mv', from, to]);
  }
  const headSha = commitAll(dir, 'change');
  writeHandoff(dir, baseSha, headSha);
  return dir;
}

function expectFlag(dir, expected) {
  const { status, out } = runPreflight(dir);
  assert.strictEqual(status, 'ok', out);
  assert.strictEqual(securityFlag(out), expected, `expected securitySensitive: ${expected}\n${out}`);
  const active = activeSkill(dir);
  assert.strictEqual(active.securitySensitive, expected, 'active-skill.json flag must match the printed line');
  assert.ok('frontendDetected' in active, 'frontendDetected must still be written');
  const v = validate('active-skill', active);
  assert.ok(v.valid, `active-skill.json must validate: ${(v.errors || []).join('; ')}`);
}

test('diff touching only a React component -> securitySensitive: false', () => {
  expectFlag(fixture({ 'src/components/Button.tsx': 'export const Button = () => 1;\n' }), false);
});

test('diff touching a controller -> securitySensitive: true', () => {
  expectFlag(fixture({ 'src/Controllers/UserController.cs': 'public class UserController {}\n' }), true);
});

test('diff touching an auth file -> securitySensitive: true', () => {
  expectFlag(fixture({ 'src/auth/session.ts': 'export const s = 1;\n' }), true);
});

test('diff touching .env -> securitySensitive: true', () => {
  expectFlag(fixture({ '.env': 'API_URL=http://localhost\n' }), true);
});

test('diff that only deletes an auth file -> securitySensitive: true', () => {
  expectFlag(fixture({}, { deletes: ['src/auth/legacy.ts'] }), true);
});

test('degraded path still prints ### Security, failing closed when the diff cannot be read', () => {
  const dir = fixture({ 'README.md': '# app 2\n' });
  const handoffPath = path.join(dir, '.envoy', 'pickup', 'handoff-to-review.json');
  const h = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
  h.headSha = 'deadbeefdeadbeef';
  fs.writeFileSync(handoffPath, JSON.stringify(h));
  const { status, out } = runPreflight(dir);
  assert.strictEqual(status, 'degraded', out);
  assert.strictEqual(securityFlag(out), true, `expected fail-closed securitySensitive: true\n${out}`);
  assert.ok(/### Security\n\n?securitySensitive: true\n.*could not be computed/.test(out), `expected a one-line reason on the next line\n${out}`);
  assert.strictEqual(activeSkill(dir).securitySensitive, true);
});

test('diff that renames an auth file out of auth/ -> securitySensitive: true', () => {
  expectFlag(fixture({}, { renames: [['src/auth/legacy.ts', 'src/lib/legacy.ts']] }), true);
});

// A plugin copy whose stacks/ directory is empty: no globs load at all,
// which can only be a load failure (security is always a candidate), so
// the flag fails closed instead of reading false.
test('no Sensitive Paths globs can be loaded -> fail closed with securitySensitive: true', () => {
  const pluginCopy = makeTmpDir('review-security-plugin-');
  fs.cpSync(path.join(REPO_ROOT, 'lib'), path.join(pluginCopy, 'lib'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'skills', 'review'), path.join(pluginCopy, 'skills', 'review'), { recursive: true });
  fs.mkdirSync(path.join(pluginCopy, 'stacks'));
  const dir = fixture({ 'src/components/Button.tsx': 'export const Button = () => 2;\n' });
  const { status, out } = runPreflight(dir, pluginCopy);
  assert.strictEqual(status, 'ok', out);
  assert.strictEqual(securityFlag(out), true, `expected fail-closed securitySensitive: true\n${out}`);
  assert.strictEqual(activeSkill(dir).securitySensitive, true);
});

for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
