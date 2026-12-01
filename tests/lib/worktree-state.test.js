#!/usr/bin/env node
/**
 * Worktree State — Test Suite
 *
 * Run: node tests/lib/worktree-state.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const LIB = path.join(__dirname, '..', '..', 'lib');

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

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ═══════════════════════════════════════════════════════════════════
// Load module
// ═══════════════════════════════════════════════════════════════════

const worktreeState = require(path.join(LIB, 'worktree-state'));

// ═══════════════════════════════════════════════════════════════════
// Exports
// ═══════════════════════════════════════════════════════════════════

section('exports');

test('migrateEnvoyState is exported', () => {
  assert.strictEqual(typeof worktreeState.migrateEnvoyState, 'function');
});

test('assertInWorktree is exported', () => {
  assert.strictEqual(typeof worktreeState.assertInWorktree, 'function');
});

// ═══════════════════════════════════════════════════════════════════
// migrateEnvoyState
// ═══════════════════════════════════════════════════════════════════

section('migrateEnvoyState: move .envoy main → worktree');

test('moves .envoy from main into worktree and removes from main', () => {
  const root = makeTmp('wt-migrate-');
  const mainDir = path.join(root, 'main');
  const worktreeDir = path.join(root, 'wt');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(path.join(mainDir, '.envoy'), { recursive: true });
  fs.writeFileSync(path.join(mainDir, '.envoy', 'state.json'), '{"a":1}');

  worktreeState.migrateEnvoyState(mainDir, worktreeDir);

  assert.ok(!fs.existsSync(path.join(mainDir, '.envoy')), 'main/.envoy should be gone');
  assert.ok(fs.existsSync(path.join(worktreeDir, '.envoy')), 'worktree/.envoy should exist');
  assert.strictEqual(
    fs.readFileSync(path.join(worktreeDir, '.envoy', 'state.json'), 'utf8'),
    '{"a":1}',
    'contents should be preserved'
  );
  cleanup(root);
});

test('no-op when main has no .envoy (does not throw)', () => {
  const root = makeTmp('wt-migrate-');
  const mainDir = path.join(root, 'main');
  const worktreeDir = path.join(root, 'wt');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });

  assert.doesNotThrow(() => worktreeState.migrateEnvoyState(mainDir, worktreeDir));
  assert.ok(!fs.existsSync(path.join(worktreeDir, '.envoy')), 'no .envoy created');
  cleanup(root);
});

test('replaces pre-existing worktree/.envoy without crashing', () => {
  const root = makeTmp('wt-migrate-');
  const mainDir = path.join(root, 'main');
  const worktreeDir = path.join(root, 'wt');
  fs.mkdirSync(path.join(mainDir, '.envoy'), { recursive: true });
  fs.writeFileSync(path.join(mainDir, '.envoy', 'state.json'), '{"fresh":true}');
  fs.mkdirSync(path.join(worktreeDir, '.envoy'), { recursive: true });
  fs.writeFileSync(path.join(worktreeDir, '.envoy', 'stale.json'), '{"stale":true}');

  worktreeState.migrateEnvoyState(mainDir, worktreeDir);

  assert.ok(!fs.existsSync(path.join(mainDir, '.envoy')), 'main/.envoy should be gone');
  assert.ok(
    fs.existsSync(path.join(worktreeDir, '.envoy', 'state.json')),
    'migrated state.json should be present'
  );
  assert.ok(
    !fs.existsSync(path.join(worktreeDir, '.envoy', 'stale.json')),
    'stale target file should be replaced'
  );
  cleanup(root);
});

test('falls back to copy+delete when rename fails cross-device (EXDEV)', () => {
  const root = makeTmp('wt-migrate-');
  const mainDir = path.join(root, 'main');
  const worktreeDir = path.join(root, 'wt');
  fs.mkdirSync(path.join(mainDir, '.envoy'), { recursive: true });
  fs.writeFileSync(path.join(mainDir, '.envoy', 'state.json'), '{"x":1}');
  fs.mkdirSync(worktreeDir, { recursive: true });

  const realRename = fs.renameSync;
  fs.renameSync = () => {
    const e = new Error('cross-device link not permitted');
    e.code = 'EXDEV';
    throw e;
  };
  try {
    worktreeState.migrateEnvoyState(mainDir, worktreeDir);
  } finally {
    fs.renameSync = realRename;
  }

  assert.ok(!fs.existsSync(path.join(mainDir, '.envoy')), 'main/.envoy removed after EXDEV fallback');
  assert.strictEqual(
    fs.readFileSync(path.join(worktreeDir, '.envoy', 'state.json'), 'utf8'),
    '{"x":1}',
    'contents copied via the EXDEV fallback'
  );
  cleanup(root);
});

// ═══════════════════════════════════════════════════════════════════
// assertInWorktree
// ═══════════════════════════════════════════════════════════════════

section('assertInWorktree: guard cwd against registered worktree');

test('passes when cwd matches a registered worktree', () => {
  const root = makeTmp('wt-guard-');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt, { recursive: true });

  assert.doesNotThrow(() =>
    worktreeState.assertInWorktree(wt, {
      cwd: wt,
      listWorktrees: () => [wt],
    })
  );
  cleanup(root);
});

test('throws when cwd is not the expected worktree', () => {
  const root = makeTmp('wt-guard-');
  const wt = path.join(root, 'wt');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });

  assert.throws(
    () =>
      worktreeState.assertInWorktree(wt, {
        cwd: elsewhere,
        listWorktrees: () => [wt],
      }),
    /worktree/i
  );
  cleanup(root);
});

test('throws when expected path is not a registered worktree', () => {
  const root = makeTmp('wt-guard-');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt, { recursive: true });

  assert.throws(
    () =>
      worktreeState.assertInWorktree(wt, {
        cwd: wt,
        listWorktrees: () => [], // not registered
      }),
    /worktree/i
  );
  cleanup(root);
});

test('resolves a symlinked cwd against the real registered path (macOS /tmp pitfall)', () => {
  const root = makeTmp('wt-guard-');
  const real = path.join(root, 'real-wt');
  fs.mkdirSync(real, { recursive: true });
  const link = path.join(root, 'link-wt');
  fs.symlinkSync(real, link);

  // cwd + expected given via the symlink, registered via the real path — realpath
  // resolution must make them compare equal so a legit worktree does not false-abort.
  assert.doesNotThrow(() =>
    worktreeState.assertInWorktree(link, {
      cwd: link,
      listWorktrees: () => [real],
    })
  );
  cleanup(root);
});

// ═══════════════════════════════════════════════════════════════════
// uncommittedChanges / assertRemovable / CLI (temporary git repos)
// ═══════════════════════════════════════════════════════════════════

const { execFileSync, spawnSync } = require('child_process');
const CLI = path.join(LIB, 'worktree-state.js');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
}

/** Temp repo with one commit and a worktree at <repo>/.worktrees/feat. */
function makeRepoWithWorktree() {
  const root = makeTmp('wt-remove-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'staged.txt'), 'one\n');
  git(repo, ['add', '--', 'tracked.txt', 'staged.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const wt = path.join(repo, '.worktrees', 'feat');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat', wt]);
  return { root, repo, wt };
}

function makeDirty(wt) {
  fs.writeFileSync(path.join(wt, 'tracked.txt'), 'changed\n');
  fs.writeFileSync(path.join(wt, 'staged.txt'), 'staged change\n');
  git(wt, ['add', '--', 'staged.txt']);
  fs.writeFileSync(path.join(wt, 'new file.txt'), 'untracked\n');
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

section('uncommittedChanges: lists what --force would destroy');

test('uncommittedChanges and assertRemovable are exported', () => {
  assert.strictEqual(typeof worktreeState.uncommittedChanges, 'function');
  assert.strictEqual(typeof worktreeState.assertRemovable, 'function');
});

test('dirty worktree: returns modified, staged and untracked paths', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    makeDirty(wt);
    const changes = worktreeState.uncommittedChanges(wt).sort();
    assert.deepStrictEqual(changes, ['new file.txt', 'staged.txt', 'tracked.txt']);
  } finally {
    cleanup(root);
  }
});

