#!/usr/bin/env node
// ABOUTME: Scans every skill and agent .md file for a bare dollar-digit, which Claude Code
// ABOUTME: replaces with slash-command arguments before rendering, and pins the fixed call sites.
'use strict';

/**
 * Skill text — positional-argument guard (#100 task-2).
 *
 * Run: node tests/skill-text.test.js
 *
 * Claude Code substitutes `$0`, `$1`, … (and `${1}`) in a skill body with the
 * slash-command arguments before the text is rendered. A shell snippet such
 * as `$(dirname "$0")` therefore turns into `$(dirname "<arg>")` and breaks.
 * `$ARGUMENTS` is the supported way to read the argument string.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

const REPO_ROOT = path.join(__dirname, '..');
const DOLLAR_DIGIT = /\$\{?[0-9]/g;

function listMarkdown(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_err) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

// Returns one { file, line, match } per bare dollar-digit in the file.
function scanFile(file) {
  const hits = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((text, i) => {
    for (const m of text.matchAll(DOLLAR_DIGIT)) {
      hits.push({ file, line: i + 1, match: m[0], text: text.trim() });
    }
  });
  return hits;
}

function formatHits(hits) {
  return hits
    .map((h) => `${path.relative(REPO_ROOT, h.file)}:${h.line}: ${h.match}  (${h.text})`)
    .join('\n');
}

const tmpRoots = [];
function fixture(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-text-'));
  tmpRoots.push(dir);
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, content);
  return file;
}

function read(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

// --- scanner fixtures -------------------------------------------------------

test('fixture holding `echo $1` is flagged with file, line and match', () => {
  const file = fixture('# Skill\n\n```bash\necho $1\n```\n');
  const hits = scanFile(file);
  assert.strictEqual(hits.length, 1, formatHits(hits));
  assert.strictEqual(hits[0].file, file);
  assert.strictEqual(hits[0].line, 4);
  assert.strictEqual(hits[0].match, '$1');
});

test('fixture holding the braced form is flagged', () => {
  const hits = scanFile(fixture('echo ${1}\n'));
  assert.strictEqual(hits.length, 1, formatHits(hits));
  assert.strictEqual(hits[0].match, '${1');
});

test('fixture holding `echo $ARGUMENTS` passes', () => {
  const hits = scanFile(fixture('echo $ARGUMENTS\necho "${CLAUDE_SKILL_DIR}/x.js"\n'));
  assert.deepStrictEqual(hits, []);
});

// --- repo scan --------------------------------------------------------------

test('no skill or agent .md file carries a bare dollar-digit', () => {
  const files = [
    ...listMarkdown(path.join(REPO_ROOT, 'skills')),
    ...listMarkdown(path.join(REPO_ROOT, 'agents')),
  ];
  assert.ok(files.length > 0, 'expected markdown files under skills/ and agents/');
  assert.ok(files.some((f) => /[\\/]steps[\\/]/.test(f)), 'scan must include steps/ files');
  assert.ok(files.some((f) => /[\\/]layers[\\/]/.test(f)), 'scan must include layers/ files');
  const hits = files.flatMap(scanFile);
  assert.strictEqual(hits.length, 0, `bare dollar-digit found:\n${formatHits(hits)}`);
});

// --- fixed call sites -------------------------------------------------------

test('brainstorm calls write-tasks.js through ${CLAUDE_SKILL_DIR} (both calls)', () => {
  const s = read('skills/brainstorm/SKILL.md');
  const calls = s.match(/node "\$\{CLAUDE_SKILL_DIR\}\/write-tasks\.js"/g) || [];
  assert.strictEqual(calls.length, 2, `expected 2 write-tasks.js calls via CLAUDE_SKILL_DIR, got ${calls.length}`);
  assert.ok(!/dirname/.test(s), 'brainstorm must not resolve its own dir with dirname');
});

test('fix-ci reads the PR number from $ARGUMENTS and keeps the fallback chain', () => {
  const s = read('skills/fix-ci/SKILL.md');
  // $ARGUMENTS is substituted textually before the shell parses the snippet,
  // so it must sit inside a single-quoted heredoc where nothing is expanded.
  const heredoc = s.match(/PR_ARG=\$\(cat <<'([A-Z_]+)'\n\$ARGUMENTS\n\1\n\)/);
  assert.ok(heredoc, 'fix-ci must read $ARGUMENTS through a single-quoted heredoc (<<\'TAG\')');
  assert.ok(!/"\$ARGUMENTS"/.test(s), 'fix-ci must not put $ARGUMENTS inside a double-quoted string');
  assert.ok(s.includes(`case "$PR_ARG" in ''|*[!0-9]*) PR_ARG="" ;; esac`), 'fix-ci must keep the digits-only guard');
  assert.ok(s.includes('PR_ARG="${PR_ARG#\\#}"'), 'fix-ci must strip a leading #');
  assert.ok(s.includes('.envoy/finalize/state.json'), 'state.json fallback must remain');
  assert.ok(s.includes("gh pr view --json number -q '.number'"), 'current-branch PR fallback must remain');
});

test('review step 3 reads the tier from the preflight ### Complexity section, no awk', () => {
  const s = read('skills/review/SKILL.md');
  assert.ok(!/\bawk\b/.test(s), 'review SKILL.md must hold no awk command');
  assert.ok(s.includes('### Complexity'), 'review SKILL.md must point at the ### Complexity section');
  for (const label of ['FILE_COUNT', 'LINE_COUNT', 'TIER']) {
    assert.ok(s.includes(label), `review SKILL.md must name ${label}`);
  }
});

test('cleanup resolves MAIN_REPO from git worktree list --porcelain, no awk', () => {
  const s = read('skills/cleanup/SKILL.md');
  assert.ok(!/\bawk\b/.test(s), 'cleanup SKILL.md must hold no awk command');
  const line = s.split('\n').find((l) => /^MAIN_REPO=/.test(l)) || '';
  assert.ok(line.includes('git worktree list --porcelain'), `MAIN_REPO must come from --porcelain: ${line}`);
  assert.ok(/\b(sed|grep)\b/.test(line), `MAIN_REPO must be filtered with sed or grep: ${line}`);
});

for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
