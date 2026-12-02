#!/usr/bin/env node
// ABOUTME: Tests lib/pr-evidence.js --pr-body: review evidence (layers, waivers) and the reversibility line for the PR body.
// ABOUTME: Uses temp git repos with a Migrations/ commit versus a plain commit; covers hotfix --verification and sanitising (#100 task-21).

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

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

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'lib', 'pr-evidence.js');
const { oneWayRules } = require(path.join(ROOT, 'lib', 'stack-loader'));

const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];

function git(dir, args) {
  return execFileSync('git', [...GIT_ID, ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commit(dir, rel, content, msg) {
  write(dir, rel, content);
  git(dir, ['add', '--', rel]);
  git(dir, ['commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

/**
 * main: A (root: App.csproj with EF + README)
 * feature (checked out): B (Migrations file), C (plain file)
 */
function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-evidence-')));
  git(dir, ['init', '-q', '-b', 'main']);
  write(dir, '.gitignore', '.envoy/\n');
  git(dir, ['add', '--', '.gitignore']);
  const A = commit(dir, 'App.csproj', '<Project><PackageReference Include="Microsoft.EntityFrameworkCore" /></Project>\n', 'A');
  git(dir, ['checkout', '-q', '-b', 'feature']);
  const B = commit(dir, 'src/Data/Migrations/001_Init.cs', '// migration\n', 'B');
  const C = commit(dir, 'src/Plain.cs', '// plain\n', 'C');
  return { dir, A, B, C };
}

/** A fresh repo for a test that commits, checks out or renames refs. */
function withFreshRepo(fn) {
  const repo = makeRepo();
  try {
    fn(repo);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
}

/**
 * The shared repo for tests that only write .envoy/ inputs: .envoy/ is
 * cleared before each use, and the repo stays at feature @ C.
 */
let sharedRepo = null;
function withRepo(fn) {
  if (!sharedRepo) sharedRepo = makeRepo();
  fs.rmSync(path.join(sharedRepo.dir, '.envoy'), { recursive: true, force: true });
  assert.strictEqual(git(sharedRepo.dir, ['rev-parse', 'HEAD']), sharedRepo.C, 'shared repo must not be mutated');
  fn(sharedRepo);
}
process.on('exit', () => {
  if (sharedRepo) fs.rmSync(sharedRepo.dir, { recursive: true, force: true });
});

function handoff(commitShas, extra = {}) {
  const h = {
    $schemaVersion: '1',
    issueNumber: 100,
    branch: 'feature',
    reviewStatus: 'approved',
    layers: [
      { name: 'tests', status: 'passed' },
      { name: 'ai-review', status: 'fixed', findings: 3, waived: 1, rejected: 1, note: 'two fixed' },
      { name: 'visual', status: 'skipped' },
    ],
    ...extra,
  };
  if (commitShas) h.commitShas = commitShas;
  return h;
}

function writeHandoff(dir, h) {
  write(dir, '.envoy/review/handoff-to-finalize.json', JSON.stringify(h, null, 2));
}

function finding(id, extra = {}) {
  return {
    id,
    source: 'code-reviewer',
    file: 'src/Plain.cs',
    line: 12,
    claim: 'null check missing',
    what: 'w',
    why: 'y',
    fix: 'f',
    ifSkipped: 's',
    level: 'concern',
    verdict: 'confirmed',
    tier: 'reflex',
    ...extra,
  };
}

function writeFindings(dir, findings) {
  write(dir, '.envoy/review/findings.json', JSON.stringify({
    $schemaVersion: '1', issueNumber: 100, branch: 'feature', pass: 1, findings,
  }, null, 2));
}

function run(dir, args, cwd = dir) {
  const r = spawnSync('node', [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Text of a `## <name>` section up to the next `## ` heading at line start. */
function sectionText(out, name) {
  const start = out.indexOf(`## ${name}\n`);
  if (start === -1) return null;
  const rest = out.slice(start + name.length + 4);
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}

const EF_MIGRATION_REASON = (() => {
  if (typeof oneWayRules !== 'function') return null;
  const rule = oneWayRules(['entity-framework']).find((r) => /Migrations/i.test(r.glob));
  return rule ? rule.reason : null;
})();

// ═══════════════════════════════════════════════════════════════════

section('output shape');

test('entity-framework has a Migrations one-way rule to test against', () => {
  assert.ok(EF_MIGRATION_REASON, 'stacks/entity-framework.md needs a **/Migrations/** one-way rule');
});

test('prints a leading blank line, ## Review evidence, then ## Reversibility; exit 0', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C]));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith('\n## Review evidence\n'), JSON.stringify(r.stdout.slice(0, 40)));
    assert.ok(r.stdout.indexOf('## Review evidence') < r.stdout.indexOf('## Reversibility'));
    assert.strictEqual((r.stdout.match(/^## /gm) || []).length, 2, 'exactly two headings');
  });
});

section('review evidence from the handoff and findings');

test('one line per layer with status and counts', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C]));
    const ev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Review evidence');
    assert.ok(/approved/.test(ev), ev);
    const lines = ev.split('\n');
    const tests = lines.filter((l) => /\btests\b/.test(l) && /passed/.test(l));
    assert.strictEqual(tests.length, 1, ev);
    const ai = lines.find((l) => /ai-review/.test(l));
    assert.ok(ai && /fixed/.test(ai) && /findings 3/.test(ai) && /waived 1/.test(ai) && /rejected 1/.test(ai), ai);
    assert.ok(/two fixed/.test(ai), 'note shown');
    assert.ok(lines.some((l) => /visual/.test(l) && /skipped/.test(l)), ev);
  });
});