test('clean worktree: returns an empty list', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    assert.deepStrictEqual(worktreeState.uncommittedChanges(wt), []);
  } finally {
    cleanup(root);
  }
});

test('renamed file: reports the new path once (porcelain -z rename pair)', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    git(wt, ['mv', '--', 'tracked.txt', 'moved.txt']);
    assert.deepStrictEqual(worktreeState.uncommittedChanges(wt), ['moved.txt']);
  } finally {
    cleanup(root);
  }
});

test('worktree-side rename (second status column R): reports the new path once', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    fs.writeFileSync(path.join(wt, 'tracked.txt'), 'enough content for rename detection\n');
    git(wt, ['add', '--', 'tracked.txt']);
    git(wt, ['commit', '-q', '-m', 'content']);
    fs.renameSync(path.join(wt, 'tracked.txt'), path.join(wt, 'moved.txt'));
    git(wt, ['add', '-N', '--', 'moved.txt']);
    assert.deepStrictEqual(worktreeState.uncommittedChanges(wt), ['moved.txt']);
  } finally {
    cleanup(root);
  }
});

section('ignoredFiles: git worktree remove deletes ignored files too');

/** Commit a .gitignore in the worktree so later ignored files are real. */
function ignore(wt, lines) {
  fs.writeFileSync(path.join(wt, '.gitignore'), lines.join('\n') + '\n');
  git(wt, ['add', '--', '.gitignore']);
  git(wt, ['commit', '-q', '-m', 'ignore']);
}

