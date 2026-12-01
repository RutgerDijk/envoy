#!/usr/bin/env node
/**
 * Cleanup Step 4 git-aware .envoy removal — contract test.
 *
 * Guards against the tracked-file-deletion bug: Step 4 must use
 * `git clean -fdx -- .envoy .envoy-session.json .envoy-scratchpad.json` (which only
 * removes UNTRACKED files) instead of `rm -rf "$WORKTREE_PATH/.envoy"` (which
 * deletes tracked files too, in repos that commit .envoy/ contents).
 *
 * Step 10 must verify "no untracked .envoy residue" rather than asserting the
 * .envoy directory no longer exists (it may legitimately still exist with
 * tracked files after cleanup).
 *
 * Run: node tests/skills/cleanup-git-aware.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const REPO_ROOT = path.join(__dirname, '..', '..');
const SKILL = path.join(REPO_ROOT, 'skills', 'cleanup', 'SKILL.md');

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

const md = fs.readFileSync(SKILL, 'utf8');

section('cleanup Step 4: git-aware .envoy removal');

test('Step 4 uses git clean -fdx for .envoy removal (does not force-delete tracked files)', () => {
  assert.ok(
    md.includes('git -C "$WORKTREE_PATH" clean -fdx -- .envoy .envoy-session.json .envoy-scratchpad.json'),
    'expected exact git clean command replacing the unconditional rm -rf'
  );
});

test('Step 4 no longer unconditionally rm -rf\'s .envoy (would delete tracked files)', () => {
  assert.ok(
    !md.includes('rm -rf "$WORKTREE_PATH/.envoy"'),
    'unconditional rm -rf "$WORKTREE_PATH/.envoy" must be removed'
  );
});

section('cleanup Step 10: verify no untracked residue (not "directory gone")');

test('Step 10 no longer asserts .envoy/ directory does not exist', () => {
  assert.ok(
    !md.includes('[ ! -d "$WORKTREE_PATH/.envoy" ] && echo "✓ .envoy/ gone"'),
    'the "directory gone" check is wrong once .envoy/ can legitimately contain tracked files'
  );
});

test('Step 10 checks for untracked .envoy residue via git status --porcelain --ignored', () => {
  assert.ok(
    /git -C "\$WORKTREE_PATH" status --porcelain --ignored -- \.envoy/.test(md),
    'expected a git status --porcelain --ignored check scoped to .envoy paths'
  );
});

section('cleanup residue check: correct git-status marker + ordering (Step 4 vs Step 10)');

test('residue grep matches both untracked (??) and ignored-untracked (!!) markers', () => {
  assert.ok(
    md.includes("grep -qE '^(\\?\\?|!!)'"),
    '.envoy/ is gitignored, so untracked residue shows as "!!" not "??" under --ignored; ' +
    'grep must match both markers or the check is a silent no-op'
  );
  assert.ok(
    !md.includes("grep -q '^??'"),
    'the old ??-only grep can never match ignored-untracked residue and must be removed'
  );
});

test('the residue check runs before Step 6 removes the worktree, not after', () => {
  const step4Index = md.indexOf('### Step 4: Clear Session State');
  const step6Index = md.indexOf('### Step 6: Remove Worktree');
  const step10Index = md.indexOf('### Step 10: Verify Cleanup');
  assert.ok(step4Index !== -1 && step6Index !== -1 && step10Index !== -1, 'expected Steps 4, 6, 10 to exist');

  const step4Body = md.slice(step4Index, step6Index);
  assert.ok(
    /grep -qE '\^\(\\\?\\\?\|!!\)'/.test(step4Body),
    'the git-status residue check must run inside Step 4, before Step 6 removes the worktree ' +
    '(once removed, `git -C "$WORKTREE_PATH" status` fails since the directory no longer exists)'
  );

  const step10Body = md.slice(step10Index);
  assert.ok(
    !/status --porcelain --ignored/.test(step10Body),
    'Step 10 must not re-run the git status residue check against a worktree that Step 6 already removed'
  );
});

section('worktree removal: list uncommitted work, ask, force only after yes (#100 task-7)');

const SKILLS_DIR = path.join(REPO_ROOT, 'skills');
const WT_SKILL = path.join(SKILLS_DIR, 'using-git-worktrees', 'SKILL.md');
const wtMd = fs.readFileSync(WT_SKILL, 'utf8');
const CHANGES_CMD = 'node "${CLAUDE_SKILL_DIR}/../../lib/worktree-state.js" changes';
const REMOVABLE_CMD = 'node "${CLAUDE_SKILL_DIR}/../../lib/worktree-state.js" removable';

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]
  );
}

const cleanupStep6 = md.slice(md.indexOf('### Step 6: Remove Worktree'), md.indexOf('### Step 7'));

for (const [label, body, fullMd] of [
  ['cleanup Step 6', cleanupStep6, md],
  ['using-git-worktrees', wtMd, wtMd],
]) {
  test(`${label}: checks the path is removable and lists uncommitted work through the plugin CLI`, () => {
    assert.ok(body.includes(REMOVABLE_CMD), `expected ${REMOVABLE_CMD}`);
    assert.ok(body.includes(CHANGES_CMD), `expected ${CHANGES_CMD}`);
  });

  test(`${label}: a non-empty list stops and asks through AskUserQuestion`, () => {
    assert.ok(/AskUserQuestion/.test(body), 'expected an AskUserQuestion stop before --force');
    assert.ok(/\bstop\b/i.test(body), 'expected an explicit stop when the list is not empty');
  });

  test(`${label}: clean worktree is removed without --force`, () => {
    assert.ok(/git worktree remove "\$WORKTREE_PATH"(?!\S)/.test(body), 'expected a plain git worktree remove "$WORKTREE_PATH"');
  });

  test(`${label}: --force appears only after an explicit yes, with the guard override`, () => {
    const lines = fullMd.split('\n').filter((l) => /worktree remove (--force|-f)\b/.test(l));
    assert.ok(lines.length >= 1, 'expected one after-yes --force line');
    for (const l of lines) {
      assert.ok(
        /^ENVOY_OVERRIDE=1 git worktree remove --force "\$WORKTREE_PATH"$/.test(l.trim()),
        `--force line must be the after-yes override form, got: ${l.trim()}`
      );
    }
    const forceIdx = body.indexOf('ENVOY_OVERRIDE=1 git worktree remove --force');
    const askIdx = body.indexOf('AskUserQuestion');
    assert.ok(askIdx !== -1 && askIdx < forceIdx, 'the question must come before the --force command');
    assert.ok(/only (after|if|when) the user (says|answers|answered|said) yes/i.test(body), 'expected an only-after-yes condition');
  });
}

for (const [label, body] of [
  ['cleanup Step 6', cleanupStep6],
  ['using-git-worktrees', wtMd],
]) {
  test(`${label}: says ignored files are listed too`, () => {
    assert.ok(/ignored files/i.test(body), 'expected the skill to say ignored files are listed');
  });

  test(`${label}: a failed plain remove stops and never escalates to --force or branch deletion`, () => {
    const plain = body.indexOf('git worktree remove "$WORKTREE_PATH"');
    assert.ok(plain !== -1, 'expected the plain remove');
    const after = body.slice(plain, plain + 600);
    assert.ok(/non-zero exit/i.test(after) && /\bSTOP\b/.test(after), 'expected a STOP on a non-zero exit right after the plain remove');
    assert.ok(/(never|do not)[^.\n]*--force/i.test(after), 'expected an explicit ban on escalating to --force');
    assert.ok(/(never|do not)[^.\n]*(delete|deletion)[^.\n]*branch|branch[^.\n]*(never|do not)/i.test(after) || /do not (continue to|run) Step 7/i.test(after), 'expected an explicit ban on continuing to branch deletion');
  });
}

test('using-git-worktrees: the "no" branch says do not delete the branch', () => {
  const noIdx = wtMd.search(/On "no"/);
  assert.ok(noIdx !== -1, 'expected an On "no" branch');
  assert.ok(/do not delete the branch/i.test(wtMd.slice(noIdx, noIdx + 300)), 'expected "do not delete the branch" in the no branch');
});

test('cleanup allows the AskUserQuestion tool', () => {
  const fm = md.split('---')[1];
  assert.ok(/-\s+AskUserQuestion/.test(fm), 'cleanup allowed-tools must include AskUserQuestion');
});

test('no skill file runs worktree remove --force outside the after-yes override form', () => {
  for (const f of walk(SKILLS_DIR)) {
    if (!/\.(md|js|json)$/.test(f)) continue;
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
      if (/worktree remove (--force|-f)\b/.test(l)) {
        assert.ok(
          l.trim().startsWith('ENVOY_OVERRIDE=1 git worktree remove --force'),
          `${path.relative(REPO_ROOT, f)}: ${l.trim()}`
        );
      }
    }
  }
});

section('Step 7: forced branch delete only when the local tip is the merged head');

test('Step 7 compares the local branch tip with the merged PR headRefOid before branch -D', () => {
  const step7 = md.slice(md.indexOf('### Step 7'), md.indexOf('### Step 8'));
  assert.ok(/headRefOid/.test(step7), 'Step 7 must read the PR headRefOid');
  assert.ok(/git rev-parse "refs\/heads\/\$BRANCH"/.test(step7), 'Step 7 must read the local branch tip with git rev-parse');
  const cmp = step7.indexOf('headRefOid');
  const force = step7.indexOf('git branch -D');
  assert.ok(cmp !== -1 && force !== -1 && cmp < force, 'the headRefOid comparison must come before git branch -D');
  assert.ok(/differ|does not match/i.test(step7) && /STOP/.test(step7.slice(cmp)), 'a tip that differs from headRefOid must STOP');
});

section('fail-closed removable check; no shell variable carried across Bash calls (#100 code-review)');

test('Step 6a: any non-zero exit of removable stops and reports the output', () => {
  const at = cleanupStep6.indexOf(REMOVABLE_CMD);
  const after = cleanupStep6.slice(at, cleanupStep6.indexOf('**6b.'));
  assert.ok(/any non-zero exit/i.test(after) && /\bSTOP\b/.test(after), `6a must stop on any non-zero exit:\n${after}`);
  assert.ok(!/^Exit 1 prints/m.test(after), '6a must not single out exit 1');
});

test('Step 1 prints BRANCH, WORKTREE_PATH and MAIN_REPO so later steps can set them', () => {
  const step1 = md.slice(md.indexOf('### Step 1'), md.indexOf('### Step 2'));
  for (const name of ['BRANCH', 'WORKTREE_PATH', 'MAIN_REPO']) {
    assert.ok(new RegExp(`echo "[^"\\n]*\\$${name}"`).test(step1), `Step 1 must echo $${name}:\n${step1}`);
  }
});

function fencedBlocks(content) {
  const blocks = [];
  let open = null;
  for (const text of content.split('\n')) {
    const m = text.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!open) {
      if (m) open = [];
      continue;
    }
    if (m && m[2].trim() === '') {
      blocks.push(open.join('\n'));
      open = null;
      continue;
    }
    open.push(text);
  }
  return blocks;
}

// Each Bash call starts a new shell: a block may use one of these variables
// only when it sets it first, by a command (`X=$(...)`, Step 1 and Step 8) or
// from a printed value (`X="<...>"`) followed by a `:?` guard (#100 code-review).
const CARRIED = ['BRANCH', 'WORKTREE_PATH', 'MAIN_REPO', 'PR_NUMBER', 'ISSUE_NUMBER'];

test('every Bash block that uses BRANCH, WORKTREE_PATH, MAIN_REPO, PR_NUMBER or ISSUE_NUMBER sets it first (and guards a printed value)', () => {
  const blocks = fencedBlocks(md);
  let checked = 0;
  for (const name of CARRIED) {
    const use = new RegExp(`\\$\\{?${name}\\b(?!:\\?)`);
    for (const t of blocks.filter((b) => use.test(b))) {
      checked++;
      const firstUse = t.search(use);
      // A command setter may be indented inside an if/else (Step 8).
      const byCommand = t.search(new RegExp(`^\\s*${name}=\\$\\(`, 'm'));
      if (byCommand !== -1 && byCommand < firstUse) continue;
      const setAt = t.search(new RegExp(`^${name}="<[^>]+>"$`, 'm'));
      assert.ok(setAt !== -1, `block must set ${name} from the value an earlier step printed:\n${t}`);
      assert.ok(t.includes(`: "\${${name}:?`), `block must guard ${name} with :?:\n${t}`);
      assert.ok(setAt < firstUse, `${name} must be set before its first use:\n${t}`);
      // A placeholder that was never filled in is not empty, so :? alone misses it.
      const lines = t.split('\n');
      const g = lines.findIndex((l) => l.startsWith(`: "\${${name}:?`));
      const check = `case "$${name}" in '<'*) echo "${name} not filled in" >&2; exit 1;; esac`;
      assert.strictEqual((lines[g + 1] || '').trim(), check, `the ${name} guard must be followed by the placeholder check:\n${t}`);
    }
  }
  assert.ok(checked >= 14, `expected at least 14 variable uses checked, got ${checked}`);
});

test('Step 4 sets and guards WORKTREE_PATH before git clean (an empty path would clean the current directory)', () => {
  const step4 = md.slice(md.indexOf('### Step 4'), md.indexOf('### Step 5'));
  const guard = step4.indexOf(': "${WORKTREE_PATH:?');
  const clean = step4.indexOf('clean -fdx');
  assert.ok(guard !== -1 && guard < clean, `Step 4 must guard WORKTREE_PATH before git clean:\n${step4}`);
});

test('Step 8 prints the PR and issue numbers that Steps 9 and 10 set', () => {
  const step8 = md.slice(md.indexOf('### Step 8'), md.indexOf('### Step 9'));
  assert.ok(/echo "[^"\n]*\$PR_NUMBER"/.test(step8), `Step 8 must echo $PR_NUMBER:\n${step8}`);
  assert.ok(/echo "[^"\n]*\$\{?ISSUE_NUMBER/.test(step8), `Step 8 must echo the issue number:\n${step8}`);
});

// Sub-agents reset the working directory on every Bash call, so a Step 2
// `cd` does not carry over (#100 code-review).
test('every Step 3-10 block that runs git or gh in the main repo sets MAIN_REPO and cds there first', () => {
  const from = md.indexOf('### Step 3');
  const to = md.indexOf('### Step 11');
  // Step 4 reaches the worktree with `git -C`; Step 5 runs in the worktree.
  const skipFrom = md.indexOf('### Step 4');
  const skipTo = md.indexOf('### Step 6');
  const kept = md.slice(from, skipFrom) + md.slice(skipTo, to);
  const blocks = fencedBlocks(kept);
  let checked = 0;
  for (const t of blocks) {
    const code = t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const cmd = code.search(/(^|[\s(|;])(git|gh) (?!-C\b)/m);
    if (cmd === -1) continue;
    checked++;
    const cd = code.indexOf('cd "$MAIN_REPO" || exit 1');
    assert.ok(cd !== -1 && cd < cmd, `block must cd "$MAIN_REPO" || exit 1 before git/gh:\n${t}`);
    assert.ok(/^MAIN_REPO="<[^>]+>"$/m.test(code) && code.includes(': "${MAIN_REPO:?'), `block must set and guard MAIN_REPO:\n${t}`);
  }
  assert.ok(checked >= 10, `expected at least 10 main-repo blocks, got ${checked}`);
});

test('Step 5 reads the wiki diff from the worktree (git -C "$WORKTREE_PATH"), never from the current directory', () => {
  const step5 = md.slice(md.indexOf('### Step 5'), md.indexOf('### Step 6'));
  const blocks = fencedBlocks(step5);
  assert.strictEqual(blocks.length, 1, `expected one Step 5 block, got ${blocks.length}`);
  const code = blocks[0].split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.ok(/^WORKTREE_PATH="<[^>]+>"$/m.test(code) && code.includes(': "${WORKTREE_PATH:?'), `Step 5 must set and guard WORKTREE_PATH:\n${code}`);
  assert.ok(/git -C "\$WORKTREE_PATH" diff --name-only main\.\.\.HEAD -- docs\/wiki/.test(code), `Step 5 diff must be pinned to the worktree:\n${code}`);
  assert.ok(!/(^|[\s(|;])git diff/m.test(code), `Step 5 must not run a bare git diff:\n${code}`);
});

test('the Step 1 note says each block cds to the main repo, not that a Step 2 cd carries over', () => {
  const step1 = md.slice(md.indexOf('### Step 1'), md.indexOf('### Step 2'));
  assert.ok(!/From Step 2 on the session is in the main repo/.test(step1), step1);
  assert.ok(/cd "\$MAIN_REPO" \|\| exit 1/.test(step1), `Step 1 note must name the per-block cd:\n${step1}`);
});

test('Step 8 with no merged PR prints PR: none and Issue: none and never runs gh pr view on an empty number', () => {
  const step8 = md.slice(md.indexOf('### Step 8'), md.indexOf('### Step 9'));
  const z = step8.indexOf('if [ -z "$PR_NUMBER" ]; then');
  assert.ok(z !== -1, `Step 8 needs an explicit empty-PR branch:\n${step8}`);
  const branch = step8.slice(z, step8.indexOf('else', z));
  assert.ok(/echo "PR: none"/.test(branch) && /echo "Issue: none"/.test(branch), branch);
  assert.ok(step8.indexOf('gh pr view') > step8.indexOf('else', z), 'gh pr view must sit in the non-empty branch');
});

section('Summary');
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