test('waived findings are listed with id, file:line, claim and reason', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C]));
    writeFindings(dir, [
      finding('code-reviewer-1-1', { resolution: 'waived', waiverReason: 'covered by the integration test' }),
      finding('code-reviewer-1-2', { resolution: 'fixed', commitSha: 'abc1234', claim: 'fixed one' }),
      finding('code-reviewer-1-3', { verdict: 'rejected', resolution: 'open', claim: 'rejected one' }),
    ]);
    const ev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Review evidence');
    const line = ev.split('\n').find((l) => l.includes('code-reviewer-1-1'));
    assert.ok(line, ev);
    assert.ok(line.includes('src/Plain.cs:12'), line);
    assert.ok(line.includes('null check missing'), line);
    assert.ok(line.includes('covered by the integration test'), line);
    assert.ok(!ev.includes('code-reviewer-1-2'), 'fixed finding not listed as waived');
    assert.ok(!ev.includes('code-reviewer-1-3'), 'rejected finding not listed as waived');
  });
});

test('no waived findings says so', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C]));
    writeFindings(dir, [finding('code-reviewer-1-1', { resolution: 'fixed' })]);
    const ev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Review evidence');
    assert.ok(/waived[^\n]*none/i.test(ev), ev);
  });
});

test('an invalid findings.json still prints the layer lines and exits 0', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C]));
    write(dir, '.envoy/review/findings.json', '{ not json');
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(/ai-review/.test(ev) && /findings 3/.test(ev), ev);
    assert.ok(/findings file/i.test(ev), 'says the findings file could not be read');
  });
});

test('an invalid handoff prints a short line, still computes reversibility, exits 0', () => {
  withRepo(({ dir }) => {
    write(dir, '.envoy/review/handoff-to-finalize.json', '{ broken');
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/handoff/i.test(sectionText(r.stdout, 'Review evidence')), r.stdout);
    assert.ok(/^(two-way|one-way: )/m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

section('reversibility from the handoff commit range');

test('two-way when the commit range touches only plain files', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C]));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(/^two-way$/m.test(rev), rev);
    assert.ok(!/one-way/.test(rev), rev);
  });
});

test('one-way with the reason from the matching glob (newest-first commitShas)', () => {
  withRepo(({ dir, B, C }) => {
    writeHandoff(dir, handoff([C, B]));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(rev.split('\n').some((l) => l.startsWith(`one-way: ${EF_MIGRATION_REASON}`)), rev);
    assert.ok(rev.includes('src/Data/Migrations/001_Init.cs'), 'names the matching file');
  });
});

test('one-way also with oldest-first commitShas', () => {
  withRepo(({ dir, B, C }) => {
    writeHandoff(dir, handoff([B, C]));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(rev.split('\n').some((l) => l.startsWith(`one-way: ${EF_MIGRATION_REASON}`)), rev);
  });
});