/**
 * Re-creatable tool copies: .envoy-tasks/, .envoy-scratchpad.json,
 * node_modules/ at any depth, and .claude/ files byte-identical to the main
 * checkout's (what `cp -r .claude` copied in). .envoy/ is moved, not copied,
 * so it is not made here (#100 code-review).
 */
function makeToolCopies(wt) {
  for (const d of ['.envoy-tasks', 'node_modules/pkg', 'sub/node_modules/pkg']) {
    fs.mkdirSync(path.join(wt, d), { recursive: true });
    fs.writeFileSync(path.join(wt, d, 'f'), 'x');
  }
  fs.writeFileSync(path.join(wt, '.envoy-scratchpad.json'), '{}');
  const main = path.resolve(wt, '..', '..');
  for (const root of [main, wt]) {
    fs.mkdirSync(path.join(root, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), '{"same":true}\n');
    fs.writeFileSync(path.join(root, '.claude', 'agents', 'a.md'), 'same\n');
  }
}

const TOOL_IGNORES = ['.env', '.claude/', '.envoy/', '.envoy-tasks/', '.envoy-scratchpad.json', 'node_modules/'];

test('ignoredFiles is exported', () => {
  assert.strictEqual(typeof worktreeState.ignoredFiles, 'function');
});

test('an ignored .env is listed', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    fs.writeFileSync(path.join(wt, '.env'), 'SECRET=1\n');
    makeToolCopies(wt);
    assert.deepStrictEqual(worktreeState.ignoredFiles(wt), ['.env']);
  } finally {
    cleanup(root);
  }
});

test('a .claude/ file that is not a copy of the main checkout is listed by path (#100 code-review)', () => {
  const { root, repo, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    makeToolCopies(wt);
    // settings.local.json: in the worktree only; settings.json: edited after the copy.
    fs.writeFileSync(path.join(wt, '.claude', 'settings.local.json'), '{"permissions":{}}\n');
    fs.writeFileSync(path.join(wt, '.claude', 'agents', 'a.md'), 'edited in the worktree\n');
    assert.ok(fs.existsSync(path.join(repo, '.claude', 'agents', 'a.md')));
    assert.deepStrictEqual(
      worktreeState.ignoredFiles(wt).sort(),
      ['.claude/agents/a.md', '.claude/settings.local.json']
    );
  } finally {
    cleanup(root);
  }
});

test('files under .envoy/ are listed by path (moved there, never copied) (#100 code-review)', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    makeToolCopies(wt);
    fs.mkdirSync(path.join(wt, '.envoy', 'review'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.envoy', 'review', 'findings.json'), '{}\n');
    assert.deepStrictEqual(worktreeState.ignoredFiles(wt), ['.envoy/review/findings.json']);
  } finally {
    cleanup(root);
  }
});

test('the CLI prints a non-copy .claude/settings.local.json as an ignored: line (#100 code-review)', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    makeToolCopies(wt);
    fs.writeFileSync(path.join(wt, '.claude', 'settings.local.json'), '{}\n');
    const r = runCli(['changes', wt]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(r.stdout.split('\n').filter(Boolean), ['ignored: .claude/settings.local.json']);
  } finally {
    cleanup(root);
  }
});

test('only re-creatable tool copies ignored (.claude/ copies, .envoy-tasks/, scratchpad, node_modules/) -> empty', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    makeToolCopies(wt);
    assert.deepStrictEqual(worktreeState.ignoredFiles(wt), []);
  } finally {
    cleanup(root);
  }
});

section('assertRemovable: only worktrees under <repo>/.worktrees/');

test('passes for a registered worktree under .worktrees/', () => {
  const { root, repo, wt } = makeRepoWithWorktree();
  try {
    assert.doesNotThrow(() => worktreeState.assertRemovable(repo, wt));
  } finally {
    cleanup(root);
  }
});

