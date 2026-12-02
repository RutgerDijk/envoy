#!/usr/bin/env node
/**
 * git-guard — PreToolUse[Bash] guard that blocks destructive git commands
 * (whole-tree checkout/restore, reset --hard, checkout/switch --force,
 * switch --discard-changes, clean -f, push --force, branch -D, stash
 * drop/clear, worktree remove --force) even in observe mode.
 * ENVOY_OVERRIDE (env or inline prefix on the matching segment) lets one
 * through and logs an `override` record to .envoy/observe-log.jsonl.
 *
 * Never runs a git command: the matcher is pure and run() is fed fixture events.
 *
 * Run: node tests/hooks/git-guard.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..', '..');
const GIT_GUARD = path.join(REPO_ROOT, 'hooks', 'git-guard.js');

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

function load() {
  return require(GIT_GUARD);
}

function bashEvent(command, extra = {}) {
  return { tool_name: 'Bash', tool_input: { command }, ...extra };
}

function cleanEnv(env) {
  const base = { ...process.env };
  delete base.ENVOY_OVERRIDE;
  delete base.ENVOY_DISABLED_HOOKS;
  delete base.ENVOY_HOOK_PROFILE;
  return { ...base, ...env };
}

function runHook(cwd, input, env = {}) {
  return spawnSync('node', [GIT_GUARD], {
    cwd,
    encoding: 'utf8',
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: cleanEnv(env),
  });
}

function withTmp(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-guard-'));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readLog(dir) {
  const p = path.join(dir, '.envoy', 'observe-log.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

section('file shape');

test('hooks/git-guard.js starts with two ABOUTME lines', () => {
  const lines = fs.readFileSync(GIT_GUARD, 'utf8').split('\n');
  const start = lines[0].startsWith('#!') ? 1 : 0;
  assert.ok(/^\/\/ ABOUTME: \S/.test(lines[start]), `line ${start + 1}: ${lines[start]}`);
  assert.ok(/^\/\/ ABOUTME: \S/.test(lines[start + 1]), `line ${start + 2}: ${lines[start + 1]}`);
});

test('exports findDestructive and run', () => {
  const g = load();
  assert.strictEqual(typeof g.findDestructive, 'function');
  assert.strictEqual(typeof g.run, 'function');
});

test('known limits (xargs/nice wrappers, push --delete / :ref) are documented in the hook and the wiki', () => {
  const hook = fs.readFileSync(GIT_GUARD, 'utf8');
  const wiki = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'wiki', 'Hooks.md'), 'utf8');
  for (const [label, text] of [['hook', hook], ['wiki', wiki]]) {
    for (const re of [/xargs/, /nice/, /push --delete/, /:ref/]) assert.ok(re.test(text), `${label} lacks ${re}`);
  }
});

section('findDestructive: blocked forms');

const BLOCKED = [
  ['git reset --hard', /git stash push -u/],
  ['git reset --hard HEAD~1', /git stash push -u/],
  ['git reset --hard origin/main', /stash|WIP/],
  ['git checkout .', /name the paths/i],
  ['git checkout -- .', /name the paths/i],
  ['git checkout HEAD -- .', /name the paths/i],
  ['git checkout :/', /name the paths/i],
  ["git checkout -- '*'", /name the paths/i],
  ['git restore .', /name the paths/i],
  ['git checkout -f', /git stash push -u/],
  ['git checkout -f main', /git stash push -u/],
  ['git checkout --force', /git stash push -u/],
  ['git checkout --force main', /git stash push -u/],
  ['git checkout -fq main', /git stash push -u/],
  ['git checkout ./', /name the paths/i],
  ['git checkout -- ./*', /name the paths/i],
  ['git restore ./', /name the paths/i],
  ['git clean -f ./', /git clean -n/],
  ['git restore -- :/', /name the paths/i],
  ['git restore --source=HEAD .', /name the paths/i],
  ['git restore --worktree .', /name the paths/i],
  ['git restore --staged --worktree .', /name the paths/i],
  ['git restore -SW .', /name the paths/i],
  ['git clean -f', /git clean -n/],
  ['git clean -fd', /git clean -n/],
  ['git clean -xdf', /git clean -n/],
  ['git clean --force', /git clean -n/],
  ['git clean -f -e build/', /git clean -n/],
  ['git clean -fd .', /git clean -n/],
  ['git clean -fn', /git clean -n/],
  ['git push --force', /--force-with-lease/],
  ['git push -f origin topic', /--force-with-lease/],
  ['git push origin topic --force', /--force-with-lease/],
  ['git push -uf origin topic', /--force-with-lease/],
  ['git push --force-with-lease --force', /--force-with-lease/],
  ['git branch -D old', /git branch -d/],
  ['git branch --delete --force old', /git branch -d/],
  ['git stash drop', /git stash list/],
  ['git stash drop stash@{0}', /git stash list/],
  ['git stash clear', /git stash list/],
  ['git worktree remove --force ../wt', /worktree-state\.js changes <path>/],
  ['git worktree remove -f ../wt', /worktree-state\.js changes <path>/],
  // global options before the subcommand
  ['git -C /tmp/repo reset --hard', /git stash push -u/],
  ['git --no-pager checkout .', /name the paths/i],
  ['git -c core.pager=cat push --force', /--force-with-lease/],
  ['git --git-dir .git --work-tree . clean -f', /git clean -n/],
  ['git --git-dir=.git reset --hard', /git stash push -u/],
  // prefixes the shell strips before the command
  ['sudo git reset --hard', /git stash push -u/],
  ['FOO=1 git reset --hard', /git stash push -u/],
  ['if git reset --hard; then echo ok; fi', /git stash push -u/],
  ['/usr/bin/git reset --hard', /git stash push -u/],
  // an unknown subcommand named like an Object.prototype key does not hide a later segment
  ['git toString x; git reset --hard', /git stash push -u/],
  ['git hasOwnProperty; git push --force', /--force-with-lease/],
  ['git __proto__ -f; git clean -f', /git clean -n/],
  // a real -f next to a value-taking option stays blocked (#100 review-fix)
  ['git checkout -b topic -f', /git stash push -u/],
  ['git checkout -m -f main', /git stash push -u/],
  ['git checkout -bf', /git stash push -u/],
  ['git push -o ci.skip -f', /--force-with-lease/],
  ['git push --repo origin --force', /--force-with-lease/],
  ['git clean -e build/ -f', /git clean -n/],
  ['git branch -d -f old', /git branch -d/],
  ['git branch -u origin/x -d -f old', /git branch -d/],
  ['git restore -s HEAD .', /name the paths/i],
  // git switch: -f / --force / --discard-changes throw away local changes (#100 code-review)
  ['git switch -f main', /git stash push -u/],
  ['git switch -f', /git stash push -u/],
  ['git switch --force main', /git stash push -u/],
  ['git switch -fq main', /git stash push -u/],
  ['git switch -qf main', /git stash push -u/],
  ['git switch --discard-changes main', /git stash push -u/],
  ['git switch -c topic -f', /git stash push -u/],
  ['git switch -C topic --force', /git stash push -u/],
  ['git switch --create topic --discard-changes', /git stash push -u/],
  ['git switch main -f', /git stash push -u/],
  // a flag before `--` still counts (#100 code-review)
  ['git checkout -f -- src/f', /git stash push -u/],
  // abbreviated long options: git accepts a unique prefix (#100 code-review)
  ['git reset --har', /git stash push -u/],
  ['git reset --hard=x', /git stash push -u/],
  ['git checkout --forc main', /git stash push -u/],
  ['git checkout --for main', /git stash push -u/],
  ['git clean --forc', /git clean -n/],
  ['git worktree remove --forc ../wt', /worktree-state\.js changes <path>/],
  ['git push --forc', /--force-with-lease/],
  ['git push --forc origin topic', /--force-with-lease/],
  ['git branch --del --forc old', /git branch -d/],
  ['git switch --disc main', /git stash push -u/],
  ['git switch --forc main', /git stash push -u/],
  ['git restore --staged --work .', /name the paths/i],
];

for (const [cmd, safe] of BLOCKED) {
  test(`blocks: ${cmd}`, () => {
    const m = load().findDestructive(cmd);
    assert.ok(m, `expected a match for ${cmd}`);
    assert.strictEqual(typeof m.segment, 'string');
    assert.ok(/git/.test(m.segment), `segment should name the git command: ${m.segment}`);
    assert.ok(safe.test(m.safe), `safe form for ${cmd} was: ${m.safe}`);
  });
}

section('findDestructive: allowed forms');

const ALLOWED = [
  'git checkout -- src/file.cs',
  'git checkout -b topic',
  'git checkout main',
  'git checkout -B x',
  'git checkout -q main',
  'git checkout -- ./src/file.cs',
  "git checkout -- '*.cs'",
  'git restore --staged .',
  'git restore -S .',
  'git restore src/file.cs',
  'git clean -fd build/',
  'git clean -n',
  'git clean -nd',
  'git push --force-with-lease',
  'git push --force-with-lease origin topic',
  'git push --follow-tags',
  'git push origin topic',
  'git branch -d old',
  'git stash pop',
  'git stash list',
  'git stash push -m "drop"',
  'git stash -m drop',
  'git stash --message clear',
  'git stash',
  'git reset --soft HEAD~1',
  'git reset HEAD file',
  'git worktree remove ../wt',
  'git -C . status',
  'git commit -m "reset --hard"',
  'echo "git reset --hard"',
  "grep -n 'git push --force' docs/x.md",
  'git log --oneline',
  // -f only as the value of a value-taking option (#100 review-fix)
  'git checkout -b -f',
  'git checkout -B -f main',
  'git checkout --orphan -f',
  'git push -o -f origin topic',
  'git push --push-option -f',
  'git push --repo -f',
  'git push --receive-pack -f origin',
  'git push --exec -f origin',
  'git clean -n -e -f',
  'git clean -f -e -f build/',
  'git clean -f --exclude -f build/',
  'git branch -d -u -f old',
  'git branch --set-upstream-to -f old',
  'git branch -d --format -f old',
  'git branch -d --sort -f old',
  'git branch -d --points-at -f old',
  'git restore -s -f src/file.cs',
  'git restore --source -f src/file.cs',
  // git switch without a force flag (#100 code-review)
  'git switch main',
  'git switch -',
  'git switch -c new',
  'git switch -c -f',
  'git switch -C -f',
  'git switch --create -f',
  'git switch --force-create -f',
  'git switch --force-create topic',
  'git switch --force-c topic',
  'git switch --orphan -f',
  'git switch --conflict -f main',
  'git switch -d HEAD~1',
  'git switch -q main',
  'git switch -- -f',
  // words after `--` are pathspecs, never flags (#100 code-review)
  'git checkout -- src/f -f',
  'git checkout main -- -f',
  'git checkout -- src/f --force',
  'git restore --staged -- . -W',
  'git branch -d -- -f',
  'git worktree remove -- -f',
  // abbreviations of --force-with-lease / --force-if-includes are never --force (#100 code-review)
  'git push --force-',
  'git push --force-w',
  'git push --force-with',
  'git push --force-with-lease=main:abc123 origin topic',
  'git push --force-i',
  'git push --force-if-includes',
  'git push --force-if-includes --force-with-lease',
  'git push --fo',
  'git reset --so HEAD~1',
  'git reset --soft HEAD~1',
  '',
  'ls -la',
];

for (const cmd of ALLOWED) {
  test(`allows: ${JSON.stringify(cmd)}`, () => {
    assert.strictEqual(load().findDestructive(cmd), null);
  });
}

test('findDestructive never throws on non-string input', () => {
  const g = load();
  for (const v of [undefined, null, 42, {}, []]) assert.strictEqual(g.findDestructive(v), null);
});

section('chains: any matching segment blocks');

for (const cmd of [
  'git status && git reset --hard',
  'git fetch; git reset --hard origin/main',
  'git pull || git reset --hard',
  'git log | git stash clear',
  'npm test && git push -f',
  'git add -A\ngit checkout .',
  '(cd sub && git clean -f)',
]) {
  test(`blocks chain: ${JSON.stringify(cmd)}`, () => {
    assert.ok(load().findDestructive(cmd), `expected a match in ${cmd}`);
  });
}

test('chain match reports the destructive segment, not the whole chain', () => {
  const m = load().findDestructive('git status && git reset --hard HEAD');
  assert.ok(/reset --hard/.test(m.segment));
  assert.ok(!/status/.test(m.segment), m.segment);
});

section('run(): exit codes and stderr');

test('blocked command -> 2 and stderr names the command and its safe form', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('git reset --hard'));
    assert.strictEqual(r.status, 2, r.stderr);
    assert.ok(/git reset --hard/.test(r.stderr), r.stderr);
    assert.ok(/git stash push -u/.test(r.stderr), r.stderr);
  });
});

test('allowed command -> 0, no stderr', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('git push --force-with-lease'));
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stderr, '');
  });
});

test('blocks in observe mode too (default profile, not strict)', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('git branch -D old'), { ENVOY_HOOK_PROFILE: 'standard' });
    assert.strictEqual(r.status, 2, r.stderr);
  });
});

test('run() returns a code and accepts an object payload (never exits the process)', () => {
  const g = load();
  const saved = process.env.ENVOY_OVERRIDE;
  delete process.env.ENVOY_OVERRIDE;
  const origWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.strictEqual(g.run(bashEvent('git clean -f')), 2);
    assert.strictEqual(g.run(JSON.stringify(bashEvent('git stash pop'))), 0);
  } finally {
    process.stderr.write = origWrite;
    if (saved !== undefined) process.env.ENVOY_OVERRIDE = saved;
  }
});

section('override: env form');

for (const val of ['1', 'yes', 'true']) {
  test(`ENVOY_OVERRIDE=${val} in env allows and logs an override record`, () => {
    withTmp((tmp) => {
      const r = runHook(tmp, bashEvent('git reset --hard'), { ENVOY_OVERRIDE: val });
      assert.strictEqual(r.status, 0, r.stderr);
      const log = readLog(tmp);
      assert.strictEqual(log.length, 1, JSON.stringify(log));
      assert.strictEqual(log[0].kind, 'override');
      assert.strictEqual(log[0].gate, 'git-guard');
      assert.ok(/git reset --hard/.test(log[0].command), log[0].command);
    });
  });
}

for (const val of ['', '0', 'false', 'FALSE', ' 0 ']) {
  test(`ENVOY_OVERRIDE=${JSON.stringify(val)} in env still blocks, no override logged`, () => {
    withTmp((tmp) => {
      const r = runHook(tmp, bashEvent('git reset --hard'), { ENVOY_OVERRIDE: val });
      assert.strictEqual(r.status, 2, r.stderr);
      assert.ok(!readLog(tmp).some((rec) => rec.kind === 'override'));
    });
  });
}

test('stash safe form names the override, since every drop is blocked', () => {
  assert.ok(/ENVOY_OVERRIDE/.test(load().findDestructive('git stash drop').safe));
});

test('the forced switch safe form names git switch, not only git checkout (#100 code-review)', () => {
  for (const cmd of ['git switch -f main', 'git switch --discard-changes main']) {
    const m = load().findDestructive(cmd);
    assert.ok(/git switch <branch>/.test(m.safe), m.safe);
    assert.ok(/--discard-changes/.test(m.safe), m.safe);
  }
  assert.ok(/git checkout <branch>/.test(load().findDestructive('git checkout -f main').safe));
});

test('the hook header and Hooks.md list git switch and the abbreviation rule (#100 code-review)', () => {
  const hook = fs.readFileSync(GIT_GUARD, 'utf8');
  const wiki = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'wiki', 'Hooks.md'), 'utf8');
  const header = hook.slice(0, hook.indexOf('const {'));
  for (const [label, text] of [['hook header', header], ['wiki', wiki]]) {
    assert.ok(/git switch/.test(text), `${label} must list git switch`);
    assert.ok(/--discard-changes/.test(text), `${label} must list --discard-changes`);
    assert.ok(/prefix/i.test(text), `${label} must document the abbreviated-option (prefix) rule`);
  }
});

test('reset safe form does not send the reader back to reset', () => {
  assert.ok(!/then reset/.test(load().findDestructive('git reset --hard').safe));
});

test('override record goes to the payload cwd when present', () => {
  withTmp((hookCwd) => withTmp((payloadCwd) => {
    const r = runHook(hookCwd, bashEvent('git push -f', { cwd: payloadCwd }), { ENVOY_OVERRIDE: '1' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(readLog(payloadCwd).length, 1);
    assert.strictEqual(readLog(hookCwd).length, 0);
  }));
});

section('override: inline prefix on the matching segment');

test('ENVOY_OVERRIDE=1 git reset --hard -> allowed and logged', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('ENVOY_OVERRIDE=1 git reset --hard'));
    assert.strictEqual(r.status, 0, r.stderr);
    const log = readLog(tmp);
    assert.strictEqual(log.length, 1, JSON.stringify(log));
    assert.strictEqual(log[0].kind, 'override');
    assert.strictEqual(log[0].gate, 'git-guard');
    assert.ok(/git reset --hard/.test(log[0].command));
  });
});

test('env ENVOY_OVERRIDE=1 git push --force -> allowed', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('env ENVOY_OVERRIDE=1 git push --force'));
    assert.strictEqual(r.status, 0, r.stderr);
  });
});

test('quoted inline value ENVOY_OVERRIDE="1" -> allowed', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('ENVOY_OVERRIDE="1" git stash clear'));
    assert.strictEqual(r.status, 0, r.stderr);
  });
});

for (const val of ['', '0', 'false', "''"]) {
  test(`inline ENVOY_OVERRIDE=${val} still blocks`, () => {
    withTmp((tmp) => {
      const r = runHook(tmp, bashEvent(`ENVOY_OVERRIDE=${val} git reset --hard`));
      assert.strictEqual(r.status, 2, r.stderr);
      assert.ok(!readLog(tmp).some((rec) => rec.kind === 'override'));
    });
  });
}

test('inline override on another segment does not cover the matching one', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('ENVOY_OVERRIDE=1 echo x && git reset --hard'));
    assert.strictEqual(r.status, 2, r.stderr);
  });
});

test('one overridden segment and one not -> blocks', () => {
  withTmp((tmp) => {
    const r = runHook(tmp, bashEvent('ENVOY_OVERRIDE=1 git reset --hard && git push -f'));
    assert.strictEqual(r.status, 2, r.stderr);
    assert.ok(/git push -f/.test(r.stderr), r.stderr);
  });
});

section('fail open');

for (const [label, input] of [
  ['malformed JSON', 'not json {{{'],
  ['empty stdin', ''],
  ['null payload', 'null'],
  ['array payload', '[]'],
  ['missing tool_input', JSON.stringify({ tool_name: 'Bash' })],
  ['missing command', JSON.stringify({ tool_name: 'Bash', tool_input: {} })],
  ['non-string command', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 42 } })],
  ['non-Bash tool', JSON.stringify({ tool_name: 'Read', tool_input: { command: 'git reset --hard' } })],
]) {
  test(`${label} -> exit 0`, () => {
    withTmp((tmp) => {
      const r = runHook(tmp, input);
      assert.strictEqual(r.status, 0, `${label}: ${r.status}\n${r.stderr}`);
    });
  });
}

test('override log write failure still allows (fail open)', () => {
  withTmp((tmp) => {
    // .envoy as a FILE makes mkdir/append fail
    fs.writeFileSync(path.join(tmp, '.envoy'), 'not a dir');
    const r = runHook(tmp, bashEvent('git reset --hard'), { ENVOY_OVERRIDE: '1' });
    assert.strictEqual(r.status, 0, r.stderr);
  });
});

process.stdout.write(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