test('a range with the root commit works (no parent)', () => {
  withRepo(({ dir, A }) => {
    writeHandoff(dir, handoff([A]));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/^two-way$/m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

test('missing commitShas falls back to merge-base with main', () => {
  withRepo(({ dir }) => {
    writeHandoff(dir, handoff(null));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(rev.split('\n').some((l) => l.startsWith(`one-way: ${EF_MIGRATION_REASON}`)), rev);
  });
});

section('a handoff for another branch is ignored (#100 code-review)');

test('a handoff whose branch is not the current branch is ignored; the merge-base fallback runs', () => {
  withRepo(({ dir, C }) => {
    // [C] alone is two-way; the merge-base range (B, C) is one-way, so the
    // result shows which range was used.
    writeHandoff(dir, handoff([C], { branch: 'other-branch' }));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(/Review handoff is for branch other-branch, not feature; ignored\./.test(ev), ev);
    assert.ok(!/Layers:/.test(ev), `no layer evidence from a stale handoff:\n${ev}`);
    const rev = sectionText(r.stdout, 'Reversibility');
    assert.ok(rev.split('\n').some((l) => l.startsWith(`one-way: ${EF_MIGRATION_REASON}`)), rev);
  });
});

test('a handoff whose branch matches the current branch is used as before', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C], { branch: 'feature' }));
    const r = run(dir, ['--pr-body', dir]);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(/Layers:/.test(ev) && !/ignored/.test(ev), ev);
    assert.ok(/^two-way$/m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

test('a handoff on a detached HEAD (branch cannot be read) is ignored', () => {
  withFreshRepo(({ dir, C }) => {
    git(dir, ['checkout', '-q', '--detach', C]);
    writeHandoff(dir, handoff([C]));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(/Review handoff is for branch feature/.test(ev) && /ignored/.test(ev), ev);
    assert.ok(!/Layers:/.test(ev), ev);
  });
});

test('a handoff with an empty branch on a detached HEAD is still ignored (empty never matches empty)', () => {
  withFreshRepo(({ dir, C }) => {
    git(dir, ['checkout', '-q', '--detach', C]);
    writeHandoff(dir, handoff([C], { branch: '' }));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(/could not be read; ignored/.test(ev), ev);
    assert.ok(!/Layers:/.test(ev), ev);
  });
});

test('a handoff in a non-git directory is ignored, both sections print, exit 0', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-evidence-nogit-handoff-')));
  try {
    writeHandoff(dir, handoff(['abc1234']));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(/ignored/.test(ev) && !/Layers:/.test(ev), ev);
    assert.ok(r.stdout.includes('## Reversibility'), r.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fallback is two-way on a branch with only plain changes', () => {
  withFreshRepo(({ dir }) => {
    git(dir, ['checkout', '-q', '-b', 'feature2', 'main']);
    commit(dir, 'src/Other.cs', '// other\n', 'D');
    writeHandoff(dir, handoff([]));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(/^two-way$/m.test(rev), rev);
  });
});

test('an option-shaped or unknown SHA is never passed to git as an option; falls back', () => {
  withRepo(({ dir }) => {
    const marker = path.join(dir, 'pwned.txt');
    writeHandoff(dir, handoff([`--output=${marker}`, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']));
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(marker), 'no file written by an injected git option');
    assert.ok(sectionText(r.stdout, 'Reversibility').split('\n').some((l) => l.startsWith('one-way: ')), r.stdout);
  });
});

test('several one-way reasons: first on the one-way: line, the others listed below', () => {
  withFreshRepo(({ dir, B }) => {
    const D = commit(dir, 'src/Data/AppDbContext.cs', '// context\n', 'D');
    const rules = oneWayRules(['entity-framework']);
    const ctx = rules.find((r) => /DbContext/.test(r.glob));
    assert.ok(ctx, 'entity-framework needs a DbContext one-way rule');
    writeHandoff(dir, handoff([D, B]));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    const lines = rev.split('\n');
    const first = lines.findIndex((l) => l.startsWith('one-way: '));
    assert.ok(first !== -1, rev);
    assert.strictEqual(lines.filter((l) => l.startsWith('one-way: ')).length, 1, 'one one-way: line');
    assert.ok(lines[first].includes(EF_MIGRATION_REASON), 'first matching rule chosen');
    assert.ok(/first matching rule/i.test(rev), 'says which reason it chose');
    assert.ok(lines.slice(first + 1).some((l) => l.includes(ctx.reason)), rev);
  });
});

test('a long commit range is ordered without pairwise git calls (40 SHAs in a few seconds)', () => {
  withFreshRepo(({ dir, B }) => {
    const shas = [B];
    for (let i = 0; i < 40; i++) shas.push(commit(dir, `src/f${i}.cs`, `// ${i}\n`, `n${i}`));
    const { changedFiles } = require(SCRIPT);
    const started = Date.now();
    const files = changedFiles(dir, { commitShas: shas.slice().reverse() });
    const ms = Date.now() - started;
    assert.ok(files.includes('src/Data/Migrations/001_Init.cs') && files.includes('src/f39.cs'), JSON.stringify(files));
    assert.ok(ms < 3000, `took ${ms}ms`);
  });
});

test('a valid-JSON handoff of the wrong shape (null) prints a line and keeps reversibility', () => {
  withRepo(({ dir }) => {
    write(dir, '.envoy/review/handoff-to-finalize.json', 'null');
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/handoff/i.test(sectionText(r.stdout, 'Review evidence')), r.stdout);
    assert.ok(/^one-way: /m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

test('one unresolvable SHA does not shrink the range: the merge-base fallback runs', () => {
  withRepo(({ dir, C }) => {
    // C alone is two-way; the Migrations commit B lies outside the survivors.
    writeHandoff(dir, handoff([C, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(rev.split('\n').some((l) => l.startsWith(`one-way: ${EF_MIGRATION_REASON}`)), rev);
  });
});

test('a shallow clone never diffs against the empty tree', () => {
  withRepo(({ dir, C }) => {
    const shallow = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-evidence-shallow-')));
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'feature', `file://${dir}`, shallow], { stdio: 'ignore' });
      assert.strictEqual(git(shallow, ['rev-parse', '--is-shallow-repository']), 'true');
      writeHandoff(shallow, handoff([C]));
      const rev = sectionText(run(shallow, ['--pr-body', shallow]).stdout, 'Reversibility');
      assert.ok(!/one-way/.test(rev), `C alone touches no one-way file, the whole tree must not be diffed:\n${rev}`);
      assert.ok(!rev.includes('Migrations'), rev);
    } finally {
      fs.rmSync(shallow, { recursive: true, force: true });
    }
  });
});

test('after origin/main and main, the fallback tries origin/HEAD', () => {
  withFreshRepo(({ dir }) => {
    git(dir, ['branch', '-m', 'main', 'trunk']);
    git(dir, ['update-ref', 'refs/remotes/origin/trunk', 'trunk']);
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
    writeHandoff(dir, handoff(null));
    const rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(rev.split('\n').some((l) => l.startsWith(`one-way: ${EF_MIGRATION_REASON}`)), rev);
  });
});

test('tests, docs and plain queries are two-way in a JWT + PostgreSQL project; a signing key is one-way', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-evidence-narrow-')));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    write(dir, '.gitignore', '.envoy/\n');
    git(dir, ['add', '--', '.gitignore']);
    commit(dir, 'Api.csproj', '<Project><PackageReference Include="Npgsql" /><PackageReference Include="Microsoft.AspNetCore.Authentication.JwtBearer" /></Project>\n', 'root');
    git(dir, ['checkout', '-q', '-b', 'feature']);
    commit(dir, 'src/Auth/JwtServiceTests.cs', '// t\n', 't');
    commit(dir, 'docs/jwt.md', '# jwt\n', 'd');
    const Q = commit(dir, 'db/queries/report.sql', 'select 1;\n', 'q');
    writeHandoff(dir, handoff(null));
    let rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(/^two-way$/m.test(rev), rev);
    const K = commit(dir, 'config/keys/signing.pem', 'key\n', 'k');
    writeHandoff(dir, handoff([K, Q]));
    rev = sectionText(run(dir, ['--pr-body', dir]).stdout, 'Reversibility');
    assert.ok(/^one-way: /m.test(rev), `positive control (stacks detected):\n${rev}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

section('hotfix: --verification instead of a handoff');

test('the verification file content is the evidence; reversibility still computed', () => {
  withRepo(({ dir }) => {
    write(dir, '.envoy/hotfix/verification.md', 'Ran: npm test\nResult: PASS (42 tests)\n');
    const r = run(dir, ['--pr-body', dir, '--verification', '.envoy/hotfix/verification.md']);
    assert.strictEqual(r.status, 0, r.stderr);
    const ev = sectionText(r.stdout, 'Review evidence');
    assert.ok(ev.includes('Result: PASS (42 tests)'), ev);
    assert.ok(/^`{3,}$/m.test(ev), 'verification content is fenced');
    assert.ok(/^one-way: /m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

test('a missing verification file prints a line and exits 0', () => {
  withRepo(({ dir }) => {
    const r = run(dir, ['--pr-body', dir, '--verification', '.envoy/hotfix/nope.md']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/verification/i.test(sectionText(r.stdout, 'Review evidence')), r.stdout);
  });
});

test('a --verification path that is a directory prints the not-found line, keeps reversibility, exits 0', () => {
  withRepo(({ dir }) => {
    fs.mkdirSync(path.join(dir, '.envoy/hotfix'), { recursive: true });
    const r = run(dir, ['--pr-body', dir, '--verification', '.envoy/hotfix']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/Verification file not found/.test(sectionText(r.stdout, 'Review evidence')), r.stdout);
    assert.ok(/^one-way: /m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

section('no handoff and no verification');

test('prints "No review evidence recorded", computes reversibility, exits 0', () => {
  withRepo(({ dir }) => {
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/No review evidence recorded/.test(sectionText(r.stdout, 'Review evidence')), r.stdout);
    assert.ok(/^one-way: /m.test(sectionText(r.stdout, 'Reversibility')), r.stdout);
  });
});

test('a non-git directory still prints both sections and exits 0', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-evidence-nogit-')));
  try {
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('## Review evidence') && r.stdout.includes('## Reversibility'), r.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

section('sanitising untrusted text');

test('control/bidi characters are stripped, newlines collapsed, backticks cannot close the fence', () => {
  withRepo(({ dir, C }) => {
    writeHandoff(dir, handoff([C], {
      layers: [{ name: 'tests\n## injected-layer', status: 'passed', note: 'ok‮<script>' }],
    }));
    writeFindings(dir, [finding('code-reviewer-1-1', {
      resolution: 'waived',
      waiverReason: 'fine\u0007 ```\n## injected <img src=x onerror=alert(1)>⁦ done',
      claim: `home ${os.homedir()}/secret`,
    })]);
    const r = run(dir, ['--pr-body', dir]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(!/[\u0007‮⁦]/.test(r.stdout), 'control and bidi characters stripped');
    assert.strictEqual((r.stdout.match(/^## /gm) || []).length, 2, `no injected headings:\n${r.stdout}`);
    assert.ok(!r.stdout.includes(os.homedir()), 'home dir redacted');
    const ev = sectionText(r.stdout, 'Review evidence');
    const m = ev.match(/^(`{3,})\n([\s\S]*?)\n\1$/m);
    assert.ok(m, `evidence is one fenced block:\n${ev}`);
    assert.ok(m[1].length > 3, 'fence longer than the backtick run in the reason');
    assert.ok(m[2].includes('<img src=x'), 'untrusted HTML stays inside the fence');
    const waived = m[2].split('\n').find((l) => l.includes('code-reviewer-1-1'));
    assert.ok(waived.includes('done'), 'waiver reason collapsed onto its one line');
  });
});

section('usage errors exit 2');

test('no arguments exits 2', () => {
  withRepo(({ dir }) => {
    assert.strictEqual(run(dir, []).status, 2);
  });
});

test('--pr-body without a directory exits 2', () => {
  withRepo(({ dir }) => {
    assert.strictEqual(run(dir, ['--pr-body']).status, 2);
  });
});

test('--verification without a file exits 2', () => {
  withRepo(({ dir }) => {
    assert.strictEqual(run(dir, ['--pr-body', dir, '--verification']).status, 2);
  });
});

test('an unknown flag exits 2', () => {
  withRepo(({ dir }) => {
    assert.strictEqual(run(dir, ['--pr-body', dir, '--bogus']).status, 2);
  });
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
