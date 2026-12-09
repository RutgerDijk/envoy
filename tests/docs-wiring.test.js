#!/usr/bin/env node
/**
 * docs-wiring — the docs name the real consumers of the context-efficiency
 * modules (#83). Each module's "Used By" entry must point at the preflight
 * script or hook that actually requires it.
 *
 * Run: node tests/docs-wiring.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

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

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** The overview-table row whose first cell names the given lib module. */
function overviewRow(content, lib) {
  const row = content.split('\n').find(l => l.startsWith(`| \`lib/${lib}\``));
  assert.ok(row, `expected an overview row for lib/${lib}`);
  return row;
}

const CE = 'docs/wiki/Context-Efficiency.md';

test('README hook table lists output-compress as a PostToolUse hook', () => {
  assert.ok(/^\| `output-compress` \| PostToolUse \|/m.test(read('README.md')));
});

test('README hook table lists git-guard as a PreToolUse hook (#101)', () => {
  assert.ok(/^\| `git-guard` \| PreToolUse \|/m.test(read('README.md')));
});

test('README hook table lists stop-verify as a Stop hook (#101)', () => {
  assert.ok(/^\| `stop-verify` \| Stop \|/m.test(read('README.md')));
});

test('README names no removed cost-tracker hook (#101)', () => {
  assert.ok(!/cost-tracker/.test(read('README.md')));
});

test('README minimal-profile row names every hook HOOK_PROFILES runs under minimal (#101)', () => {
  const { HOOK_PROFILES } = require(path.join(ROOT, 'hooks', 'hook-runner.js'));
  const row = read('README.md').split('\n').find((l) => l.startsWith('| `minimal` |'));
  assert.ok(row, 'expected a minimal row in the README profile table');
  const missing = Object.keys(HOOK_PROFILES).filter((h) => HOOK_PROFILES[h].includes('minimal') && !row.includes(h));
  assert.deepStrictEqual(missing, []);
});

test('pickup verify.md names item 8 as tdd.md does and bounds affected fix rounds (#101)', () => {
  const raw = read('skills/pickup/steps/verify.md');
  const v = raw.replace(/\s+/g, ' ');
  assert.ok(!/\(Update session state\)/.test(v), 'stale item 8 name');
  assert.ok(/before item 8 \(mark the task done in session state\)/.test(v));
  const fatal = raw.split('| `## STATUS: fatal` |')[1].split('\n')[0];
  assert.ok(/item 5/.test(fatal) && /three/.test(fatal), 'fatal row must count toward the item 5 limit of three rounds');
});

test('Context-Efficiency overview has a Used By column', () => {
  assert.ok(/^\| Library \| Purpose \| Used By \|/m.test(read(CE)));
});

test('output-compressor row names hooks/output-compress.js', () => {
  assert.ok(overviewRow(read(CE), 'output-compressor.js').includes('hooks/output-compress.js'));
});

test('relevance-scorer row names skills/review/preflight.js and not pickup', () => {
  const row = overviewRow(read(CE), 'relevance-scorer.js');
  assert.ok(row.includes('skills/review/preflight.js'));
  assert.ok(!/pickup/.test(row), 'pickup does not use relevance-scorer');
});

test('context-budget and agent-scratchpad rows name skills/pickup/preflight.js', () => {
  const content = read(CE);
  assert.ok(overviewRow(content, 'context-budget.js').includes('skills/pickup/preflight.js'));
  assert.ok(overviewRow(content, 'agent-scratchpad.js').includes('skills/pickup/preflight.js'));
});

test('learning-loader row names the pickup and review preflights', () => {
  const row = overviewRow(read(CE), 'learning-loader.js');
  assert.ok(row.includes('skills/pickup/preflight.js') && row.includes('skills/review/preflight.js'));
});

test('compliance row names finalize and hotfix', () => {
  const row = overviewRow(read(CE), 'compliance.js');
  assert.ok(row.includes('skills/finalize/SKILL.md') && row.includes('skills/hotfix/SKILL.md'));
});

test('Context-Efficiency no longer claims score accumulates through import edges', () => {
  assert.ok(!read(CE).includes('Score accumulates through import edges'));
});

test('Token-Optimization names the output-compress hook, not review, as the compressor consumer', () => {
  const content = read('docs/wiki/Token-Optimization.md');
  assert.ok(content.includes('hooks/output-compress.js'));
  assert.ok(!content.includes('Used by `review` during build/test verification'));
});

test('CLAUDE.md names the output-compress hook', () => {
  assert.ok(read('CLAUDE.md').includes('hooks/output-compress.js'));
});

