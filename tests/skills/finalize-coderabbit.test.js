#!/usr/bin/env node
/**
 * Finalize CodeRabbit step — contract tests.
 *
 * Guards the #25 fix: finalize's CodeRabbit poll/advance gates must route through
 * lib/pr-status.js (GraphQL unresolved-thread count + rate-limit), NOT a REST-only
 * comment count that misses inline review threads.
 *
 * Since #94 the wait itself lives in lib/pr-poll.js (one backgrounded Bash call,
 * Claude re-invoked on exit), so the pr-status / unresolvedThreads / rateLimit
 * assertions target the lib, and both step files must be free of foreground waits.
 *
 * Run: node tests/skills/finalize-coderabbit.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const REPO_ROOT = path.join(__dirname, '..', '..');
const STEP = path.join(REPO_ROOT, 'skills', 'finalize', 'steps', 'coderabbit.md');
const CI_STEP = path.join(REPO_ROOT, 'skills', 'finalize', 'steps', 'ci.md');
const POLLER = path.join(REPO_ROOT, 'lib', 'pr-poll.js');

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

const md = fs.readFileSync(STEP, 'utf8');
const ciMd = fs.readFileSync(CI_STEP, 'utf8');
const poller = fs.existsSync(POLLER) ? fs.readFileSync(POLLER, 'utf8') : '';

section('finalize CodeRabbit wait routes through lib/pr-poll.js -> pr-status.js (#25, #94)');

test('lib/pr-poll.js exists', () => {
  assert.ok(poller.length > 0, 'lib/pr-poll.js must exist');
});

test('pr-poll.js uses lib/pr-status.js getSnapshot as the status source', () => {
  assert.ok(/pr-status(\.js)?['"]/.test(poller), 'pr-poll.js must require lib/pr-status.js');
  assert.ok(/getSnapshot/.test(poller), 'pr-poll.js must probe via getSnapshot');
});

test('pr-poll.js gates on GraphQL-derived unresolvedThreads', () => {
  assert.ok(/unresolvedThreads/.test(poller), 'the settle gate must use the unresolvedThreads snapshot field');
});

test('pr-poll.js honors CodeRabbit rate-limit state via shouldReTrigger', () => {
  assert.ok(/rateLimit/.test(poller), 'polling must consult the rateLimit snapshot so a rate-limited review is not read as "clean"');
  assert.ok(/coderabbit-retrigger(\.js)?['"]/.test(poller) && /shouldReTrigger/.test(poller),
    'the rate-limit decision must come from lib/coderabbit-retrigger.js shouldReTrigger');
});

test('coderabbit.md still names pr-status.js, unresolvedThreads and rateLimit for the Step 8 re-check', () => {
  assert.ok(/pr-status\.js/.test(md));
  assert.ok(/unresolvedThreads/.test(md));
  assert.ok(/rateLimit/.test(md));
});

test('no REST-only coderabbit comment-count is the sole advance signal', () => {
  assert.ok(
    !/select\(\s*\.user\.login\s*==\s*"coderabbitai"\s*\)\]\s*\|\s*length/.test(md),
    'the REST comment-count poll expression must be removed as the advance signal'
  );
});

test('each poll block self-derives PR_NUMBER (separate shell invocations)', () => {
  const defs = md.match(/PR_NUMBER=\$\(jq -r '\.prNumber \/\/ empty' \.envoy\/finalize\/state\.json\)/g) || [];
  assert.ok(
    defs.length >= 2,
    `both the background wait and the re-poll block must derive PR_NUMBER in their own shell; found ${defs.length}`
  );
});

test('the Step 8 probe is non-fatal and checks for an empty snapshot before jq', () => {
  assert.ok(/SNAP=\$\(\$PR_STATUS "\$PR_NUMBER" 2>\/dev\/null \|\| true\)/.test(md),
    'a failing pr-status probe must not abort the step (needs "2>/dev/null || true")');
  assert.ok(/if \[ -z "\$SNAP" \]/.test(md), 'jq must be gated behind an explicit -z "$SNAP" check');
});

section('both step files wait in the background, not in the foreground (#94)');

for (const [name, body] of [['coderabbit.md', md], ['ci.md', ciMd]]) {
  test(`${name} contains no sleep`, () => {
    assert.ok(!/sleep/i.test(body), `${name} must not contain "sleep" — waits go through lib/pr-poll.js`);
  });

  test(`${name} waits via pr-poll.js with run_in_background: true`, () => {
    assert.ok(body.includes('node "$ENVOY_ROOT/lib/pr-poll.js" "$PR_NUMBER" --target'),
      `${name} must call the poller via "$ENVOY_ROOT/lib/pr-poll.js"`);
    assert.ok(/run_in_background: true/.test(body), `${name} must run the poller with run_in_background: true`);
  });

  test(`${name} branches on every poller exit code`, () => {
    for (const code of [0, 1, 2, 3]) {
      assert.ok(new RegExp(`\\*\\*Exit ${code}\\b`).test(body), `${name} must handle exit ${code}`);
    }
  });
}

test('ci.md bounded full-ci re-poll waits on coderabbit when the NOT READY reason names CodeRabbit', () => {
  const sec = ciMd.slice(ciMd.indexOf('**Bounded re-poll'));
  assert.ok(/--target coderabbit/.test(sec), 'a ci-target wait settles at once when only the gate is red, so the re-poll must wait on coderabbit');
});

test('ci.md bounded re-poll passes --retrigger-count and treats any poller result as spacing', () => {
  const sec = ciMd.slice(ciMd.indexOf('**Bounded re-poll'), ciMd.indexOf('ready except full-suite run'));
  assert.ok(/--target coderabbit --retrigger-count "\$RETRIGGER_COUNT"/.test(sec), 'coderabbit re-poll must pass the retrigger count');
  assert.ok(/any exit code[^\n]*spacing/i.test(sec), 'must say any exit code / settle reason only counts as spacing');
});

test('poller exit 3 means persistently unavailable: neither step file re-runs the wait on exit 3', () => {
  for (const [name, body] of [['coderabbit.md', md], ['ci.md', ciMd]]) {
    const line = body.split('\n').find((l) => /\*\*Exit 3/.test(l)) || '';
    const para = body.slice(body.indexOf(line), body.indexOf(line) + 500).split('\n- ')[0];
    assert.ok(/3 consecutive/.test(para), `${name} exit 3 must say the poller already tolerated failures`);
    assert.ok(!/re-run the background\s+wait once/i.test(para), `${name} must not re-run the wait on exit 3`);
  }
});

test('Step 8 spaces each of the 3 confirmations with a background pr-poll coderabbit call', () => {
  const step8 = md.slice(md.indexOf('### Step 8'));
  const para = step8.slice(step8.indexOf('confirmed 3 consecutive'), step8.indexOf('```bash', step8.indexOf('confirmed 3 consecutive')));
  assert.ok(/pr-poll\.js[^\n]*--target coderabbit/.test(para), 'confirmations must be spaced by pr-poll.js --target coderabbit');
  assert.ok(/run_in_background: true/.test(para));
});

test('both spacing calls pass a short --deadline so a missing CodeRabbit cannot hold them for 22 minutes', () => {
  const step8 = md.slice(md.indexOf('### Step 8'));
  const s8 = step8.slice(step8.indexOf('confirmed 3 consecutive'), step8.indexOf('```bash', step8.indexOf('confirmed 3 consecutive')));
  const repoll = ciMd.slice(ciMd.indexOf('**Bounded re-poll'), ciMd.indexOf('ready except full-suite run'));
  for (const [name, sec] of [['coderabbit.md Step 8', s8], ['ci.md bounded re-poll', repoll]]) {
    assert.ok(/pr-poll\.js[^`]*--target coderabbit[^`]*--deadline 180/.test(sec), `${name} spacing call must pass --deadline 180`);
  }
});

test('finalize SKILL.md frontmatter does not use context: fork (background waits need the main session)', () => {
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'finalize', 'SKILL.md'), 'utf8');
  const fm = (skill.match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
  assert.ok(fm.length > 0, 'SKILL.md must have frontmatter');
  assert.ok(!/^context:\s*fork/m.test(fm), 'finalize must not fork: a forked skill is not reliably re-invoked when its run_in_background call exits');
});

test('CLAUDE.md context: fork bullet says why review and finalize do not fork', () => {
  const claude = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
  const line = claude.split('\n').find((l) => l.includes('`context: fork`')) || '';
  assert.ok(!/\(review\)/.test(line), 'review is no longer the fork example (#100 task-14)');
  assert.ok(/review does not fork/i.test(line) && /AskUserQuestion|asks the user/i.test(line), 'must say review does not fork because Layer 1 asks the user');
  assert.ok(/finalize/i.test(line) && /background/i.test(line) && /main session/i.test(line), 'must explain finalize waits via background Bash and needs the main session');
});

test('coderabbit.md polls --target coderabbit; ci.md polls --target ci', () => {
  assert.ok(/--target coderabbit/.test(md));
  assert.ok(/--target ci/.test(ciMd));
});

test('coderabbit.md documents every settle reason, including "ended" (run finished without success)', () => {
  for (const r of ['settled: unresolved=N', 'settled: clean', 'settled: ended', 'settled: retrigger', 'settled: capped']) {
    assert.ok(md.includes(r), `missing ${r}`);
  }
});

test('coderabbit.md says old unresolved threads wait for a review of the new head', () => {
  assert.ok(/head commit/i.test(md) && /earlier review/i.test(md), 'explain that leftover threads do not settle the wait');
});

section('finalize Step 3 checks each review thread against the Envoy review findings (#100 copilot-review)');

const CR_SKILL = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'coderabbit-pr-review', 'SKILL.md'), 'utf8');

function stepSlice(text, n) {
  const start = text.search(new RegExp(`^### Step ${n}:`, 'm'));
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const end = rest.search(/^### Step \d+:/m);
  return end >= 0 ? text.slice(start, start + 1 + end) : text.slice(start);
}

const step3 = stepSlice(md, 3);
const step5 = stepSlice(md, 5);
const step7 = stepSlice(md, 7);
const MATCH_CMD = 'node "$ENVOY_ROOT/lib/review-findings.js" match . "<path>" <line>';

function crMatchSection() {
  const start = CR_SKILL.search(/^#### Check each comment against the Envoy review findings/m);
  const end = CR_SKILL.search(/^### Step 4\b/m);
  return start >= 0 && end > start ? CR_SKILL.slice(start, end) : '';
}

function finalizeMatchSection() {
  const start = step3.search(/^#### Check each review thread against the Envoy review findings/m);
  if (start < 0) return '';
  const bodyStart = step3.indexOf('\n', start) + 1;
  const rest = step3.slice(bodyStart);
  const end = rest.search(/^(#### |\*\*3|### )/m);
  return end >= 0 ? step3.slice(start, bodyStart + end) : step3.slice(start);
}

test('Step 3 lists every unresolved review thread with the ids, path and line the check needs', () => {
  assert.ok(/reviewThreads/.test(step3) && /isResolved/.test(step3), 'Step 3 enumerates unresolved threads via GraphQL reviewThreads');
  for (const f of ['databaseId', 'path', 'line', 'login']) assert.ok(step3.includes(f), `the listing returns ${f}`);
});

test('Step 3 runs review-findings.js match through $ENVOY_ROOT before a thread enters the fix list', () => {
  const m = step3.indexOf(MATCH_CMD);
  assert.ok(m >= 0, `Step 3 must run ${MATCH_CMD}`);
  const add = step3.search(/into ONE combined fix list/);
  assert.ok(add >= 0 && m < add, 'the match check sits before the combine sentence');
  assert.ok(/\.envoy\/review\/findings\.json/.test(step3), 'guarded by .envoy/review/findings.json');
});

test('the match command block carries the ENVOY_ROOT guard', () => {
  const blocks = step3.match(/```bash\n[\s\S]*?```/g) || [];
  const blk = blocks.find((b) => b.includes(MATCH_CMD));
  assert.ok(blk, 'a bash block runs the match command');
  assert.ok(blk.includes('ENVOY_ROOT="<plugin root from SKILL.md>"'), 'sets ENVOY_ROOT');
  assert.ok(blk.includes(': "${ENVOY_ROOT:?'), 'guards with :?');
  assert.ok(blk.includes(`case "$ENVOY_ROOT" in '<'*|*'$'*|/..*)`), 'rejects the placeholder');
});

test('the check covers threads from any bot, CodeRabbit or Copilot', () => {
  const t = finalizeMatchSection();
  assert.ok(t, 'the finalize match subsection must exist in Step 3');
  assert.ok(/CodeRabbit/.test(t) && /Copilot/.test(t), 'names CodeRabbit and Copilot');
});

test('a same-defect hit is replied to, resolved and kept out of the fix list', () => {
  const t = finalizeMatchSection();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/Checked during the Envoy review: /.test(t), 'reply prefix');
  assert.ok(/same defect/i.test(flat), 'same defect named');
  assert.ok(/resolve/i.test(flat), 'resolves the thread');
  assert.ok(/out of the fix list/i.test(flat), 'kept out of the fix list');
  assert.ok(/jq -n --arg body/.test(t) && /--input -/.test(t), 'body through jq --arg and --input -');
  assert.ok(/<<'EOF'/.test(t), 'reason through a quoted heredoc');
  assert.ok(!/--field body="[^"\n]*Checked during the Envoy review/.test(t), 'never a double-quoted --field body');
});

test('a different defect, unsure, or a non-zero exit puts the thread into the fix list', () => {
  const flat = finalizeMatchSection().replace(/\s+/g, ' ');
  assert.ok(/different defect/i.test(flat) && /unsure/i.test(flat), 'different defect / unsure');
  assert.ok(/non-zero exit/i.test(flat), 'non-zero exit');
  assert.ok(/into the fix list/i.test(flat), 'goes into the fix list');
  assert.ok(/neither `line` nor `originalLine`/.test(flat), 'only a thread with neither line nor originalLine gets no match and goes to the fix list');
});

test('matched threads are not handled twice: Step 5 leaves them out of FINDINGS_JSON, Step 7 does not reply or resolve them again', () => {
  const f5 = step5.replace(/\s+/g, ' ');
  const f7 = step7.replace(/\s+/g, ' ');
  assert.ok(/FINDINGS_JSON/.test(f5) && /Envoy review/i.test(f5) && /not in/i.test(f5), 'Step 5 excludes matched threads from FINDINGS_JSON');
  assert.ok(/Envoy review/i.test(f7) && /(do not|never) (reply|resolve)[^.]*again/i.test(f7), 'Step 7 skips matched threads');
});

test('an empty fix list after the check skips Steps 4–7 and goes to Step 8', () => {
  const flat = step3.replace(/\s+/g, ' ');
  assert.ok(/fix list is empty/i.test(flat) && /Step 8/.test(flat) && /Steps 4–7/.test(flat), 'empty list → Step 8');
});

test('the listing marks bot authors by __typename, and only bot threads enter the combined fix list', () => {
  assert.ok(/author \{ login __typename \}/.test(step3), 'the listing returns author __typename');
  const flat = step3.replace(/\s+/g, ' ');
  const combine = flat.slice(flat.search(/into ONE combined fix list/) - 200, flat.search(/into ONE combined fix list/));
  assert.ok(/bot thread/i.test(combine), 'the combine sentence gathers bot threads only');
  assert.ok(!/\(from 3a\)/.test(combine), 'the threads come from the 3c listing, not 3a');
  assert.ok(/human reviewer[^.]*(stay|stays|kept) out of (this|the fix) list/i.test(flat), 'human threads stay out of the fix list');
});

test('every bash block in finalize coderabbit.md and coderabbit-pr-review SKILL.md that uses $OWNER or $REPO sets them first', () => {
  const SETTER = 'OWNER=$(gh repo view --json owner -q .owner.login) && REPO=$(gh repo view --json name -q .name) || exit 1';
  const bad = [];
  let count = 0;
  for (const [rel, text] of [['skills/finalize/steps/coderabbit.md', md], ['skills/coderabbit-pr-review/SKILL.md', CR_SKILL]]) {
    const re = /```bash\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text))) {
      const lines = m[1].split('\n').map((l) => l.trim());
      const use = lines.findIndex((l) => /\$\{?(OWNER|REPO)\b/.test(l) && l !== SETTER);
      if (use < 0) continue;
      count++;
      const set = lines.indexOf(SETTER);
      if (set < 0 || set > use) bad.push(`${rel}: ${lines[use]}`);
    }
  }
  assert.ok(count >= 6, `expected the reply/resolve/list blocks, found ${count}`);
  assert.deepStrictEqual(bad, [], 'each block must set OWNER and REPO before it uses them');
});

test('outdated threads fall back to the original line in both listings', () => {
  assert.ok(/originalLine/.test(step3) && /line: \(\.comments\.nodes\[0\]\.line \/\/ \.comments\.nodes\[0\]\.originalLine\)/.test(step3),
    'finalize 3c listing uses line // originalLine');
  assert.ok(/\.line \/\/= \.original_line/.test(CR_SKILL), 'coderabbit-pr-review Step 1 falls back with .line //= .original_line');
  const crFlat = crMatchSection().replace(/\s+/g, ' ');
  assert.ok(/neither a `line` nor an `original_line`/.test(crFlat), 'coderabbit-pr-review: only a comment with neither gets no match');
});

test('every bash block in skills/finalize/steps/*.md that uses $PR_NUMBER sets and guards it first', () => {
  const SET = "PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)";
  const GUARD = ': "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"';
  const dir = path.join(REPO_ROOT, 'skills', 'finalize', 'steps');
  const bad = [];
  let count = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const re = /```[^\n]*\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text))) {
      const lines = m[1].split('\n').map((l) => l.trim());
      const use = lines.findIndex((l) => l !== SET && l !== GUARD && /\$\{?PR_NUMBER\b/.test(l));
      if (use < 0) continue;
      count++;
      const set = lines.indexOf(SET);
      if (set < 0 || set > use || lines[set + 1] !== GUARD) bad.push(`${f}: ${lines[use]}`);
    }
  }
  assert.ok(count >= 8, `expected the finalize blocks that use $PR_NUMBER, found ${count}`);
  assert.deepStrictEqual(bad, [], 'set PR_NUMBER from state.json and guard it with :? before its first use');
});

test('the finalize and coderabbit-pr-review match rules stay identical (pinned sentences)', () => {
  const cr = crMatchSection().replace(/\s+/g, ' ');
  const fz = finalizeMatchSection().replace(/\s+/g, ' ');
  const shared = [
    'The command prints the rejected or waived finding on the same file within 5 lines as JSON, or nothing.',
    'It prints nothing (exit 0) when the file is missing or the comment has no line.',
    'A nearby line is not proof that it is the same defect.',
    "use the finding's `reason` (rejected) or `waiverReason` (waived).",
    'Never treat stderr output as a hit.',
    'The reason is free text. Never put it inside a double-quoted shell string.',
    'jq -n --arg body "Checked during the Envoy review: $REASON" \'{body: $body}\'',
    '**Hit (exit 0, JSON on stdout):**',
    '**Same defect:**',
    '**Different defect, or unsure:** treat it as no match.',
    '**Non-zero exit** (corrupt or invalid findings file): treat it as no match.',
  ];
  for (const line of shared) {
    assert.ok(cr.includes(line), `coderabbit-pr-review lost: ${line}`);
    assert.ok(fz.includes(line), `finalize lost: ${line}`);
  }
  assert.ok(/coderabbit-pr-review/.test(fz), 'finalize names the coderabbit-pr-review section it mirrors');
});

test('finalize step files use $PR_NUMBER, never the <pr-number> placeholder', () => {
  for (const f of ['ci.md', 'coderabbit.md', 'verify.md']) {
    const t = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'finalize', 'steps', f), 'utf8');
    assert.ok(!t.includes('<pr-number>'), `skills/finalize/steps/${f} must not contain <pr-number>`);
  }
});

section('finalize waits for Copilot too (Copilot has no check run)');

test('Step 3a also runs a background --target copilot wait and documents its settle reasons', () => {
  const s3a = md.slice(md.indexOf('**3a.'), md.indexOf('**3b.'));
  assert.ok(/--target copilot/.test(s3a), 'Step 3a must run pr-poll.js --target copilot');
  assert.ok(/run_in_background/.test(s3a), 'the Copilot wait must be a background call');
  for (const r of ['settled: not requested', 'settled: unresolved=N', 'settled: clean', 'settled: ended']) {
    assert.ok(s3a.includes(r), `Step 3a must document the Copilot "${r}" line`);
  }
});

test('Step 3a says what happens to the Copilot wait on a CodeRabbit handoff, unavailable or retrigger', () => {
  const s3a = md.slice(md.indexOf('**3a.'), md.indexOf('**3b.'));
  assert.ok(/handoff[^.]*Copilot|Copilot[^.]*handoff/i.test(s3a), 'say what happens to the Copilot job when CodeRabbit hands off');
  assert.ok(/retrigger[^.]*Copilot|Copilot[^.]*retrigger/i.test(s3a), 'say whether a CodeRabbit retrigger re-runs the Copilot wait');
});

test('Step 8 always starts the Copilot spacing wait, and the next-cycle rule names Copilot threads', () => {
  const s8 = md.slice(md.indexOf('completion signal pattern'));
  assert.ok(!/did not end as `settled: not requested`/.test(s8), 'no condition on an earlier Step 3a run');
  assert.ok(/If either CodeRabbit or Copilot threads or CI failures remain|CodeRabbit or Copilot threads/.test(md.slice(md.indexOf('ENVOY_LOOP_COMPLETE'))), 'the cycle-2+ rule must name Copilot threads');
});

test('the loop-complete check counts Copilot threads too', () => {
  assert.ok(/\.copilot\.unresolvedThreads/.test(md), 'the Step 8 check must read .copilot.unresolvedThreads');
  assert.ok(/--target copilot/.test(md.slice(md.indexOf('completion signal pattern'))), 'the Step 8 spacing must also wait on Copilot');
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
