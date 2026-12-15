#!/usr/bin/env node
/**
 * CodeRabbit final review — Test Suite
 *
 * Covers finalize's last CodeRabbit round: which commit CodeRabbit last
 * reviewed (PR reviews and its summary-comment markers), the PR's own change
 * since then with main's files left out (an interdiff of two PR patches, run
 * in scratch git repos), the thresholds read from CLAUDE.md, and whether a
 * requested full review really happened (a limited or skipped one is not).
 * Run: node tests/lib/coderabbit-final-review.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const fr = require(path.join(__dirname, '..', '..', 'lib', 'coderabbit-final-review.js'));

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

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

function review(sha, submittedAt, login = 'coderabbitai') {
  return { author: { login }, commit: { oid: sha }, submittedAt, state: 'COMMENTED', body: '' };
}

function comment(body, updatedAt, login = 'coderabbitai[bot]') {
  return { login, body, created_at: '2026-12-01T00:00:00Z', updated_at: updatedAt };
}

const coverage = (sha, kind = 'reviewed') =>
  `<!-- final_review_risk_coverage:{"sourceCommitId":"${sha}","coveredCommitId":"${sha}","kind":"${kind}"} -->`;
const between = (from, to) =>
  `Reviewing files that changed from the base of the PR and between ${from} and ${to}.`;

// ═══════════════════════════════════════════════════════════════════
// lastReviewedCommit
// ═══════════════════════════════════════════════════════════════════

section('lastReviewedCommit: the commit CodeRabbit last reviewed');

test('a CodeRabbit PR review gives its commit', () => {
  const got = fr.lastReviewedCommit({ reviews: [review(SHA_A, '2026-12-10T10:00:00Z')], comments: [] });
  assert.strictEqual(got.sha, SHA_A);
  assert.strictEqual(got.source, 'review');
});

test('the latest of several reviews wins, whatever the array order', () => {
  const got = fr.lastReviewedCommit({
    reviews: [review(SHA_B, '2026-12-10T12:00:00Z'), review(SHA_A, '2026-12-10T10:00:00Z')],
    comments: [],
  });
  assert.strictEqual(got.sha, SHA_B);
});

test('reviews by other authors are ignored', () => {
  const got = fr.lastReviewedCommit({
    reviews: [review(SHA_A, '2026-12-10T10:00:00Z'), review(SHA_B, '2026-12-11T10:00:00Z', 'rutger')],
    comments: [],
  });
  assert.strictEqual(got.sha, SHA_A);
});

test('a clean review leaves no PR review: the summary comment coverage marker gives the commit', () => {
  const got = fr.lastReviewedCommit({
    reviews: [],
    comments: [comment(`No actionable comments were generated in the recent review.\n${coverage(SHA_C)}`, '2026-12-10T10:00:00Z')],
  });
  assert.strictEqual(got.sha, SHA_C);
  assert.strictEqual(got.source, 'summary');
});

test('a coverage marker of another kind than "reviewed" does not count', () => {
  const got = fr.lastReviewedCommit({ reviews: [], comments: [comment(coverage(SHA_C, 'skipped'), '2026-12-10T10:00:00Z')] });
  assert.strictEqual(got, null);
});

test('without a coverage marker the last "between X and Y" line gives Y', () => {
  const got = fr.lastReviewedCommit({
    reviews: [],
    comments: [comment(`${between(SHA_A, SHA_B)}\n...\n${between(SHA_B, SHA_C)}`, '2026-12-10T10:00:00Z')],
  });
  assert.strictEqual(got.sha, SHA_C);
});

test('the summary comment (edited after the review) beats an older PR review', () => {
  const got = fr.lastReviewedCommit({
    reviews: [review(SHA_A, '2026-12-10T10:00:00Z')],
    comments: [comment(coverage(SHA_B), '2026-12-10T11:00:00Z')],
  });
  assert.strictEqual(got.sha, SHA_B);
});

test('comments by other authors and comments without a marker are ignored', () => {
  const got = fr.lastReviewedCommit({
    reviews: [],
    comments: [comment(coverage(SHA_A), '2026-12-10T10:00:00Z', 'rutger'), comment('Review skipped', '2026-12-10T11:00:00Z')],
  });
  assert.strictEqual(got, null);
});

test('no review at all gives null', () => {
  assert.strictEqual(fr.lastReviewedCommit({ reviews: [], comments: [] }), null);
  assert.strictEqual(fr.lastReviewedCommit({}), null);
});

// ═══════════════════════════════════════════════════════════════════
// parseFinalReviewConfig
// ═══════════════════════════════════════════════════════════════════

section('parseFinalReviewConfig: the ## CodeRabbit Final Review section of CLAUDE.md');

test('no section gives the defaults (150 lines, new files count, stack Sensitive Paths)', () => {
  const cfg = fr.parseFinalReviewConfig('# Project\n\n## Test Command\n\nfull: npm test\n');
  assert.strictEqual(cfg.lines, 150);
  assert.strictEqual(cfg.newFiles, true);
  assert.strictEqual(cfg.stackSensitivePaths, true);
  assert.deepStrictEqual(cfg.globs, []);
  assert.deepStrictEqual(cfg.warnings, []);
});

test('a missing CLAUDE.md (null) gives the defaults', () => {
  assert.strictEqual(fr.parseFinalReviewConfig(null).lines, 150);
});

test('the section sets every knob and lists extra globs', () => {
  const cfg = fr.parseFinalReviewConfig([
    '## CodeRabbit Final Review',
    '',
    'lines: 80',
    'new-files: no',
    'stack-sensitive-paths: no',
    '- `**/Payments/**`',
    '- `src/auth/**` — login and tokens',
    '',
    '## Other',
    '- `not/this/**`',
  ].join('\n'));
  assert.strictEqual(cfg.lines, 80);
  assert.strictEqual(cfg.newFiles, false);
  assert.strictEqual(cfg.stackSensitivePaths, false);
  assert.deepStrictEqual(cfg.globs, ['**/Payments/**', 'src/auth/**']);
  assert.deepStrictEqual(cfg.warnings, []);
});

test('an example inside a fenced code block is not configuration', () => {
  const cfg = fr.parseFinalReviewConfig('```markdown\n## CodeRabbit Final Review\n\nlines: 5\n```\n');
  assert.strictEqual(cfg.lines, 150);
});

test('an invalid value keeps the default and says why', () => {
  const cfg = fr.parseFinalReviewConfig('## CodeRabbit Final Review\n\nlines: lots\nnew-files: maybe\n');
  assert.strictEqual(cfg.lines, 150);
  assert.strictEqual(cfg.newFiles, true);
  assert.strictEqual(cfg.warnings.length, 2);
});

test('a refused glob (more than two **) is dropped with a warning', () => {
  const cfg = fr.parseFinalReviewConfig('## CodeRabbit Final Review\n\n- `**/a/**/b/**`\n');
  assert.deepStrictEqual(cfg.globs, []);
  assert.strictEqual(cfg.warnings.length, 1);
});

// ═══════════════════════════════════════════════════════════════════
// decide
// ═══════════════════════════════════════════════════════════════════

section('decide: is the change since the last review significant?');

const DEFAULTS = fr.parseFinalReviewConfig(null);
const change = (ownChangedLines, extra = {}) => ({ ownChangedLines, changedFiles: ['src/a.js'], newFiles: [], ...extra });

test('150 own lines is a small change', () => {
  const d = fr.decide(change(150), DEFAULTS, []);
  assert.strictEqual(d.significant, false);
  assert.ok(/150 own line/.test(d.reason), d.reason);
});

test('151 own lines is significant', () => {
  const d = fr.decide(change(151), DEFAULTS, []);
  assert.strictEqual(d.significant, true);
  assert.ok(/151 own lines .*more than 150/.test(d.reason), d.reason);
});

test('a new file is significant, however small', () => {
  const d = fr.decide(change(3, { changedFiles: ['src/new.js'], newFiles: ['src/new.js'] }), DEFAULTS, []);
  assert.strictEqual(d.significant, true);
  assert.ok(/new file.*src\/new\.js/.test(d.reason), d.reason);
});

test('new-files: no ignores a new file', () => {
  const cfg = { ...DEFAULTS, newFiles: false };
  const d = fr.decide(change(3, { changedFiles: ['src/new.js'], newFiles: ['src/new.js'] }), cfg, []);
  assert.strictEqual(d.significant, false);
});

test('a changed file on a sensitive path is significant, however small', () => {
  const d = fr.decide(change(2, { changedFiles: ['src/auth/login.js', 'src/b.js'] }), DEFAULTS, ['**/auth/**']);
  assert.strictEqual(d.significant, true);
  assert.deepStrictEqual(d.sensitiveHits, ['src/auth/login.js']);
  assert.ok(/sensitive path.*src\/auth\/login\.js/.test(d.reason), d.reason);
});

test('the lines threshold comes from the config', () => {
  assert.strictEqual(fr.decide(change(81), { ...DEFAULTS, lines: 80 }, []).significant, true);
});

// ═══════════════════════════════════════════════════════════════════
// ownChangeSince — real scratch git repos
// ═══════════════════════════════════════════════════════════════════

section('ownChangeSince: the PR\'s own change since the reviewed commit, main left out');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envoy-final-review-'));
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const commit = (msg) => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', msg]);
    return git(['rev-parse', 'HEAD']);
  };
  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join('\n') + '\n';
  write('app.js', lines('app', 40));
  write('shared.js', lines('shared', 40));
  commit('base');
  git(['checkout', '-q', '-b', 'feature']);
  // The PR's change as CodeRabbit reviewed it: 3 lines in app.js, one in shared.js.
  const app = lines('app', 40).replace('app 5\n', 'app 5 changed\n').replace('app 6\n', 'app 6 changed\nadded line\n');
  write('app.js', app);
  write('shared.js', lines('shared', 40).replace('shared 30\n', 'shared 30 pr\n'));
  const reviewed = commit('feature work');
  return { dir, git, write, commit, lines, reviewed, app };
}

test('the reviewed commit itself is no change', () => {
  const r = makeRepo();
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, r.reviewed);
  assert.strictEqual(got.ownChangedLines, 0);
  assert.deepStrictEqual(got.changedFiles, []);
  assert.deepStrictEqual(got.newFiles, []);
});

test('a small fix-up counts only the lines it changes', () => {
  const r = makeRepo();
  r.write('app.js', r.app.replace('app 5 changed\n', 'app 5 fixed\n'));
  const head = r.commit('fix');
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, head);
  // "+app 5 changed" left the patch and "+app 5 fixed" joined it.
  assert.strictEqual(got.ownChangedLines, 2);
  assert.deepStrictEqual(got.changedFiles, ['app.js']);
  assert.deepStrictEqual(got.newFiles, []);
});

test('merging main does not count main\'s own files', () => {
  const r = makeRepo();
  r.git(['checkout', '-q', 'main']);
  for (let i = 0; i < 5; i++) r.write(`main/file${i}.js`, r.lines(`main${i}`, 100));
  r.commit('a big change on main');
  r.git(['checkout', '-q', 'feature']);
  r.git(['merge', '-q', '--no-edit', 'main']);
  const head = r.git(['rev-parse', 'HEAD']);
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, head);
  assert.strictEqual(got.ownChangedLines, 0);
  assert.deepStrictEqual(got.changedFiles, []);
  assert.deepStrictEqual(got.newFiles, []);
});

test('merging main that edits another part of a file the PR also changes does not count', () => {
  const r = makeRepo();
  r.git(['checkout', '-q', 'main']);
  r.write('shared.js', r.lines('shared', 40).replace('shared 2\n', 'shared 2 main\n').replace('shared 10\n', 'shared 10 main\n'));
  r.commit('main edits shared.js');
  r.git(['checkout', '-q', 'feature']);
  r.git(['merge', '-q', '--no-edit', 'main']);
  const head = r.git(['rev-parse', 'HEAD']);
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, head);
  assert.strictEqual(got.ownChangedLines, 0);
  assert.deepStrictEqual(got.changedFiles, []);
});

test('a main merge plus an own change counts only the own change', () => {
  const r = makeRepo();
  r.git(['checkout', '-q', 'main']);
  r.write('main.js', r.lines('main', 300));
  r.commit('main grows');
  r.git(['checkout', '-q', 'feature']);
  r.git(['merge', '-q', '--no-edit', 'main']);
  r.write('app.js', r.app + 'one more\n');
  const head = r.commit('own change after the merge');
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, head);
  assert.strictEqual(got.ownChangedLines, 1);
  assert.deepStrictEqual(got.changedFiles, ['app.js']);
});

test('a file the PR adds after the review is a new file', () => {
  const r = makeRepo();
  r.write('src/feature/new.js', 'export const x = 1;\n');
  const head = r.commit('new file');
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, head);
  assert.deepStrictEqual(got.newFiles, ['src/feature/new.js']);
  assert.strictEqual(got.ownChangedLines, 1);
});

test('a large own change counts every line', () => {
  const r = makeRepo();
  r.write('app.js', r.app + r.lines('more', 200));
  const head = r.commit('large change');
  assert.strictEqual(fr.ownChangeSince(r.dir, 'main', r.reviewed, head).ownChangedLines, 200);
});

test('a binary file whose content changed counts as a changed file', () => {
  const r = makeRepo();
  fs.writeFileSync(path.join(r.dir, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  const reviewed = r.commit('binary');
  fs.writeFileSync(path.join(r.dir, 'logo.bin'), Buffer.from([0, 1, 2, 4, 0, 255]));
  const head = r.commit('binary changed');
  const got = fr.ownChangeSince(r.dir, 'main', reviewed, head);
  assert.deepStrictEqual(got.changedFiles, ['logo.bin']);
});

test('a path with a space keeps one key when it is modified in one patch and deleted in the other', () => {
  const r = makeRepo();
  r.write('my file.txt', 'one\ntwo\n');
  r.commit('spaced file');
  r.write('my file.txt', 'one\ntwo changed\n');
  const reviewed = r.commit('spaced file edited');
  fs.unlinkSync(path.join(r.dir, 'my file.txt'));
  const head = r.commit('spaced file deleted');
  const got = fr.ownChangeSince(r.dir, 'main', reviewed, head);
  assert.deepStrictEqual(got.changedFiles, ['my file.txt']);
  // The PR added "one", "two changed" before; now it adds nothing: 2 lines.
  assert.strictEqual(got.ownChangedLines, 2);
});

test('a symlink that becomes a file keeps both halves of git\'s delete-and-add entry', () => {
  const r = makeRepo();
  r.git(['checkout', '-q', 'main']);
  fs.symlinkSync('app.js', path.join(r.dir, 'link'));
  r.commit('symlink on main');
  r.git(['checkout', '-q', 'feature']);
  r.git(['merge', '-q', '--no-edit', 'main']);
  const reviewed = r.git(['rev-parse', 'HEAD']);
  fs.unlinkSync(path.join(r.dir, 'link'));
  r.write('link', 'now a file\n');
  const head = r.commit('symlink to file');
  const got = fr.ownChangeSince(r.dir, 'main', reviewed, head);
  // The PR now removes the link ("-app.js") and adds a file ("+now a file").
  assert.strictEqual(got.ownChangedLines, 2);
});

test('a rebase onto a newer main with the same own change is no change', () => {
  const r = makeRepo();
  r.git(['checkout', '-q', 'main']);
  r.write('main.js', r.lines('main', 50));
  r.commit('main moves');
  r.git(['checkout', '-q', 'feature']);
  r.git(['rebase', '-q', 'main']);
  const head = r.git(['rev-parse', 'HEAD']);
  assert.notStrictEqual(head, r.reviewed);
  const got = fr.ownChangeSince(r.dir, 'main', r.reviewed, head);
  assert.strictEqual(got.ownChangedLines, 0);
  assert.deepStrictEqual(got.changedFiles, []);
});

// ═══════════════════════════════════════════════════════════════════
// sensitiveGlobs
// ═══════════════════════════════════════════════════════════════════

section('sensitiveGlobs: stack Sensitive Paths plus the project\'s own globs');

test('by default the stack profiles\' Sensitive Paths apply (security is always a candidate)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envoy-final-review-globs-'));
  const globs = fr.sensitiveGlobs(dir, ['src/auth/login.js'], DEFAULTS);
  assert.ok(globs.includes('**/auth/**'), JSON.stringify(globs));
});

test('stack-sensitive-paths: no keeps only the listed globs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envoy-final-review-globs-'));
  const cfg = { ...DEFAULTS, stackSensitivePaths: false, globs: ['**/Payments/**'] };
  assert.deepStrictEqual(fr.sensitiveGlobs(dir, ['src/auth/login.js'], cfg), ['**/Payments/**']);
});

// ═══════════════════════════════════════════════════════════════════
// finalReviewState
// ═══════════════════════════════════════════════════════════════════

section('finalReviewState: did the requested full review happen on the head commit?');

const SINCE = '2026-12-15T10:00:00Z';
const NOW = new Date('2026-12-15T10:20:00Z');
const state = (o) => fr.finalReviewState({ headSha: SHA_B, since: SINCE, reviews: [], comments: [], retriggerCount: 0, now: NOW, ...o });

test('a CodeRabbit review on the head commit after the request is done', () => {
  const s = state({ reviews: [review(SHA_B, '2026-12-15T10:12:00Z')] });
  assert.strictEqual(s.done, true);
  assert.strictEqual(s.via, 'review');
  assert.strictEqual(s.action, 'none');
});

test('a summary still processing, whose commits line already names the head, is not done', () => {
  const body = 'Currently processing new changes in this PR. This may take a few minutes, please wait...\n\n' + between(SHA_A, SHA_B);
  const s = state({ comments: [comment(body, '2026-12-15T10:02:00Z')] });
  assert.strictEqual(s.done, false);
  assert.strictEqual(s.action, 'pending');
});

test('only a "reviewed" coverage marker on the head marks the summary done, not the commits line alone', () => {
  const s = state({ comments: [comment(between(SHA_A, SHA_B), '2026-12-15T10:02:00Z')] });
  assert.strictEqual(s.done, false);
});

test('no review 30 minutes after the request has expired', () => {
  const s = state({ now: new Date('2026-12-15T10:31:00Z') });
  assert.strictEqual(s.done, false);
  assert.strictEqual(s.action, 'expired');
});

test('a clean full review (summary marker on the head, edited after the request) is done', () => {
  const s = state({ comments: [comment(coverage(SHA_B), '2026-12-15T10:11:00Z')] });
  assert.strictEqual(s.done, true);
  assert.strictEqual(s.via, 'summary');
});

test('a review on the head from before the request is not this round', () => {
  const s = state({ reviews: [review(SHA_B, '2026-12-15T09:00:00Z')] });
  assert.strictEqual(s.done, false);
  assert.strictEqual(s.action, 'pending');
});

test('a review of an older commit is not done', () => {
  const s = state({ reviews: [review(SHA_A, '2026-12-15T10:12:00Z')] });
  assert.strictEqual(s.done, false);
});

test('"Review limit reached ... wait 5 minutes" after the request is blocked, not clean: wait', () => {
  const s = state({ comments: [comment('> [!WARNING]\n> ## Review limit reached\n> Or wait 5 minutes and run it again.', '2026-12-15T10:18:00Z')] });
  assert.strictEqual(s.done, false);
  assert.ok(/Review limit reached/.test(s.blocked), s.blocked);
  assert.strictEqual(s.resetsAt, '2026-12-15T10:23:00.000Z');
  assert.strictEqual(s.action, 'wait');
});

test('a rate limit that resets far out hands off', () => {
  const s = state({ comments: [comment('Rate limit exceeded. Please wait 27 minutes and 3 seconds before requesting another review.', '2026-12-15T10:19:00Z')] });
  assert.strictEqual(s.action, 'handoff');
});

test('a limit whose reset has passed is re-triggered, up to the cap', () => {
  const body = 'Review rate limited. Please wait 2 minutes.';
  assert.strictEqual(state({ comments: [comment(body, '2026-12-15T10:05:00Z')] }).action, 'retrigger');
  assert.strictEqual(state({ comments: [comment(body, '2026-12-15T10:05:00Z')], retriggerCount: 2 }).action, 'capped');
});

test('"Action not completed" after the request is blocked', () => {
  const s = state({ comments: [comment('⚠️ Action not completed — something went wrong', '2026-12-15T10:02:00Z')] });
  assert.strictEqual(s.done, false);
  assert.ok(s.blocked);
});

test('a green CodeRabbit status that says "Review rate limited" (no comment at all) is blocked, not clean', () => {
  const s = state({ statuses: [{ description: 'Review rate limited', updated_at: '2026-12-15T10:03:00Z' }] });
  assert.strictEqual(s.done, false);
  assert.strictEqual(s.blocked, 'Review rate limited');
  assert.strictEqual(s.action, 'retrigger');
});

test('a limit notice from before the request does not block this round', () => {
  const s = state({ comments: [comment('Review limit reached. Wait 30 minutes.', '2026-12-15T09:00:00Z')] });
  assert.strictEqual(s.blocked, null);
  assert.strictEqual(s.action, 'pending');
});

test('a walkthrough that describes rate limiting in the PR is not a limit notice', () => {
  const walkthrough = [
    '<!-- walkthrough_start -->',
    '| **Staff group routes** <br> `StaffGroups.cs` | Adds a rate limit policy to every write; the review limit reached by a caller returns 429 in 5 minutes. |',
    '<!-- walkthrough_end -->',
  ].join('\n');
  const s = state({ comments: [comment(walkthrough, '2026-12-15T10:01:00Z')] });
  assert.strictEqual(s.blocked, null);
  assert.strictEqual(s.action, 'pending');
});

test('the reset time is read from the notice, not from other text in the comment', () => {
  const body = 'Walkthrough: the export runs every 90 minutes.\n\n> [!WARNING]\n> ## Rate limit exceeded\n> Please wait 4 minutes before requesting another review.';
  const s = state({ comments: [comment(body, '2026-12-15T10:18:00Z')] });
  assert.strictEqual(s.resetsAt, '2026-12-15T10:22:00.000Z');
  assert.strictEqual(s.blocked, 'Rate limit exceeded');
});

test('the automatic "Reviews paused" notice is not a block of a requested full review', () => {
  const body = '> [!NOTE]\n> ## Reviews paused\n>\n> CodeRabbit has automatically paused this review.\n> - `@coderabbitai review` to trigger a single review.';
  const s = state({ comments: [comment(body, '2026-12-15T10:01:00Z')] });
  assert.strictEqual(s.blocked, null);
  assert.strictEqual(s.action, 'pending');
});

test('the auto-incremental "Review skipped" notice is not a block of a requested full review', () => {
  const s = state({ comments: [comment('## Review skipped\n\nAuto incremental reviews are disabled on this repository.', '2026-12-15T10:01:00Z')] });
  assert.strictEqual(s.blocked, null);
  assert.strictEqual(s.action, 'pending');
});

// ═══════════════════════════════════════════════════════════════════
// check — gh injected, real git
// ═══════════════════════════════════════════════════════════════════

section('check: the whole decision for a PR (gh faked, git real)');

function withRemote(r) {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'envoy-final-review-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  r.git(['remote', 'add', 'origin', remote]);
  r.git(['push', '-q', 'origin', 'main', 'feature']);
  return remote;
}

function fakeGh({ head, reviews = [], comments = [], statuses = [], checks = [] }) {
  const lines = (items) => items.map((c) => JSON.stringify(c)).join('\n');
  return (args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return JSON.stringify({ headRefOid: head, baseRefName: 'main', reviews });
    }
    if (args[0] === 'api' && /issues\/\d+\/comments/.test(args[1])) return lines(comments);
    if (args[0] === 'api' && args[1].includes(`commits/${head}/statuses`)) return lines(statuses);
    if (args[0] === 'api' && args[1].includes(`commits/${head}/check-runs`)) return lines(checks);
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

test('a small fix-up after the review is not significant, with the numbers', () => {
  const r = makeRepo();
  r.write('app.js', r.app.replace('app 5 changed\n', 'app 5 fixed\n'));
  const head = r.commit('fix');
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head, reviews: [review(r.reviewed, '2026-12-15T09:00:00Z')] }) });
  assert.deepStrictEqual(Object.keys(got).sort(), [
    'changedFiles', 'headSha', 'lastReviewedSha', 'newFiles', 'ownChangedLines', 'reason', 'sensitiveHits', 'significant', 'warnings',
  ]);
  assert.strictEqual(got.lastReviewedSha, r.reviewed);
  assert.strictEqual(got.headSha, head);
  assert.strictEqual(got.ownChangedLines, 2);
  assert.strictEqual(got.significant, false);
});

test('main merged after the review is not significant', () => {
  const r = makeRepo();
  r.git(['checkout', '-q', 'main']);
  r.write('main.js', r.lines('main', 400));
  r.write('src/auth/main-only.js', 'x\n');
  r.commit('main grows');
  r.git(['checkout', '-q', 'feature']);
  r.git(['merge', '-q', '--no-edit', 'main']);
  const head = r.git(['rev-parse', 'HEAD']);
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head, reviews: [review(r.reviewed, '2026-12-15T09:00:00Z')] }) });
  assert.strictEqual(got.ownChangedLines, 0);
  assert.deepStrictEqual(got.newFiles, []);
  assert.deepStrictEqual(got.sensitiveHits, []);
  assert.strictEqual(got.significant, false);
});

test('a new own file after the review is significant', () => {
  const r = makeRepo();
  r.write('src/feature/new.js', 'export const x = 1;\n');
  const head = r.commit('new file');
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head, comments: [comment(coverage(r.reviewed), '2026-12-15T09:00:00Z')] }) });
  assert.strictEqual(got.significant, true);
  assert.deepStrictEqual(got.newFiles, ['src/feature/new.js']);
});

test('CodeRabbit already reviewed the head: nothing to do', () => {
  const r = makeRepo();
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head: r.reviewed, reviews: [review(r.reviewed, '2026-12-15T09:00:00Z')] }) });
  assert.strictEqual(got.significant, false);
  assert.ok(/reviewed the head/.test(got.reason), got.reason);
});

test('CodeRabbit commented but never finished a review: significant (the safe side)', () => {
  const r = makeRepo();
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head: r.reviewed, comments: [comment('> ## Review limit reached\n> Wait 20 minutes.', '2026-12-15T09:00:00Z')] }) });
  assert.strictEqual(got.lastReviewedSha, null);
  assert.strictEqual(got.significant, true);
  assert.ok(/never finished a review/.test(got.reason), got.reason);
});

test('no CodeRabbit comment or review on the PR (CodeRabbit not installed): not significant', () => {
  const r = makeRepo();
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head: r.reviewed }) });
  assert.strictEqual(got.lastReviewedSha, null);
  assert.strictEqual(got.significant, false);
  assert.ok(/no CodeRabbit review/.test(got.reason), got.reason);
});

test('a reviewed commit git cannot find is significant (the safe side)', () => {
  const r = makeRepo();
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head: r.reviewed, reviews: [review('d'.repeat(40), '2026-12-15T09:00:00Z')] }) });
  assert.strictEqual(got.significant, true);
  assert.ok(/not available/.test(got.reason), got.reason);
});

test('the CLAUDE.md section of the checked-out repo sets the threshold', () => {
  const r = makeRepo();
  r.write('CLAUDE.md', '## CodeRabbit Final Review\n\nlines: 1\nstack-sensitive-paths: no\n');
  r.write('app.js', r.app.replace('app 5 changed\n', 'app 5 fixed\n'));
  const head = r.commit('fix + config');
  withRemote(r);
  const got = fr.check(7, { cwd: r.dir, gh: fakeGh({ head, reviews: [review(r.reviewed, '2026-12-15T09:00:00Z')] }) });
  assert.strictEqual(got.significant, true);
  assert.ok(/more than 1\b/.test(got.reason), got.reason);
});

// ═══════════════════════════════════════════════════════════════════
// reviewed + CLI arguments
// ═══════════════════════════════════════════════════════════════════

section('reviewed: the requested round, read through gh (faked)');

test('a CodeRabbit check on the head titled "Review rate limited" after the request is blocked', () => {
  const got = fr.reviewed(7, {
    since: SINCE,
    now: NOW,
    gh: fakeGh({ head: SHA_B, checks: [{ description: 'Review rate limited', updated_at: '2026-12-15T10:04:00Z' }] }),
  });
  assert.strictEqual(got.headSha, SHA_B);
  assert.strictEqual(got.done, false);
  assert.strictEqual(got.blocked, 'Review rate limited');
});

test('a review on the head after the request is done', () => {
  const got = fr.reviewed(7, { since: SINCE, now: NOW, gh: fakeGh({ head: SHA_B, reviews: [review(SHA_B, '2026-12-15T10:09:00Z')] }) });
  assert.strictEqual(got.done, true);
});

test('parseArgs: check takes a PR number; reviewed needs --since', () => {
  assert.deepStrictEqual(fr.parseArgs(['check', '#12']), { command: 'check', pr: 12, since: null, retriggerCount: 0 });
  assert.strictEqual(fr.parseArgs(['reviewed', '12', '--since', SINCE, '--retrigger-count', '1']).retriggerCount, 1);
  assert.throws(() => fr.parseArgs(['reviewed', '12']), /--since/);
  assert.throws(() => fr.parseArgs(['review', '12']), /check or reviewed/);
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