// ---------------------------------------------------------------------------
// task-26 (#100): the wiki describes the behaviour this issue adds, and the
// plugin is 4.7.0.
// ---------------------------------------------------------------------------
process.stdout.write('\ntask-26 (#100): wiki, skill count, version\n');

const squash = (s) => s.replace(/\s+/g, ' ');

/**
 * The text under the first heading that matches `re`, up to the next heading
 * of the same or a higher level, with whitespace collapsed.
 */
function sectionOf(content, re) {
  const lines = content.split('\n');
  const start = lines.findIndex(l => /^#{1,6} /.test(l) && re.test(l));
  assert.ok(start >= 0, `expected a heading matching ${re}`);
  const level = lines[start].match(/^(#+)/)[1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return squash(lines.slice(start, end).join('\n'));
}

function hasAll(text, needles, where) {
  for (const n of needles) {
    const ok = n instanceof RegExp ? n.test(text) : text.includes(n);
    assert.ok(ok, `${where} lacks ${n}`);
  }
}

const WF = 'docs/wiki/Workflow.md';
const SR = 'docs/wiki/Skills-Reference.md';
const SKILL_COUNT = fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
  .filter(d => d.isDirectory()).length;

test('Workflow review section: findings file, refuter verdicts, three tiers, waivers, computed status, security audit', () => {
  const s = sectionOf(read(WF), /Review \(Local\)/);
  hasAll(s, [
    '.envoy/review/findings.json', 'lib/review-findings.js',
    'finding-refuter', '`confirmed`', '`rejected`', '`needs_validation`',
    '`floor`', '`reflex`', '`finish`', /waive/, /own words/,
    '`approved`', '`changes-required`', /computed/,
    'security-audit', '`securitySensitive`', 'AskUserQuestion',
  ], 'Workflow review section');
  assert.ok(!/Fixes all findings before proceeding/.test(s), 'the stale "Fixes all findings" line must go');
});

test('Workflow finalize section: review evidence and reversibility in the PR body, recorded-reason replies', () => {
  const s = sectionOf(read(WF), /Finalize/);
  hasAll(s, [
    '`## Review evidence`', '`## Reversibility`', 'lib/pr-evidence.js',
    '`## One-Way Changes`', /two-way/, /one-way/,
    'review-findings.js match', /coderabbit-pr-review/,
  ], 'Workflow finalize section');
  assert.ok(!/Address ALL findings including nitpicks/.test(s), 'the stale "Address ALL findings" step must be reworded');
});

test('Workflow brainstorm section: question tool, widen first, payload, builder check, validation, out-of-scope record', () => {
  const s = sectionOf(read(WF), /Brainstorm/);
  hasAll(s, [
    'AskUserQuestion', /one question per call/, /[Ww]iden/,
    '.envoy/brainstorm/tasks-payload.json', /builder check/, 'steps/builder-check.md',
    /at most two runs/, /strike/i, 'write-tasks.js --check',
    '`constraints`', '`reviewFocus`', '`dependsOn`', '`outOfScope`',
    'docs/out-of-scope.md', /Phase 1\.5/,
  ], 'Workflow brainstorm section');
});

test('Workflow pickup section: named models, three-round cap, dependsOn order, out-of-scope ledger, task size', () => {
  const s = sectionOf(read(WF), /Pickup/);
  hasAll(s, [
    '`model: "opus"`', '`model: "sonnet"`', /three/, 'SendMessage', /fresh implementer/,
    'AskUserQuestion', '`dependsOn`', /cycle/, '`constraints`', '`reviewFocus`',
    'docs/out-of-scope.md', /Step 6c/, /one context window/,
  ], 'Workflow pickup section');
});

test('Workflow debugging section: Phase 1 red-command gate, escape hatch, DEBUG lines, Root cause', () => {
  const s = sectionOf(read(WF), /^### Debugging/);
  hasAll(s, [
    /Phase 1/, /one deterministic red command/, /seconds/, /nearest check/, /user's OK/,
    /becomes the test/, '`[DEBUG-<id>]`', /before the test commit/, '`Root cause:`',
  ], 'Workflow debugging section');
});

test('Workflow TDD section: Good Tests rows and the mutation check', () => {
  const s = sectionOf(read(WF), /^### TDD/);
  hasAll(s, [/[Ll]iteral expected/, /public interface/, /database lane/, /mutation check/, /GREEN/],
    'Workflow TDD section');
});

test(`Skills-Reference states the real skill count (${SKILL_COUNT}) and lists every skill`, () => {
  const content = read(SR);
  assert.ok(content.includes(`Envoy includes ${SKILL_COUNT} skills`), `expected "Envoy includes ${SKILL_COUNT} skills"`);
  assert.ok(!/includes 23 skills/.test(content), 'the stale 23 count must go');
  for (const d of fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })) {
    if (d.isDirectory()) assert.ok(content.includes(`\`envoy:${d.name}\``), `no row for envoy:${d.name}`);
  }
});

test(`README tree comment states ${SKILL_COUNT} workflow skills`, () => {
  const content = read('README.md');
  assert.ok(content.includes(`# ${SKILL_COUNT} workflow skills`), `expected "# ${SKILL_COUNT} workflow skills"`);
  assert.ok(!/# 23 workflow skills/.test(content));
});

/** The Skills-Reference table row for one skill, whitespace collapsed. */
function skillRow(name) {
  const row = read(SR).split('\n').find(l => l.startsWith(`| \`envoy:${name}\` |`));
  assert.ok(row, `expected a Skills-Reference row for envoy:${name}`);
  return squash(row);
}

test('Skills-Reference brainstorm, pickup, review, finalize, cleanup and visual-review rows match the skill text', () => {
  hasAll(skillRow('brainstorm'), ['AskUserQuestion', /builder check/, 'docs/out-of-scope.md'], 'brainstorm row');
  hasAll(skillRow('pickup'), [/opus/, /sonnet/, /three fix rounds/, '`dependsOn`'], 'pickup row');
  hasAll(skillRow('review'), ['finding-refuter', /floor/, /reflex/, /finish/, /computed/], 'review row');
  hasAll(skillRow('finalize'), ['`## Review evidence`', '`## Reversibility`'], 'finalize row');
  hasAll(skillRow('cleanup'), ['lib/worktree-state.js', /ask/], 'cleanup row');
  hasAll(skillRow('visual-review'), ['375', '1280', /overflow/, /Tab/, /sonnet/, 'ship', 'fix', 'recapture',
    /one retry/, '`node lib/dev-server.js url`'], 'visual-review row');
});

test('Skills-Reference lists brainstorm as a rigid skill', () => {
  const s = squash(read(SR));
  const rigid = s.match(/\*\*Rigid skills\*\*[^*]*/);
  assert.ok(rigid && rigid[0].includes('`brainstorm`'), 'brainstorm must be under Rigid skills');
  const flexible = s.match(/\*\*Flexible skills\*\*[^#]*/);
  assert.ok(flexible && !flexible[0].includes('`brainstorm`'), 'brainstorm must not be under Flexible skills');
});

test('Skills-Reference Rigid and Flexible lists name every skill folder explicitly', () => {
  const s = squash(read(SR));
  const lists = (s.match(/\*\*Rigid skills\*\*[^*]*/) || [''])[0] + (s.match(/\*\*Flexible skills\*\*[^#]*/) || [''])[0];
  assert.ok(!/other skills/.test(lists), 'the Flexible list must be explicit');
  for (const d of fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })) {
    if (d.isDirectory()) assert.ok(lists.includes(`\`${d.name}\``), `${d.name} is in neither list`);
  }
});

test('Hooks.md worktree-remove safe form points at worktree-state.js changes', () => {
  const row = read('docs/wiki/Hooks.md').split('\n').find(l => l.startsWith('| `git worktree remove --force`'));
  assert.ok(row, 'expected the git worktree remove row');
  assert.ok(row.includes('lib/worktree-state.js changes <path>'), row);
  assert.ok(!row.includes('git -C <path> status --porcelain'), 'the old status safe form must go');
});

test('Getting-Started states that .envoy/ state lives in the session working directory', () => {
  const s = squash(read('docs/wiki/Getting-Started.md'));
  assert.ok(/every Envoy run reads and writes its `\.envoy\/` state in the session's working directory/.test(s),
    'expected the working-directory statement');
  assert.ok(/brainstorm or pickup for a repo runs in a session opened in that repo/.test(s),
    'expected the brainstorm/pickup consequence');
});

test('Copilot INSTALL.md and install.sh list the finding-refuter agent', () => {
  assert.ok(read('adapters/copilot/INSTALL.md').includes('finding-refuter.agent.md'));
  const line = read('adapters/copilot/install.sh').split('\n').find(l => l.includes('Specialized agents'));
  assert.ok(line && line.includes('finding-refuter'), `install.sh agents line: ${line}`);
});

test('CLAUDE.md names the review-findings, pr-evidence, out-of-scope and dev-server libs', () => {
  const content = read('CLAUDE.md');
  for (const lib of ['review-findings.js', 'pr-evidence.js', 'out-of-scope.js', 'dev-server.js']) {
    assert.ok(content.includes(`lib/${lib}`), `CLAUDE.md lacks lib/${lib}`);
  }
});

test('plugin.json is version 4.8.1', () => {
  assert.strictEqual(JSON.parse(read('.claude-plugin/plugin.json')).version, '4.8.1');
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