test('throws for a worktree outside .worktrees/', () => {
  const { root, repo } = makeRepoWithWorktree();
  try {
    const outside = path.join(root, 'outside-wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'out', outside]);
    assert.throws(() => worktreeState.assertRemovable(repo, outside), /\.worktrees/);
  } finally {
    cleanup(root);
  }
});

test('throws for a .. escape out of .worktrees/', () => {
  const { root, repo } = makeRepoWithWorktree();
  try {
    const escape = path.join(repo, '.worktrees', '..', '..', 'elsewhere');
    assert.throws(() => worktreeState.assertRemovable(repo, escape), /\.worktrees/);
  } finally {
    cleanup(root);
  }
});

test('throws for the .worktrees/ directory itself and for the repo root', () => {
  const { root, repo } = makeRepoWithWorktree();
  try {
    assert.throws(() => worktreeState.assertRemovable(repo, path.join(repo, '.worktrees')), /\.worktrees/);
    assert.throws(() => worktreeState.assertRemovable(repo, repo), /\.worktrees/);
  } finally {
    cleanup(root);
  }
});

test('throws for a directory under .worktrees/ that is not a registered worktree', () => {
  const { root, repo } = makeRepoWithWorktree();
  try {
    const stray = path.join(repo, '.worktrees', 'stray');
    fs.mkdirSync(stray, { recursive: true });
    assert.throws(() => worktreeState.assertRemovable(repo, stray), /registered/);
  } finally {
    cleanup(root);
  }
});

test('passes when the worktree is given through a symlinked path (macOS /tmp pitfall)', () => {
  const { root, repo, wt } = makeRepoWithWorktree();
  try {
    const link = path.join(root, 'repo-link');
    fs.symlinkSync(repo, link);
    assert.doesNotThrow(() =>
      worktreeState.assertRemovable(link, path.join(link, '.worktrees', 'feat'))
    );
    assert.doesNotThrow(() => worktreeState.assertRemovable(repo, wt));
  } finally {
    cleanup(root);
  }
});

section('CLI: changes <path> / removable <repoRoot> <path>');

test('changes on a dirty worktree prints one path per line and exits 0', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    makeDirty(wt);
    const r = runCli(['changes', wt]);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n').filter(Boolean).sort();
    assert.deepStrictEqual(lines, ['new file.txt', 'staged.txt', 'tracked.txt']);
  } finally {
    cleanup(root);
  }
});

test('changes on a clean worktree prints nothing and exits 0', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    const r = runCli(['changes', wt]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
  } finally {
    cleanup(root);
  }
});

test('removable exits 0 for a worktree under .worktrees/', () => {
  const { root, repo, wt } = makeRepoWithWorktree();
  try {
    const r = runCli(['removable', repo, wt]);
    assert.strictEqual(r.status, 0, r.stderr);
  } finally {
    cleanup(root);
  }
});

test('removable exits 1 with the reason for a path outside .worktrees/ and suggests no removal', () => {
  const { root, repo } = makeRepoWithWorktree();
  try {
    const outside = path.join(root, 'outside-wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'out', outside]);
    const r = runCli(['removable', repo, outside]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /\.worktrees/);
    assert.ok(!/worktree remove/.test(r.stdout + r.stderr), 'no removal command may be suggested');
  } finally {
    cleanup(root);
  }
});

test('changes prints ignored entries after uncommitted paths, marked ignored:', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    fs.writeFileSync(path.join(wt, '.env'), 'SECRET=1\n');
    makeToolCopies(wt);
    fs.writeFileSync(path.join(wt, 'tracked.txt'), 'changed\n');
    const r = runCli(['changes', wt]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(r.stdout.split('\n').filter(Boolean), ['tracked.txt', 'ignored: .env']);
  } finally {
    cleanup(root);
  }
});

test('changes prints nothing when only tool copies are ignored', () => {
  const { root, wt } = makeRepoWithWorktree();
  try {
    ignore(wt, TOOL_IGNORES);
    makeToolCopies(wt);
    const r = runCli(['changes', wt]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
  } finally {
    cleanup(root);
  }
});

test('changes on a non-git path exits 2', () => {
  const root = makeTmp('wt-nogit-');
  try {
    const r = runCli(['changes', root]);
    assert.strictEqual(r.status, 2);
    assert.strictEqual(r.stdout, '');
  } finally {
    cleanup(root);
  }
});

test('missing arguments exit non-zero with usage', () => {
  const r = runCli(['changes']);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /usage/i);
});

// ═══════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
