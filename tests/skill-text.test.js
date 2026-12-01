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
const { spawnSync } = require('child_process');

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
// `require('./lib/...')`, `require('../../lib/...')` and a bare
// `require('lib/...')` resolve against the consumer repo's cwd, not the
// plugin, and fail with MODULE_NOT_FOUND (#100 task-3, review).
const CWD_LIB_REQUIRE = /require\(['"](?:\.{1,2}\/)*lib\//g;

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

// Returns one { file, line, match } per pattern hit in the file
// (default pattern: bare dollar-digit).
function scanFile(file, pattern = DOLLAR_DIGIT) {
  const hits = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((text, i) => {
    for (const m of text.matchAll(pattern)) {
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

// Every .md under skills/ and agents/ (steps/ and layers/ included).
function skillAndAgentMarkdown() {
  return [
    ...listMarkdown(path.join(REPO_ROOT, 'skills')),
    ...listMarkdown(path.join(REPO_ROOT, 'agents')),
  ];
}

// Top-level skills/*/SKILL.md files.
function skillFiles() {
  return fs.readdirSync(path.join(REPO_ROOT, 'skills'))
    .map((d) => path.join(REPO_ROOT, 'skills', d, 'SKILL.md'))
    .filter((f) => fs.existsSync(f));
}

// Top-level agents/*.md files.
function agentFiles() {
  return fs.readdirSync(path.join(REPO_ROOT, 'agents'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => path.join(REPO_ROOT, 'agents', f));
}

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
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
  const files = skillAndAgentMarkdown();
  assert.ok(files.length > 0, 'expected markdown files under skills/ and agents/');
  assert.ok(files.some((f) => /[\\/]steps[\\/]/.test(f)), 'scan must include steps/ files');
  assert.ok(files.some((f) => /[\\/]layers[\\/]/.test(f)), 'scan must include layers/ files');
  const hits = files.flatMap((f) => scanFile(f));
  assert.strictEqual(hits.length, 0, `bare dollar-digit found:\n${formatHits(hits)}`);
});

// --- cwd-relative lib require (#100 task-3) --------------------------------

test("fixture holding `require('./lib/x')` is flagged with file, line and match", () => {
  const file = fixture("# Skill\n\n```bash\nnode -e \"require('./lib/x')\"\n```\n");
  const hits = scanFile(file, CWD_LIB_REQUIRE);
  assert.strictEqual(hits.length, 1, formatHits(hits));
  assert.strictEqual(hits[0].file, file);
  assert.strictEqual(hits[0].line, 4);
  assert.strictEqual(hits[0].match, "require('./lib/");
});

test('fixture holding the double-quoted form is flagged', () => {
  const hits = scanFile(fixture('const x = require("./lib/x.js");\n'), CWD_LIB_REQUIRE);
  assert.strictEqual(hits.length, 1, formatHits(hits));
});

test('fixture holding the ../../lib/ form is flagged', () => {
  const hits = scanFile(fixture("require('../../lib/ledger').appendEvent();\n"), CWD_LIB_REQUIRE);
  assert.strictEqual(hits.length, 1, formatHits(hits));
});

test('fixture holding the bare lib/ form is flagged', () => {
  const hits = scanFile(fixture('require("lib/coderabbit-retrigger.js");\n'), CWD_LIB_REQUIRE);
  assert.strictEqual(hits.length, 1, formatHits(hits));
});

test('fixture requiring through ${CLAUDE_SKILL_DIR} passes', () => {
  const hits = scanFile(fixture("require('${CLAUDE_SKILL_DIR}/../../lib/x')\n"), CWD_LIB_REQUIRE);
  assert.deepStrictEqual(hits, []);
});

test('no skill or agent .md file requires lib/ from the consumer cwd', () => {
  const hits = skillAndAgentMarkdown().flatMap((f) => scanFile(f, CWD_LIB_REQUIRE));
  assert.strictEqual(hits.length, 0, `cwd-relative lib require found:\n${formatHits(hits)}`);
});

const SKILL_DIR_REQUIRES = [
  ['skills/finalize/SKILL.md', 'pr-size-check.js', 2],
  ['skills/finalize/SKILL.md', 'main-drift.js', 1],
  ['skills/visual-review/SKILL.md', 'dev-server', 3],
  ['skills/review/layers/visual.md', 'dev-server', 1, '\\$ENVOY_ROOT'],
];
for (const [rel, mod, count, root = '\\$\\{CLAUDE_SKILL_DIR\\}/\\.\\./\\.\\.'] of SKILL_DIR_REQUIRES) {
  test(`${rel} requires ${mod} through the plugin root /lib (${count}x)`, () => {
    const s = read(rel);
    const re = new RegExp(`require\\(['"]${root}/lib/${escapeRe(mod)}['"]\\)`, 'g');
    const found = (s.match(re) || []).length;
    assert.strictEqual(found, count, `expected ${count} require(s) of ${mod} via CLAUDE_SKILL_DIR, got ${found}`);
  });
}

test('visual-review 1a one-liner loads lib/dev-server.js from a consumer cwd', () => {
  const s = read('skills/visual-review/SKILL.md');
  const line = s.split('\n').find((l) => l.startsWith('node -e') && l.includes('isAlreadyRunning'));
  assert.ok(line, 'visual-review must hold the isAlreadyRunning one-liner');
  const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-text-consumer-'));
  tmpRoots.push(consumer);
  const res = spawnSync('bash', ['-c', line], {
    cwd: consumer,
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_SKILL_DIR: path.join(REPO_ROOT, 'skills', 'visual-review'),
      TARGET_URL: 'http://127.0.0.1:1/',
    },
  });
  assert.strictEqual(res.status, 0, `one-liner failed: ${res.stderr}`);
  assert.ok(!/MODULE_NOT_FOUND/.test(res.stderr), res.stderr);
  assert.strictEqual(res.stdout.trim(), 'false', `unexpected output: ${res.stdout} ${res.stderr}`);
});

// --- frontmatter quoting, size and layout (#100 task-4) ---------------------

// Claude Code re-attaches a SKILL.md after compaction only up to this size.
const SKILL_MAX_BYTES = 20000;
// A plain YAML scalar must not start with an indicator character.
const YAML_INDICATOR_START = /^[[{*&!|>%@`]/;
// `|`, `>-`, `|+2` … open a block scalar; the value lives on the next lines.
const BLOCK_SCALAR_HEADER = /^[|>][+-]?[0-9]?[+-]?\s*$/;

function frontmatterLines(content) {
  const m = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return m ? m[1].split(/\r?\n/) : [];
}

// Returns one { file, line, key, value } per top-level frontmatter value
// that YAML would misparse unquoted: it holds `: ` or opens with an
// indicator. No YAML library is available, so this works line by line and
// skips list items, indented block-scalar text and quoted values.
function scanFrontmatterQuoting(file) {
  const hits = [];
  frontmatterLines(fs.readFileSync(file, 'utf8')).forEach((text, i) => {
    const kv = text.match(/^([A-Za-z0-9_-]+):[ \t]+(\S.*)$/);
    if (!kv) return;
    const [, key, raw] = kv;
    const value = raw.trim();
    if (/^["']/.test(value) || BLOCK_SCALAR_HEADER.test(value)) return;
    if (value.includes(': ') || YAML_INDICATOR_START.test(value)) {
      hits.push({ file, line: i + 2, key, value });
    }
  });
  return hits;
}

// A file with no frontmatter block yields no lines, so the quoting scan
// would pass it silently; the repo scan asserts this is true first.
function hasFrontmatter(file) {
  return frontmatterLines(fs.readFileSync(file, 'utf8')).some((l) => l.trim() !== '');
}

function checkSkillSize(file) {
  const size = fs.statSync(file).size;
  return size > SKILL_MAX_BYTES ? { file, size } : null;
}

// steps/x.md and layers/x.md resolve against the skill folder wherever they
// appear; a longer name such as steps/x.md.bak is not a mention of x.md, but
// a sentence-ending period is allowed. preflight.js and write-tasks.js count as references only when the
// path is anchored to the folder (${CLAUDE_SKILL_DIR}/ or skills/<name>/);
// a bare name is prose about another skill's script.
const STEP_REF = /\b(?:steps|layers)\/[A-Za-z0-9_.-]+\.md(?!\.?[A-Za-z0-9_-])/g;
const SCRIPT_REF = /(?:\$\{CLAUDE_SKILL_DIR\}|skills\/([a-z0-9-]+))\/(preflight\.js|write-tasks\.js)\b/g;

function checkSkillLayout(skillDir) {
  const problems = [];
  const folder = path.basename(skillDir);
  const skillFile = path.join(skillDir, 'SKILL.md');
  const rel = (p) => path.relative(path.dirname(skillDir), p);
  if (!fs.existsSync(skillFile)) return [`${rel(skillFile)}: missing`];
  const content = fs.readFileSync(skillFile, 'utf8');

  const nameLine = frontmatterLines(content).find((l) => /^name:/.test(l)) || '';
  const name = nameLine.replace(/^name:\s*/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (name !== folder) problems.push(`${rel(skillFile)}: frontmatter name "${name}" does not equal folder "${folder}"`);

  const refs = new Set(content.match(STEP_REF) || []);
  for (const m of content.matchAll(SCRIPT_REF)) {
    if (!m[1] || m[1] === folder) refs.add(m[2]);
  }
  for (const ref of [...refs].sort()) {
    if (!fs.existsSync(path.join(skillDir, ref))) problems.push(`${rel(skillFile)}: mentions missing ${ref}`);
  }

  for (const sub of ['steps', 'layers']) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(skillDir, sub)); } catch (_err) { continue; }
    for (const f of entries.filter((e) => e.endsWith('.md')).sort()) {
      if (!refs.has(`${sub}/${f}`)) problems.push(`${rel(path.join(skillDir, sub, f))}: orphan — SKILL.md never mentions ${sub}/${f}`);
    }
  }
  return problems;
}

// Creates <tmp>/<name>/ holding the given { relPath: content } files.
function skillFixture(name, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-text-layout-'));
  tmpRoots.push(root);
  const dir = path.join(root, name);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function fm(lines, body = '# Body\n') {
  return `---\n${lines.join('\n')}\n---\n\n${body}`;
}

test('fixture `description: Use when: foo` is flagged with file and key', () => {
  const file = fixture(fm(['name: x', 'description: Use when: foo']));
  const hits = scanFrontmatterQuoting(file);
  assert.strictEqual(hits.length, 1, JSON.stringify(hits));
  assert.strictEqual(hits[0].file, file);
  assert.strictEqual(hits[0].key, 'description');
  assert.strictEqual(hits[0].line, 3);
});

test('fixture `description: "Use when: foo"` passes (double or single quotes)', () => {
  assert.deepStrictEqual(scanFrontmatterQuoting(fixture(fm(['name: x', 'description: "Use when: foo"']))), []);
  assert.deepStrictEqual(scanFrontmatterQuoting(fixture(fm(['name: x', "description: 'Use when: foo'"]))), []);
});

for (const lead of ['[', '{', '*', '&', '!', '|', '>', '%', '@', '`']) {
  test(`fixture value starting with ${lead} is flagged`, () => {
    const hits = scanFrontmatterQuoting(fixture(fm(['name: x', `description: ${lead}foo bar`])));
    assert.strictEqual(hits.length, 1, JSON.stringify(hits));
    assert.strictEqual(hits[0].key, 'description');
  });
}

test('fixture list items, block scalars, empty values and body text pass', () => {
  const file = fixture(fm([
    'name: x',
    'description: Plain value, with — punctuation (ok) and a URL-ish a:b',
    'when_to_use:',
    '  - When the user types: /x <arg>',
    '  - "[quoted] item"',
    'notes: |',
    '  literal: block with: colons',
    'folded: >-',
    '  folded: text',
  ], 'Body: with colon-space\ndescription: Use when: foo\n'));
  assert.deepStrictEqual(scanFrontmatterQuoting(file), []);
});

test('fixture with no frontmatter block is reported as missing frontmatter', () => {
  assert.strictEqual(hasFrontmatter(fixture('# Skill\n\ndescription: Use when: foo\n')), false);
});

test('fixture with frontmatter behind a BOM has frontmatter and is still scanned', () => {
  const file = fixture('\uFEFF' + fm(['name: x', 'description: Use when: foo']));
  assert.strictEqual(hasFrontmatter(file), true);
  const hits = scanFrontmatterQuoting(file);
  assert.strictEqual(hits.length, 1, JSON.stringify(hits));
  assert.strictEqual(hits[0].key, 'description');
});

test('no skill or agent frontmatter holds an unquoted value YAML would misparse', () => {
  const files = [...skillFiles(), ...agentFiles()];
  assert.ok(files.length > 20, `expected skill and agent files, got ${files.length}`);
  const bare = files.filter((f) => !hasFrontmatter(f)).map((f) => path.relative(REPO_ROOT, f));
  assert.deepStrictEqual(bare, [], 'files without a frontmatter block are not scanned');
  const hits = files.flatMap((f) => scanFrontmatterQuoting(f));
  assert.strictEqual(hits.length, 0, hits
    .map((h) => `${path.relative(REPO_ROOT, h.file)}:${h.line}: ${h.key}: ${h.value}`).join('\n'));
});

test('fixture SKILL.md of 20001 bytes is flagged with file and size', () => {
  const file = fixture('x'.repeat(20001));
  const hit = checkSkillSize(file);
  assert.ok(hit, 'expected a size violation');
  assert.strictEqual(hit.file, file);
  assert.strictEqual(hit.size, 20001);
});

test('fixture SKILL.md of 20000 bytes passes', () => {
  assert.strictEqual(checkSkillSize(fixture('x'.repeat(20000))), null);
});

test('no skills/*/SKILL.md is larger than 20000 bytes', () => {
  const hits = skillFiles()
    .map((f) => checkSkillSize(f))
    .filter(Boolean);
  assert.deepStrictEqual(hits.map((h) => `${path.relative(REPO_ROOT, h.file)}: ${h.size} bytes`), []);
});

test('fixture skill whose frontmatter name differs from its folder is flagged', () => {
  const dir = skillFixture('alpha', { 'SKILL.md': fm(['name: beta', 'description: d']) });
  const problems = checkSkillLayout(dir);
  assert.strictEqual(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /name "beta".*folder "alpha"/);
});

test('fixture skill mentioning a missing steps/ file, layers/ file or preflight.js is flagged', () => {
  const dir = skillFixture('alpha', {
    'SKILL.md': fm(['name: alpha', 'description: d'],
      'Run `node ${CLAUDE_SKILL_DIR}/preflight.js` and `${CLAUDE_SKILL_DIR}/write-tasks.js`.\n' +
      'Read steps/one.md then layers/two.md.\n'),
  });
  const problems = checkSkillLayout(dir);
  for (const ref of ['steps/one.md', 'layers/two.md', 'preflight.js', 'write-tasks.js']) {
    assert.ok(problems.some((p) => p.includes('missing') && p.includes(ref)), `expected missing ${ref}:\n${problems.join('\n')}`);
  }
  assert.strictEqual(problems.length, 4, problems.join('\n'));
});

test('fixture skill with an orphan steps/ file is flagged naming the file', () => {
  const dir = skillFixture('alpha', {
    'SKILL.md': fm(['name: alpha', 'description: d'], 'See steps/used.md.\n'),
    'steps/used.md': '# used\n',
    'steps/orphan.md': '# orphan\n',
  });
  const problems = checkSkillLayout(dir);
  assert.strictEqual(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /orphan.*steps\/orphan\.md/);
});

test('fixture skill mentioning only steps/plan.md.bak leaves steps/plan.md an orphan', () => {
  const dir = skillFixture('alpha', {
    'SKILL.md': fm(['name: alpha', 'description: d'], 'Old copy: steps/plan.md.bak\n'),
    'steps/plan.md': '# plan\n',
  });
  const problems = checkSkillLayout(dir);
  assert.strictEqual(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /orphan.*steps\/plan\.md/);
});

test('fixture skill whose name, references and steps/layers files line up passes', () => {
  const dir = skillFixture('alpha', {
    'SKILL.md': fm(['name: alpha', 'description: d'],
      '!`node ${CLAUDE_SKILL_DIR}/preflight.js`\nSee steps/a.md and layers/b.md.\n' +
      "Brainstorm's `write-tasks.js` and a rigid skill's `preflight.js` are prose, not references.\n"),
    'preflight.js': '',
    'steps/a.md': '# a\n',
    'layers/b.md': '# b\n',
  });
  assert.deepStrictEqual(checkSkillLayout(dir), []);
});

test('every skills/<name>/ folder lines up with its SKILL.md', () => {
  const dirs = fs.readdirSync(path.join(REPO_ROOT, 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(REPO_ROOT, 'skills', e.name));
  assert.ok(dirs.length > 20, `expected skill folders, got ${dirs.length}`);
  const problems = dirs.flatMap((d) => checkSkillLayout(d));
  assert.deepStrictEqual(problems, []);
});

// --- fixed call sites -------------------------------------------------------

test('brainstorm calls write-tasks.js through ${CLAUDE_SKILL_DIR} (both render calls)', () => {
  const s = read('skills/brainstorm/SKILL.md');
  const all = s.match(/write-tasks\.js" /g) || [];
  const calls = s.match(/node "\$\{CLAUDE_SKILL_DIR\}\/write-tasks\.js" "\$ISSUE_NUMBER"/g) || [];
  const checks = s.match(/node "\$\{CLAUDE_SKILL_DIR\}\/write-tasks\.js" --check /g) || [];
  assert.strictEqual(calls.length, 2, `expected 2 write-tasks.js render calls via CLAUDE_SKILL_DIR, got ${calls.length}`);
  assert.strictEqual(all.length, calls.length + checks.length, 'every write-tasks.js call goes through ${CLAUDE_SKILL_DIR}');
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

// --- destructive git commands in code blocks (#100 task-6) ------------------
//
// A skill must not instruct what hooks/git-guard.js refuses. Every fenced
// code block in skills/ and agents/ is fed to the guard's own matcher; a hit
// fails unless that segment carries the inline `ENVOY_OVERRIDE=1` prefix (the
// override record is then the audit line). Prose outside fences is not
// scanned. A `<placeholder>` is turned into a plain word first, since the
// tokenizer would read it as a redirect and drop the words after it.

const { findAllDestructive } = require('../hooks/git-guard');

// Returns one { startLine, lines } per fenced block (``` or ~~~, any info
// string). A block closes on the same fence char with at least the same
// length and no info string, so a ```` fence may hold ``` lines.
function fencedBlocks(content) {
  const blocks = [];
  const lines = content.split('\n');
  let open = null;
  lines.forEach((text, i) => {
    const m = text.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!open) {
      if (m) open = { fence: m[1], startLine: i + 2, lines: [] };
      return;
    }
    if (m && m[1][0] === open.fence[0] && m[1].length >= open.fence.length && m[2].trim() === '') {
      blocks.push({ startLine: open.startLine, lines: open.lines });
      open = null;
      return;
    }
    open.lines.push(text);
  });
  // An unterminated fence runs to EOF; scan it too.
  if (open) blocks.push({ startLine: open.startLine, lines: open.lines });
  return blocks;
}

// `<placeholder>` would read as a redirect and swallow the words after it;
// make it a plain word so `git checkout <x> .` is still seen.
const PLACEHOLDER = /<[A-Za-z][\w-]*>/g;

// Returns one { file, line, segment, rule } per destructive git segment in a
// fenced block that has no inline ENVOY_OVERRIDE=1 prefix.
function scanDestructive(file) {
  const hits = [];
  for (const block of fencedBlocks(fs.readFileSync(file, 'utf8'))) {
    for (const m of findAllDestructive(block.lines.join('\n').replace(PLACEHOLDER, 'X'))) {
      if (m.inlineOverride) continue;
      const words = m.segment.split(' ');
      const idx = block.lines.findIndex((l) => words.every((w) => l.replace(PLACEHOLDER, 'X').includes(w)));
      hits.push({ file, line: block.startLine + Math.max(idx, 0), segment: m.segment, rule: m.rule });
    }
  }
  return hits;
}

function formatDestructive(hits) {
  return hits.map((h) => `${path.relative(REPO_ROOT, h.file)}:${h.line}: ${h.segment}  [${h.rule}]`).join('\n');
}

test('fixture code block holding `git reset --hard origin/main` is flagged with file and line', () => {
  const file = fixture('# Skill\n\n```bash\ngit fetch\ngit reset --hard origin/main\n```\n');
  const hits = scanDestructive(file);
  assert.strictEqual(hits.length, 1, formatDestructive(hits));
  assert.strictEqual(hits[0].file, file);
  assert.strictEqual(hits[0].line, 5);
  assert.strictEqual(hits[0].rule, 'reset');
});

test('fixture code block with an info-less or ~~~ fence is scanned too', () => {
  assert.strictEqual(scanDestructive(fixture('```\ngit branch -D "$BRANCH"\n```\n')).length, 1);
  assert.strictEqual(scanDestructive(fixture('~~~sh\ngit checkout -- .\n~~~\n')).length, 1);
});

test('fixture code block with `ENVOY_OVERRIDE=1 git reset --hard origin/main` passes', () => {
  assert.deepStrictEqual(scanDestructive(fixture('```bash\nENVOY_OVERRIDE=1 git reset --hard origin/main\n```\n')), []);
});

test('fixture prose holding `git reset --hard origin/main` outside a fence passes', () => {
  assert.deepStrictEqual(scanDestructive(fixture('# Skill\n\nNever run git reset --hard origin/main here.\n')), []);
});

test('no skill or agent code block runs a command the git guard blocks', () => {
  const files = skillAndAgentMarkdown();
  assert.ok(files.length > 0, 'expected markdown files under skills/ and agents/');
  const hits = files.flatMap((f) => scanDestructive(f));
  assert.strictEqual(hits.length, 0, `blocked git command in a code block:\n${formatDestructive(hits)}`);
});

test('review cleanup layer reverts only the failed category files, from a list taken before it ran', () => {
  const s = read('skills/review/layers/cleanup.md');
  assert.ok(!/git checkout (-- )?\.(\s|$)/m.test(s), 'cleanup layer must not revert the whole tree');
  assert.ok(/git checkout -- /.test(s), 'cleanup layer must revert named files with `git checkout -- <files>`');
  assert.ok(/before (the|each) category/i.test(s), 'cleanup layer must record the file list before the category runs');
  assert.ok(!/git clean/.test(s), 'new files go by explicit path, not git clean');
});

test('wiki-sync clones the wiki fresh into a temporary directory, no reset', () => {
  const s = read('skills/wiki-sync/SKILL.md');
  assert.ok(!/reset --hard/.test(s), 'wiki-sync must not hard-reset a clone');
  assert.ok(/mktemp -d/.test(s), 'wiki-sync must make a temporary directory with mktemp -d');
  assert.ok(/git clone --depth 1 /.test(s), 'wiki-sync must clone with --depth 1');
  assert.ok(!/\.cache\/wiki-repos/.test(s), 'wiki-sync must not keep a cache clone');
  assert.ok(/git init/.test(s) && /git remote add origin/.test(s), 'the new-wiki fallback must remain');
});

test('cleanup recovery text names the files to discard, not the whole tree', () => {
  const s = read('skills/cleanup/SKILL.md');
  assert.ok(!/git checkout (-- )?\.(\s|\)|$)/m.test(s), 'cleanup must not offer a whole-tree checkout');
  assert.ok(/git checkout -- "?<files>/.test(s), 'cleanup must offer `git checkout -- <files>`');
});

test('cleanup force-deletes a branch only after gh reports the PR MERGED, with the override prefix', () => {
  const s = read('skills/cleanup/SKILL.md');
  assert.ok(s.includes('gh pr view "$BRANCH" --json state,headRefOid'), 'cleanup must check the PR state of the branch');
  assert.ok(s.includes('MERGED'), 'cleanup must branch on MERGED');
  const forced = s.split('\n').filter((l) => /branch -D/.test(l));
  assert.deepStrictEqual(forced.map((l) => l.trim()), ['ENVOY_OVERRIDE=1 git branch -D "$BRANCH"'],
    'the only branch -D line must be the overridden one');
  assert.ok(/AskUserQuestion/.test(s), 'a non-merged branch must stop and ask the user');
});

// --- task-6 fix round -------------------------------------------------------

test('fixture with an unterminated fence at EOF is still scanned', () => {
  const hits = scanDestructive(fixture('# Skill\n\n```bash\ngit reset --hard origin/main\n'));
  assert.strictEqual(hits.length, 1, formatDestructive(hits));
  assert.strictEqual(hits[0].line, 4);
});

test('fixture `git checkout <x> .` is flagged (placeholders read as words, not redirects)', () => {
  const hits = scanDestructive(fixture('```bash\ngit checkout <branch> .\n```\n'));
  assert.strictEqual(hits.length, 1, formatDestructive(hits));
  assert.strictEqual(hits[0].rule, 'checkout');
});

// Code blocks of wiki-sync that mention a variable.
function wikiBlocksUsing(name) {
  const re = new RegExp(`\\$\\{?${name}\\b`);
  return fencedBlocks(read('skills/wiki-sync/SKILL.md'))
    .map((b) => b.lines.join('\n'))
    .filter((t) => re.test(t));
}

test('wiki-sync: every block that uses WIKI_PATH, PROJECT_ROOT or REPO sets or guards it', () => {
  const setters = {
    WIKI_PATH: /WIKI_PATH=\$\(mktemp -d\)/,
    PROJECT_ROOT: /PROJECT_ROOT=\$\(git rev-parse --show-toplevel\)/,
    REPO: /REPO=\$\(gh repo view/,
  };
  for (const [name, setter] of Object.entries(setters)) {
    const blocks = wikiBlocksUsing(name);
    assert.ok(blocks.length > 0, `expected blocks using ${name}`);
    for (const t of blocks) {
      if (setter.test(t)) continue;
      assert.ok(new RegExp(`${name}="<[^>]+>"`).test(t), `block must set ${name} from the printed value:\n${t}`);
      assert.ok(t.includes(`: "\${${name}:?`), `block must guard ${name} with :?:\n${t}`);
    }
  }
  for (const t of wikiBlocksUsing('WIKI_PATH')) {
    if (/cd "\$WIKI_PATH"/.test(t)) {
      assert.ok(/cd "\$WIKI_PATH" \|\| exit 1/.test(t), `cd into the clone must stop on failure:\n${t}`);
    }
  }
});

test('wiki-sync: the commit/push block checks it is in the wiki clone first', () => {
  const blocks = fencedBlocks(read('skills/wiki-sync/SKILL.md')).map((b) => b.lines.join('\n'));
  const push = blocks.filter((t) => /git push/.test(t));
  assert.ok(push.length > 0, 'expected a push block');
  for (const t of push) {
    const check = t.indexOf('git remote get-url origin');
    assert.ok(check >= 0 && /\.wiki\.git/.test(t), `push block must check the origin ends with .wiki.git:\n${t}`);
    assert.ok(check < t.indexOf('git add'), 'the origin check must come before git add');
  }
});

test('wiki-sync: removes the temp clone after the push, guarded to the temp dir', () => {
  const blocks = fencedBlocks(read('skills/wiki-sync/SKILL.md')).map((b) => b.lines.join('\n'));
  const rm = blocks.find((t) => t.includes('rm -rf -- "$WIKI_PATH"'));
  assert.ok(rm, 'wiki-sync must remove the temp clone with rm -rf -- "$WIKI_PATH"');
  assert.ok(/-n "\$WIKI_PATH"/.test(rm), 'removal must run only when WIKI_PATH is non-empty');
  assert.ok(/TMPDIR/.test(rm), 'removal must check WIKI_PATH is under the system temp dir');
  const s = read('skills/wiki-sync/SKILL.md');
  assert.ok(s.indexOf('rm -rf -- "$WIKI_PATH"') > s.lastIndexOf('git push'), 'removal must come after the push');
});

test('review cleanup layer requires a clean tree before each category and reverts every porcelain path', () => {
  const s = read('skills/review/layers/cleanup.md');
  assert.ok(!/cleanup-before\.txt/.test(s), 'the before/after porcelain diff is gone');
  assert.ok(/git status --porcelain/.test(s) && /STOP/.test(s), 'a dirty tree before a category must STOP');
  assert.ok(/git status --porcelain -uall/.test(s), 'the revert list must come from git status --porcelain -uall');
  assert.ok(s.includes('git restore --source=HEAD --staged --worktree -- '), 'staged changes and deletions restore from HEAD');
  assert.ok(/R\s+old -> new/.test(s), 'renames must be handled (restore old, rm new)');
  assert.ok(/rm -- "<[^>]+>"/.test(s), 'untracked files go by rm -- "<file>"');
});

// --- every Agent dispatch names its model (#100 task-16) --------------------

// An `Agent({` block opens on a line that starts (after optional whitespace)
// with `Agent`, `(` and `{`, spaces allowed between them — a mid-line prose
// mention is not a block. If the opening line also holds `})`, the block is
// that one line. Otherwise it runs to the first later line whose trimmed text
// starts with `})`. Prompt templates inside a block never start a line with
// `})`, so a `})` mid-line (e.g. inside a template string) does not end the
// block. An unterminated block runs to EOF.
const AGENT_OPENER = /^\s*Agent\s*\(\s*\{/;
function agentBlocks(content) {
  const lines = content.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!AGENT_OPENER.test(lines[i])) continue;
    if (lines[i].includes('})')) {
      blocks.push({ line: i + 1, lines: [lines[i]] });
      continue;
    }
    let end = lines.length - 1;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*\}\)/.test(lines[j])) { end = j; break; }
    }
    blocks.push({ line: i + 1, lines: lines.slice(i, end + 1) });
    i = end;
  }
  return blocks;
}

// Returns one { file, line } per Agent({ block without a `model:` line.
function scanAgentModel(file) {
  return agentBlocks(fs.readFileSync(file, 'utf8'))
    // The opening line may carry `model:` after `{` or `,` (one-liners);
    // every later line must hold it at the line start.
    .filter((b) => !b.lines.some((l, k) => (k === 0 ? /[{,]\s*model\s*:/ : /^\s*model\s*:/).test(l)))
    .map((b) => ({ file, line: b.line }));
}

function formatAgentModel(hits) {
  return hits.map((h) => `${path.relative(REPO_ROOT, h.file)}:${h.line}: Agent({ without model:`).join('\n');
}

test('fixture Agent({ block without model: is flagged with file and line', () => {
  const file = fixture('# S\n\n```\nAgent({\n  description: "x",\n  prompt: `y`\n})\n```\n');
  const hits = scanAgentModel(file);
  assert.strictEqual(hits.length, 1, formatAgentModel(hits));
  assert.strictEqual(hits[0].file, file);
  assert.strictEqual(hits[0].line, 4);
});

test('fixture Agent({ block with model: passes', () => {
  const file = fixture('```\nAgent({\n  model: "sonnet",\n  prompt: `y`\n})\n```\n');
  assert.deepStrictEqual(scanAgentModel(file), []);
});

test('fixture model: line outside a block does not satisfy the block', () => {
  const file = fixture('model: "opus"\n\nAgent({\n  prompt: `y`\n})\n\nmodel: "sonnet"\n');
  const hits = scanAgentModel(file);
  assert.strictEqual(hits.length, 1, formatAgentModel(hits));
  assert.strictEqual(hits[0].line, 3);
});

test('fixture `})` inside a template string mid-line does not end the block', () => {
  const file = fixture('Agent({\n  prompt: `call f({a}) and g({})`,\n  model: "haiku"\n})\n');
  assert.deepStrictEqual(scanAgentModel(file), []);
});

test('fixture with several blocks flags only the one without model:', () => {
  const file = fixture('Agent({\n  model: "opus"\n})\nAgent({\n  prompt: `x`\n})\n');
  const hits = scanAgentModel(file);
  assert.deepStrictEqual(hits.map((h) => h.line), [4]);
});

test('fixture prose mentioning `Agent({` mid-line is not a block', () => {
  const file = fixture('Each `Agent({` call below names its model.\n\nAgent({\n  prompt: `x`\n})\n');
  const blocks = agentBlocks(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(blocks.map((b) => b.line), [3]);
  assert.deepStrictEqual(scanAgentModel(file).map((h) => h.line), [3]);
});

test('fixture one-line Agent({ ... }) without model is flagged; a later model: does not satisfy it', () => {
  const file = fixture('Agent({ description: "x", prompt: `y` })\n\nmodel: "opus"\n');
  const blocks = agentBlocks(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].lines.length, 1, 'a one-liner ends on its own line');
  assert.deepStrictEqual(scanAgentModel(file).map((h) => h.line), [1]);
});

test('fixture one-line Agent({ model: ... }) passes', () => {
  const file = fixture('Agent({ model: "haiku", prompt: `y` })\n');
  assert.deepStrictEqual(scanAgentModel(file), []);
});

test('fixture spaced openers `Agent( {` and `Agent ({` are scanned', () => {
  const file = fixture('Agent( {\n  prompt: `x`\n})\n  Agent ({\n  prompt: `y`\n})\n');
  assert.deepStrictEqual(scanAgentModel(file).map((h) => h.line), [1, 4]);
});

test('pickup allowed-tools lists Agent, SendMessage and AskUserQuestion', () => {
  const lines = frontmatterLines(read('skills/pickup/SKILL.md')) || [];
  const tools = [];
  let inList = false;
  for (const l of lines) {
    if (/^allowed-tools:/.test(l)) { inList = true; continue; }
    if (inList && /^\s+-\s+/.test(l)) tools.push(l.replace(/^\s+-\s+/, '').trim());
    else if (inList && /^\S/.test(l)) inList = false;
  }
  for (const t of ['Agent', 'SendMessage', 'AskUserQuestion']) {
    assert.ok(tools.includes(t), `pickup allowed-tools must list ${t} (has: ${tools.join(', ')})`);
  }
});

test('pickup tdd.md defines a round as one fix plus the re-review of the open findings', () => {
  const s = read('skills/pickup/steps/tdd.md').replace(/\s+/g, ' ');
  assert.ok(/a round is one fix by the implementer plus the re-review of the findings still open/i.test(s),
    'tdd.md must define what one round is');
});

test('every Agent({ block in skills/ carries a model: line', () => {
  const files = listMarkdown(path.join(REPO_ROOT, 'skills'));
  const hits = files.flatMap((f) => scanAgentModel(f));
  assert.strictEqual(hits.length, 0, `Agent dispatch without model:\n${formatAgentModel(hits)}`);
});

test('pickup prompts.md dispatches implementer on opus, both reviewers on sonnet', () => {
  const s = read('skills/pickup/steps/prompts.md');
  const models = agentBlocks(s).map((b) => {
    const m = b.lines.join('\n').match(/^\s*model\s*:\s*["']([a-z]+)["']/m);
    return m && m[1];
  });
  assert.deepStrictEqual(models, ['opus', 'sonnet', 'sonnet']);
  assert.ok(!/advisory text only/i.test(s), 'the "model tier is advisory text only" line must be gone');
  assert.ok(!/does\s+not\s+change\s+the\s+Agent\s+tool's\s+model/i.test(s), 'no line may say the model is not changed');
});

test('pickup tdd.md no longer calls the model tier advisory', () => {
  const s = read('skills/pickup/steps/tdd.md');
  assert.ok(!/model tier is advisory/i.test(s.replace(/\s+/g, ' ')), 'tdd.md must not call the model tier advisory');
});

test('pickup tdd.md caps fix rounds at three, fresh implementer on round 3, then stops and asks', () => {
  const s = read('skills/pickup/steps/tdd.md').replace(/\s+/g, ' ');
  assert.ok(/round 1 and round 2[^.]*same implementer/i.test(s), 'rounds 1 and 2 go to the same implementer');
  assert.ok(/SendMessage/.test(s), 'rounds 1 and 2 continue the implementer via SendMessage');
  assert.ok(/round 3[^.]*fresh implementer[^.]*no history/i.test(s), 'round 3 goes to a fresh implementer with no history');
  assert.ok(/after round 3[^.]*AskUserQuestion/i.test(s), 'after round 3 pickup stops and asks via AskUserQuestion');
  assert.ok(/only the findings still open/i.test(s), 're-review covers only the open findings');
  assert.ok(/only the reviewer[^.]*raised/i.test(s), 're-review runs only the reviewer that raised them');
  assert.ok(!/dispatch ONE fix round/.test(s), 'the old one-fix-round rule is gone');
});

test('dispatching-parallel-agents.md: each of its three dispatch examples names a model', () => {
  const blocks = agentBlocks(read('skills/envoy-authoring/steps/dispatching-parallel-agents.md'));
  assert.strictEqual(blocks.length, 3);
  for (const b of blocks) assert.ok(b.lines.some((l) => /^\s*model\s*:/.test(l)), `block at line ${b.line} has no model:`);
});

// ---------------------------------------------------------------------------
// Review Layer 1 dispatches the code reviewer and, on a security-sensitive
// diff, the security auditor in the same message; both save their findings
// through the findings CLI defined once in SKILL.md (#100 task-12).

const AI_REVIEW_REL = 'skills/review/layers/ai-review.md';

function reviewBlock(blocks, type) {
  return blocks.find((b) => b.lines.some((l) => new RegExp(`subagent_type\\s*:\\s*["']${type}["']`).test(l)));
}

test('review ai-review.md dispatches code-reviewer and security-audit, both on sonnet', () => {
  const s = read(AI_REVIEW_REL);
  const blocks = agentBlocks(s);
  const cr = reviewBlock(blocks, 'envoy:code-reviewer');
  const sa = reviewBlock(blocks, 'envoy:security-audit');
  assert.ok(cr, 'ai-review.md must carry an Agent({ block for envoy:code-reviewer');
  assert.ok(sa, 'ai-review.md must carry an Agent({ block for envoy:security-audit');
  for (const b of [cr, sa]) {
    assert.ok(b.lines.some((l) => /^\s*model\s*:\s*["']sonnet["']/.test(l)), `block at line ${b.line} must use model: "sonnet"`);
  }
  assert.ok(cr.line < sa.line, 'the code-reviewer block comes first');
});

test('review ai-review.md dispatches the security auditor only on securitySensitive: true, in the same message', () => {
  const s = read(AI_REVIEW_REL);
  const lines = s.split('\n');
  const sa = reviewBlock(agentBlocks(s), 'envoy:security-audit');
  assert.ok(sa, 'security-audit block missing');
  const before = lines.slice(Math.max(0, sa.line - 15), sa.line - 1).join('\n');
  assert.ok(/securitySensitive: true/.test(before), 'the security-audit block must be conditional on preflight printing securitySensitive: true');
  assert.ok(/same message/i.test(s.replace(/\s+/g, ' ')), 'both reviewers must be dispatched in the same message');
  assert.ok(/concurrently|in parallel/i.test(s), 'the text must say both run concurrently');
});

test('review ai-review.md dispatch prompts carry range, acceptance criteria, relevance, patterns, mistakes and the JSON instruction', () => {
  const s = read(AI_REVIEW_REL);
  const blocks = agentBlocks(s);
  for (const type of ['envoy:code-reviewer', 'envoy:security-audit']) {
    const b = reviewBlock(blocks, type);
    assert.ok(b, `${type} block missing`);
    const t = b.lines.join('\n');
    assert.ok(t.includes('baseSha..headSha'), `${type}: diff range baseSha..headSha`);
    assert.ok(/acceptance criteria/i.test(t) && t.includes('.envoy-tasks/'), `${type}: task block acceptance criteria from .envoy-tasks/`);
    assert.ok(t.includes('${relevanceBriefing}'), `${type}: \${relevanceBriefing}`);
    assert.ok(t.includes('${KNOWN_PATTERNS}'), `${type}: \${KNOWN_PATTERNS}`);
    assert.ok(/common mistakes/i.test(t), `${type}: stack common mistakes`);
    assert.ok(/JSON array/.test(t) && /final message/i.test(t), `${type}: JSON array as the final message`);
  }
  assert.ok(reviewBlock(blocks, 'envoy:security-audit').lines.join('\n').includes('--source security-audit'),
    'security-audit prompt names --source security-audit');
});

test('review ai-review.md runs findings init, add --source, retry once, then needs_validation', () => {
  const s = read(AI_REVIEW_REL);
  const flat = s.replace(/\s+/g, ' ');
  assert.ok(/\$FINDINGS_CLI init \. --issue <[^>]+> --branch <[^>]+>/.test(s), 'Layer 1 starts with $FINDINGS_CLI init . --issue <n> --branch <b>');
  assert.ok(/\$FINDINGS_CLI add \. \S+ --source code-reviewer/.test(s), 'saves the code-reviewer reply with add --source code-reviewer');
  assert.ok(/\$FINDINGS_CLI add \. \S+ --source security-audit/.test(s), 'saves the security-audit reply with add --source security-audit');
  assert.ok(/SendMessage/.test(s) && /once/i.test(flat) && /schema errors/i.test(flat), 'an invalid reply goes back once via SendMessage with the schema errors');
  assert.ok(/second failure|fails again|second reply/i.test(flat), 'names the second failure');
  assert.ok(/\$FINDINGS_CLI verdicts \./.test(s) && /"verdict"\s*:\s*"needs_validation"/.test(s), 'records the failure as a needs_validation finding via verdicts');
  assert.ok(/"question"\s*:/.test(s), 'the needs_validation verdict carries a question');
});

test('review ai-review.md has no Security basics exclusion and no bare lib/review-findings.js path', () => {
  const s = read(AI_REVIEW_REL);
  assert.ok(!/Security basics/.test(s), 'Security basics exclusion must be gone');
  assert.ok(!/lib\/review-findings\.js/.test(s), 'ai-review.md must reach the CLI only via $FINDINGS_CLI from SKILL.md');
  assert.ok(/Style, naming and formatting \(Layer 0 work\)/.test(s), 'style, naming and formatting stay excluded');
});

test('review SKILL.md defines FINDINGS_CLI through the plugin root with the skill-dir fallback, and lists both spawns', () => {
  const s = read('skills/review/SKILL.md');
  assert.ok(/FINDINGS_CLI[^\n]*\$\{CLAUDE_PLUGIN_ROOT:-\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\}\/lib\/review-findings\.js/.test(s),
    'SKILL.md must define FINDINGS_CLI with ${CLAUDE_PLUGIN_ROOT:-${CLAUDE_SKILL_DIR}/../..}/lib/review-findings.js');
  assert.ok(/Layer 1: `envoy:code-reviewer`[^\n]*`envoy:security-audit`[^\n]*securitySensitive/.test(s), 'Spawns lists envoy:security-audit (when securitySensitive)');
  const lines = frontmatterLines(s) || [];
  assert.ok(lines.some((l) => /^\s+-\s+SendMessage\s*$/.test(l)), 'review allowed-tools must list SendMessage for the one retry');
});

// Text of ai-review.md from a heading line up to the next heading of the given levels.
function aiReviewSection(headingRe, stopRe) {
  const s = read(AI_REVIEW_REL);
  const m = s.match(headingRe);
  if (!m) return '';
  const rest = s.slice(m.index + m[0].length);
  const stop = rest.search(stopRe);
  return stop < 0 ? rest : rest.slice(0, stop);
}
const L1_STEP1 = () => aiReviewSection(/^### Step 1\b.*$/m, /^#{2,3} /m);
const L1_DISPATCH = () => aiReviewSection(/^### Step 2\b.*$/m, /^#{2,3} Step 3\b|^## /m);
const L1_SAVE = () => aiReviewSection(/^### Step 3\b.*$/m, /^#{2,3} Step 4\b|^## /m);
const L1_REFUTE = () => aiReviewSection(/^### Step 4\b.*$/m, /^## /m);

test('review Layer 1 dispatch step holds the securitySensitive condition and the same-message rule', () => {
  const t = L1_DISPATCH();
  assert.ok(t, 'ai-review.md must carry a "### Step 2" dispatch step');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/securitySensitive: true/.test(t), 'the dispatch step names securitySensitive: true');
  assert.ok(/same message/i.test(flat), 'the dispatch step says both go in the same message');
  assert.ok(/subagent_type: "envoy:security-audit"/.test(t), 'the security-audit block sits in the dispatch step');
});

test('review Layer 1 Step 1 says to expand $FINDINGS_CLI to the full command before running', () => {
  const flat = L1_STEP1().replace(/\s+/g, ' ');
  assert.ok(/expand `?\$FINDINGS_CLI`? to the full command/i.test(flat), 'Step 1 must say to expand $FINDINGS_CLI to the full command from SKILL.md');
  assert.ok(/runs nothing/i.test(flat), 'Step 1 must say a literal $FINDINGS_CLI runs nothing');
});

test('review Layer 1 Step 3 saves replies to reply-<source>.json, retries via the agent id, and finds the id', () => {
  const t = L1_SAVE();
  assert.ok(t, 'ai-review.md must carry a "### Step 3" save step');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(t.includes('.envoy/review/reply-<source>.json'), 'Step 3 names .envoy/review/reply-<source>.json');
  assert.ok(/SendMessage to the agent id returned by that reviewer's Agent call/i.test(flat), 'retry goes via SendMessage to the reviewer agent id');
  assert.ok(/once/i.test(flat) && /schema errors/i.test(flat), 'retry happens once with the schema errors');
  assert.ok(/node -e '[^']*findings\.json[^']*\.id\)'/.test(t), 'Step 3 carries the id-lookup one-liner');
  assert.ok(/--source security-audit[^\n]*only if the auditor was dispatched|only if the auditor was dispatched[^\n]*\n[^\n]*--source security-audit/i.test(t),
    'the security-audit add line is marked only if the auditor was dispatched');
  assert.ok(/overwrite on every pass; never reuse a file from an earlier pass/i.test(flat), 'reply/verdict files are overwritten every pass');
});

// ---------------------------------------------------------------------------
// A fresh refuter tries to disprove every issue and concern before anything
// is fixed (#100 task-13).

test('review ai-review.md dispatches envoy:finding-refuter on sonnet after both reviewers and before Apply Fixes', () => {
  const s = read(AI_REVIEW_REL);
  const blocks = agentBlocks(s);
  const ref = reviewBlock(blocks, 'envoy:finding-refuter');
  const sa = reviewBlock(blocks, 'envoy:security-audit');
  assert.ok(ref, 'ai-review.md must carry an Agent({ block for envoy:finding-refuter');
  assert.ok(ref.lines.some((l) => /^\s*model\s*:\s*["']sonnet["']/.test(l)), 'the refuter block must use model: "sonnet"');
  assert.ok(sa && ref.line > sa.line, 'the refuter block comes after the reviewer blocks');
  const lines = s.split('\n');
  const step3 = lines.findIndex((l) => /^### Step 3\b/.test(l)) + 1;
  const applyFixes = lines.findIndex((l) => /^## Apply Fixes from Layer 1/.test(l)) + 1;
  assert.ok(step3 > 0 && ref.line > step3, 'the refuter block comes after Step 3 (reviewer findings added)');
  assert.ok(applyFixes > 0 && ref.line < applyFixes, 'the refuter block comes before Apply Fixes from Layer 1');
  assert.ok(L1_REFUTE().includes('subagent_type: "envoy:finding-refuter"'), 'the refuter block sits in ### Step 4');
});

test('review Layer 1 Step 4 sends issue and concern findings plus the previous rejections to the refuter', () => {
  const t = L1_REFUTE();
  assert.ok(t, 'ai-review.md must carry a "### Step 4" refuter step');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/\$FINDINGS_CLI rejected \./.test(t), 'Step 4 runs $FINDINGS_CLI rejected .');
  assert.ok(/"issue"/.test(t) && /"concern"/.test(t) && t.includes('findings.json'), 'Step 4 selects the issue and concern findings from findings.json');
  const ref = reviewBlock(agentBlocks(t), 'envoy:finding-refuter');
  const prompt = ref ? ref.lines.join('\n') : '';
  assert.ok(/issue/.test(prompt) && /concern/.test(prompt), 'the refuter prompt carries the issue and concern findings');
  assert.ok(/rejected/i.test(prompt) && /earlier rejection|previous pass/i.test(prompt), 'the refuter prompt carries the previous rejections to match repeats');
  assert.ok(/note/i.test(flat) && /not sent to the refuter/i.test(flat) && /`?finish`?/.test(flat), 'notes are not sent to the refuter and get tier finish');
});

test('review Layer 1 Step 4 saves the refuter reply and runs verdicts, retrying once', () => {
  const t = L1_REFUTE();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(t.includes('.envoy/review/verdicts-refuter.json'), 'Step 4 saves the reply to .envoy/review/verdicts-refuter.json');
  assert.ok(/\$FINDINGS_CLI verdicts \. \.envoy\/review\/verdicts-refuter\.json/.test(t), 'Step 4 runs $FINDINGS_CLI verdicts . .envoy/review/verdicts-refuter.json');
  assert.ok(/SendMessage/.test(t) && /once/i.test(flat), 'an invalid verdicts reply goes back once via SendMessage');
  assert.ok(/overwrite on every pass/i.test(flat), 'the verdicts file is overwritten every pass');
  assert.ok(!/lib\/review-findings\.js/.test(t), 'Step 4 reaches the CLI only via $FINDINGS_CLI');
});

// ---------------------------------------------------------------------------
// Findings are resolved by tier and the review status is computed, not
// asserted (#100 task-14).

const L1_RESOLVE = () => aiReviewSection(/^## Apply Fixes from Layer 1.*$/m, /^## /m);

// Text of review SKILL.md from "## Write the finalize handoff" to the next "## ".
function reviewHandoffSection() {
  const s = read('skills/review/SKILL.md');
  const m = s.match(/^## Write the finalize handoff.*$/m);
  if (!m) return '';
  const rest = s.slice(m.index + m[0].length);
  const stop = rest.search(/^## /m);
  return stop < 0 ? rest : rest.slice(0, stop);
}

test('review SKILL.md handoff step computes reviewStatus from $FINDINGS_CLI status, with no hand-written value', () => {
  const t = reviewHandoffSection();
  assert.ok(t, 'SKILL.md must carry a "## Write the finalize handoff" section');
  assert.ok(/\$FINDINGS_CLI status \./.test(t), 'the handoff step runs $FINDINGS_CLI status .');
  assert.ok(/first (word|line)/i.test(t), 'reviewStatus is the first word of the status output');
  assert.ok(!/reviewStatus\s*:\s*['"][a-z-]+['"]/.test(t), 'no hand-written reviewStatus literal in the handoff');
  assert.ok(!/\?\s*'approved'/.test(t), "no ternary producing a literal 'approved'");
  assert.ok(/needs-fixes/.test(t) && /allLayersPassed/.test(t), 'a failed other layer still yields needs-fixes');
  assert.ok(/waived/.test(t) && /rejected/.test(t), 'the Layer 1 entry carries waived and rejected counts');
  assert.ok(!/lib\/review-findings\.js/.test(t), 'the handoff step reaches the CLI only via $FINDINGS_CLI');
});

test('review SKILL.md gate excludes Layer 1 so changes-required can reach reviewStatus', () => {
  const t = reviewHandoffSection();
  const gate = (t.match(/const allLayersPassed\s*=([\s\S]*?);/) || [])[1] || '';
  assert.ok(gate, 'the handoff code defines allLayersPassed');
  assert.ok(!/aiReviewStatus/.test(gate), 'allLayersPassed must not include aiReviewStatus (Layer 1 decides through findingsStatus)');
  assert.ok(/testsLayerEntry\.status/.test(gate), 'the tests layer still gates');
});

test('review SKILL.md computes findingsStatus even when Layer 1 is skipped, never by hand', () => {
  const t = reviewHandoffSection();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/\$FINDINGS_CLI init \. --issue <issue> --branch <branch>/.test(t), 'a skipped Layer 1 starts an empty pass with init before status');
  assert.ok(/(skipped|did not run)[^.]*init|init[^.]*(skipped|did not run)/i.test(flat), 'the init step is tied to a skipped Layer 1');
  assert.ok(!/findingsStatus\s*=\s*['"]/.test(t), 'findingsStatus is never assigned a literal');
});

test('review ai-review.md scopes the 0.5 re-run to every Layer 1 fix commit through a persisted base, not HEAD~1', () => {
  const s = read(AI_REVIEW_REL);
  assert.ok(/git rev-parse HEAD > \.envoy\/review\/l1-base/.test(L1_RESOLVE()), 'Apply Fixes writes the pre-fix commit to .envoy/review/l1-base');
  const rerun = aiReviewSection(/^## If Layer 1 Produced Fixes: Re-run Layer 0\.5.*$/m, /^## /m);
  assert.ok(rerun.includes('git diff --name-only "$(cat .envoy/review/l1-base)"..HEAD'), 'the 0.5 re-run diffs from the persisted .envoy/review/l1-base');
  assert.ok(!/HEAD~1/.test(s), 'no HEAD~1 scope left in ai-review.md');
  assert.ok(!/L1_BASE=/.test(s), 'no shell variable that would not survive between Bash calls');
  assert.ok(/rm -f \.envoy\/review\/l1-base/.test(L1_STEP1()), 'Step 1 clears a stale l1-base from an earlier pass');
});

test('review SKILL.md frontmatter does not fork (Layer 1 asks the user)', () => {
  const lines = frontmatterLines(read('skills/review/SKILL.md')) || [];
  assert.ok(lines.length > 0, 'review SKILL.md must have frontmatter');
  assert.ok(!lines.some((l) => /^context:\s*fork\b/.test(l)), 'review must not set context: fork');
});

test('review SKILL.md parses findingsStatus and findingsCounts from one status output and stops on an unknown word', () => {
  const t = reviewHandoffSection();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/findingsStatus/.test(t) && /first line/i.test(flat), 'findingsStatus is the first line of the output');
  assert.ok(t.includes('/^(\\w+): (\\d+)$/'), 'findingsCounts parse the "name: N" lines with /^(\\w+): (\\d+)$/');
  assert.ok(/stop/i.test(flat) && /not `?approved`? or `?changes-required`?/i.test(flat), 'stops when the first word is not approved or changes-required');
  assert.ok(/one `?\$FINDINGS_CLI status \.`? output|same output|one output/i.test(flat), 'both come from one status output');
});

test('review SKILL.md defines layer1Ran and layer1Committed and runs init only when Layer 1 did not run', () => {
  const t = reviewHandoffSection();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/`layer1Ran`/.test(t) && /`layer1Committed`/.test(t), 'layer1Ran and layer1Committed are defined in the prose');
  assert.ok(/l1-base/.test(t), 'layer1Committed is read from the persisted .envoy/review/l1-base');
  assert.ok(/only when `?layer1Ran`? is `?false`?/i.test(flat), 'init runs only when layer1Ran is false');
  assert.ok(/never (run `?init`? )?after Layer 1 ran/i.test(flat), 'never init after Layer 1 ran (it would drop its findings)');
});

test('review ai-review.md waiver reason is the user\'s own answer text, never agent-written', () => {
  const t = L1_RESOLVE();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/\$FINDINGS_CLI waive \. <id> "<the user's answer text>"/.test(t), 'waive passes the user answer text, quoted');
  assert.ok(/user's own (answer|words)/i.test(flat) && /never (agent-written|written by the agent)/i.test(flat), 'the reason is the user\'s own answer, never agent-written');
});

test('review SKILL.md Layer 1 report row and handoff findings count come from the status counts', () => {
  const s = read('skills/review/SKILL.md');
  const row = s.split('\n').find((l) => /^\| 1: AI Review \|.*✓/.test(l)) || '';
  assert.ok(/waived/.test(row) && /rejected/.test(row), 'the Layer 1 report row shows waived and rejected counts');
  const flat = reviewHandoffSection().replace(/\s+/g, ' ');
  assert.ok(/same (command|output)/i.test(flat), 'report row and handoff counts come from the same status output');
});

test('review SKILL.md lists envoy:finding-refuter in Spawns and allows AskUserQuestion', () => {
  const s = read('skills/review/SKILL.md');
  assert.ok(/^- Layer 1:[^\n]*`envoy:finding-refuter`/m.test(s), 'Spawns lists envoy:finding-refuter for Layer 1');
  const lines = frontmatterLines(s) || [];
  assert.ok(lines.some((l) => /^\s+-\s+AskUserQuestion\s*$/.test(l)), 'review allowed-tools must list AskUserQuestion');
});

test('review ai-review.md resolves confirmed findings by tier: floor fixed without a question, reflex asked', () => {
  const t = L1_RESOLVE();
  assert.ok(t, 'ai-review.md must carry the "## Apply Fixes from Layer 1" section');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/`floor`[^.]*fix/i.test(flat) && /no question/i.test(flat), 'a confirmed floor finding is fixed with no question');
  assert.ok(/\$FINDINGS_CLI resolve \. <id> <sha>/.test(t), 'a fix is recorded with $FINDINGS_CLI resolve . <id> <sha>');
  assert.ok(/`reflex`/.test(t) && /AskUserQuestion/.test(t) && /recommended/i.test(flat), 'a confirmed reflex finding goes to AskUserQuestion with fix recommended');
  assert.ok(/\$FINDINGS_CLI waive \. <id>/.test(t), 'a waiver is stored with $FINDINGS_CLI waive');
  assert.ok(/specific to this change/i.test(flat), 'the waiver reason is specific to this change');
});

test('review ai-review.md says only the user grants a waiver', () => {
  const flat = L1_RESOLVE().replace(/\s+/g, ' ');
  assert.ok(/only the user grants a waiver/i.test(flat), 'states that only the user grants a waiver');
  assert.ok(/never waives? on (its|your) own/i.test(flat), 'the agent never waives on its own');
});

test('review ai-review.md reports finish and rejected, and asks needs_validation through AskUserQuestion into verdicts', () => {
  const t = L1_RESOLVE();
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/`finish`/.test(t) && /not acted on/i.test(flat), 'finish findings are listed and not acted on');
  assert.ok(/rejected/.test(t) && /reason/.test(t), 'rejected findings are listed with their reason');
  assert.ok(/needs_validation/.test(t) && /`question`/.test(t), 'needs_validation is asked with the refuter question text');
  assert.ok(/\$FINDINGS_CLI verdicts \./.test(t), 'the answer is saved via $FINDINGS_CLI verdicts');
  assert.ok(/"verdict"\s*:\s*"confirmed"[^}]*"tier"/.test(t) && /"verdict"\s*:\s*"rejected"[^}]*"reason"/.test(t),
    'the answer is a confirmed verdict with a tier or a rejected verdict with a reason');
  assert.ok(!/lib\/review-findings\.js/.test(t), 'resolution reaches the CLI only via $FINDINGS_CLI');
});

// --- CodeRabbit comments that repeat a rejected finding (#100 task-15) ------
// A comment that repeats a finding the refuter rejected (or the user waived) is
// answered with the recorded reason, through `review-findings.js match`.

const CR_SKILL_REL = 'skills/coderabbit-pr-review/SKILL.md';

test('coderabbit SKILL.md runs review-findings.js match through the plugin root, guarded by the findings file', () => {
  const s = read(CR_SKILL_REL);
  assert.ok(/\$\{CLAUDE_PLUGIN_ROOT:-\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\}\/lib\/review-findings\.js"? match \. "<path>" <line>/.test(s),
    'SKILL.md must run ${CLAUDE_PLUGIN_ROOT:-${CLAUDE_SKILL_DIR}/../..}/lib/review-findings.js match . "<path>" <line>');
  assert.ok(/\.envoy\/review\/findings\.json/.test(s), 'the match check is guarded by .envoy/review/findings.json');
  assert.ok(!/(^|[\s"'`])lib\/review-findings\.js/m.test(s), 'no bare cwd-relative lib/review-findings.js path');
});

test('coderabbit SKILL.md replies with the exact prefix, resolves the thread and dispatches no investigation on a hit', () => {
  const s = read(CR_SKILL_REL);
  const flat = s.replace(/\s+/g, ' ');
  assert.ok(/Checked during the Envoy review: /.test(s), 'reply prefix "Checked during the Envoy review:"');
  assert.ok(/waiverReason/.test(s) && /`reason`/.test(s), 'the reply carries reason or waiverReason');
  assert.ok(/resolve/i.test(flat) && /Step 6/.test(flat), 'a hit resolves the thread with the Step 6 command');
  assert.ok(/no investigation/i.test(flat) || /not dispatch an investigation/i.test(flat), 'a hit dispatches no investigation');
  assert.ok(/no match/i.test(flat) && /unchanged/i.test(flat), 'no file or no match leaves Steps 4–6 unchanged');
});

// --- task-15 fix round -------------------------------------------------------

function crMatchSection() {
  const s = read(CR_SKILL_REL);
  const start = s.search(/^#### Check each comment against the Envoy review findings/m);
  const end = s.search(/^### Step 4\b/m);
  return start >= 0 && end > start ? s.slice(start, end) : '';
}

test('coderabbit match check compares the claim before replying; a different or unsure defect runs Steps 4–6', () => {
  const t = crMatchSection();
  assert.ok(t, 'the match subsection must exist before Step 4');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/`claim`/.test(t), "the hit compares the comment with the finding's `claim`");
  assert.ok(/same defect/i.test(flat), 'same defect → reply and resolve');
  assert.ok(/different defect/i.test(flat) && /unsure/i.test(flat), 'a different defect or unsure → treat as no match');
});

test('coderabbit match check treats a non-zero exit as no match and never reads stderr as a hit', () => {
  const flat = crMatchSection().replace(/\s+/g, ' ');
  assert.ok(/non-zero exit/i.test(flat), 'a non-zero exit from match is named');
  assert.ok(/stderr/i.test(flat) && /never/i.test(flat), 'stderr is never treated as a hit');
});

test('coderabbit hit reply builds the body safely and names the id sources', () => {
  const t = crMatchSection();
  assert.ok(/jq -n --arg body/.test(t) && /--input -/.test(t), 'the hit reply passes the body as JSON via jq -n --arg body … | gh api … --input -');
  assert.ok(!/--field body="[^"\n]*Checked during the Envoy review/.test(t), 'the reason is never interpolated into a double-quoted --field body');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/`<comment-id>`[^.]*Step 1/.test(flat), '<comment-id> comes from the Step 1 id field');
  assert.ok(/`<thread-node-id>`[^.]*Step 6/.test(flat), '<thread-node-id> comes from the Step 6 lookup');
});

test('coderabbit SKILL.md places the match check before Step 4', () => {
  const s = read(CR_SKILL_REL);
  const m = s.indexOf('review-findings.js" match');
  const step4 = s.search(/^### Step 4\b/m);
  assert.ok(m >= 0 && step4 >= 0 && m < step4, 'the match check must sit before ### Step 4');
});

// ---------------------------------------------------------------------------
// Brainstorm runs a builder check on the payload before the issue is created
// (#100 task-18).

const BS_SKILL_REL = 'skills/brainstorm/SKILL.md';
const BS_BUILDER_REL = 'skills/brainstorm/steps/builder-check.md';

function readIfExists(rel) {
  const p = path.join(REPO_ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

function bsSection(headingRe, stopRe) {
  const s = read(BS_SKILL_REL);
  const m = s.match(headingRe);
  if (!m) return '';
  const rest = s.slice(m.index + m[0].length);
  const end = rest.search(stopRe);
  return end >= 0 ? rest.slice(0, end) : rest;
}

test('brainstorm SKILL.md names steps/builder-check.md after the payload draft and before gh issue create', () => {
  const p4 = bsSection(/^### Phase 4: Create GitHub Issue and Task Handoff.*$/m, /^### /m);
  assert.ok(p4, 'SKILL.md must carry ### Phase 4: Create GitHub Issue and Task Handoff');
  const draft = p4.search(/Draft the spec-driven payload/);
  const check = p4.indexOf('steps/builder-check.md');
  const create = p4.indexOf('gh issue create');
  assert.ok(draft >= 0 && create > draft, 'Phase 4 drafts the payload before gh issue create');
  assert.ok(check > draft, 'steps/builder-check.md is named after the payload draft');
  assert.ok(check >= 0 && check < create, 'steps/builder-check.md is named before gh issue create');
});

test('brainstorm existing-issue mode runs the builder check before the issue edit', () => {
  const ex = bsSection(/^### Phase 4 — existing-issue mode.*$/m, /^### /m);
  assert.ok(ex, 'SKILL.md must carry ### Phase 4 — existing-issue mode');
  const check = ex.indexOf('steps/builder-check.md');
  const edit = ex.indexOf('gh issue edit');
  assert.ok(check >= 0 && edit > check, 'existing-issue mode names steps/builder-check.md before gh issue edit');
});

test('brainstorm checklist has a line for the builder check', () => {
  const s = read(BS_SKILL_REL);
  const checklist = s.split('\n').filter((l) => /^- \[ \] /.test(l));
  assert.ok(checklist.some((l) => l.includes('steps/builder-check.md') && /builder check/i.test(l)),
    'the top checklist must have a "- [ ]" line naming the builder check and steps/builder-check.md');
});

test('brainstorm SKILL.md states the schema path for the builder check once, through the skill directory', () => {
  const s = read(BS_SKILL_REL);
  assert.ok(/\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\/lib\/schemas\/tasks\.json/.test(s),
    'SKILL.md must give the schema path as ${CLAUDE_SKILL_DIR}/../../lib/schemas/tasks.json');
});

test('brainstorm builder-check.md holds one Agent({ dispatch: general-purpose on sonnet', () => {
  const t = readIfExists(BS_BUILDER_REL);
  assert.ok(t, `${BS_BUILDER_REL} must exist`);
  const blocks = agentBlocks(t);
  assert.strictEqual(blocks.length, 1, 'the step file holds exactly one Agent({ block');
  const b = blocks[0].lines.join('\n');
  assert.ok(/^\s*subagent_type\s*:\s*["']general-purpose["']/m.test(b), 'the block uses subagent_type: "general-purpose"');
  assert.ok(/^\s*model\s*:\s*["']sonnet["']/m.test(b), 'the block uses model: "sonnet"');
});

test('brainstorm builder prompt gives both paths and asks, as the implementer, for the three lists', () => {
  const blocks = agentBlocks(readIfExists(BS_BUILDER_REL));
  const b = blocks.length ? blocks[0].lines.join('\n').replace(/\s+/g, ' ') : '';
  assert.ok(/payload/i.test(b) && /schema/i.test(b), 'the prompt gives the payload path and the schema path');
  assert.ok(/implementer/i.test(b), 'the prompt asks the agent to read as the implementer of this list');
  assert.ok(/questions?[^.]*before (work|you) can start/i.test(b), 'ask (1): questions to answer before work can start');
  assert.ok(/behaviou?r lines?[^.]*no test can check/i.test(b) && /why/i.test(b), 'ask (2): behaviour lines no test can check, and why');
  assert.ok(/constraints/.test(b) && /reviewFocus/.test(b), 'ask (3): proposed constraints and per-task reviewFocus lines');
});

test('brainstorm builder check loop: one AskUserQuestion per question, payload updated, at most two runs', () => {
  const t = readIfExists(BS_BUILDER_REL).replace(/\s+/g, ' ');
  assert.ok(/AskUserQuestion/.test(t) && /one (question )?per call/i.test(t), 'each question goes to AskUserQuestion, one per call');
  assert.ok(/update the payload/i.test(t), 'the payload is updated with the answers');
  assert.ok(/at most two|at most twice/i.test(t), 'the check runs at most two times in total');
});

test('brainstorm builder check rewrites an untestable line as given/when/then or moves it to acceptance as a manual check', () => {
  const t = readIfExists(BS_BUILDER_REL).replace(/\s+/g, ' ');
  assert.ok(/given\/when\/then/i.test(t), 'an untestable line is rewritten as a given/when/then a test can check');
  assert.ok(/acceptance/i.test(t) && /manual check/i.test(t) && /\bmanual\b/.test(t),
    'or it moves to acceptance as a manual check with the word "manual"');
});

test('brainstorm SKILL.md stays below 20000 bytes', () => {
  const size = Buffer.byteLength(read(BS_SKILL_REL), 'utf8');
  assert.ok(size < 20000, `SKILL.md is ${size} bytes`);
});

// --- task-18 fix round -------------------------------------------------------

const WRITE_TASKS = path.join(REPO_ROOT, 'skills', 'brainstorm', 'write-tasks.js');

function payloadFixture(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-tasks-check-'));
  tmpRoots.push(dir);
  const file = path.join(dir, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(payload));
  return { dir, file };
}

function specTask(extra = {}) {
  return Object.assign({
    id: 'task-1', title: 'T', intent: 'why',
    behavior: ['Given a, when b, then c'], files: ['a.js'], acceptance: ['ok'],
  }, extra);
}

function runCheck(payload) {
  const { dir, file } = payloadFixture(payload);
  const r = spawnSync(process.execPath, [WRITE_TASKS, '--check', file], { cwd: dir, encoding: 'utf8' });
  return { r, dir };
}

test('write-tasks --check passes a valid payload with no issue number and writes nothing', () => {
  const { r, dir } = runCheck({ $schemaVersion: '1', strategy: 'batch', tasks: [specTask()] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(dir, '.envoy-tasks')), '--check must not write .envoy-tasks/');
  assert.ok(!/envoy-tasks:/.test(r.stdout), '--check prints no issue markdown');
});

test('write-tasks --check fails a payload whose task has no behavior', () => {
  const t = specTask();
  delete t.behavior;
  const { r } = runCheck({ $schemaVersion: '1', tasks: [t] });
  assert.strictEqual(r.status, 1);
  assert.ok(/behavior/.test(r.stderr), `stderr names the missing field: ${r.stderr}`);
});

test('write-tasks --check fails a reviewFocus list of six lines', () => {
  const { r } = runCheck({ $schemaVersion: '1', tasks: [specTask({ reviewFocus: ['1', '2', '3', '4', '5', '6'] })] });
  assert.strictEqual(r.status, 1);
  assert.ok(/reviewFocus/.test(r.stderr), `stderr names reviewFocus: ${r.stderr}`);
});

test('brainstorm validates the payload with write-tasks --check after the builder check and before gh issue create', () => {
  const p4 = bsSection(/^### Phase 4: Create GitHub Issue and Task Handoff.*$/m, /^### /m);
  const check = p4.indexOf('steps/builder-check.md');
  const validate = p4.search(/node "\$\{CLAUDE_SKILL_DIR\}\/write-tasks\.js" --check \S+/);
  const create = p4.indexOf('gh issue create');
  assert.ok(validate > check && check >= 0, 'the --check command comes after the builder check');
  assert.ok(validate >= 0 && validate < create, 'the --check command comes before gh issue create');
  const flat = p4.replace(/\s+/g, ' ');
  assert.ok(/fix the payload and validate again/i.test(flat), 'on failure: fix the payload and validate again');
  assert.ok(/never create the issue with an invalid payload/i.test(flat), 'never create the issue with an invalid payload');
});

test('brainstorm existing-issue mode validates the payload before gh issue edit and names both steps by their labels', () => {
  const p4 = bsSection(/^### Phase 4: Create GitHub Issue and Task Handoff.*$/m, /^### /m);
  const ex = bsSection(/^### Phase 4 — existing-issue mode.*$/m, /^### /m);
  for (const label of ['Step 1b — Builder check', 'Step 1c — Validate the payload']) {
    assert.ok(p4.includes(`**${label}.**`), `Phase 4 carries the bold label **${label}.**`);
    assert.ok(ex.includes(label), `existing-issue mode refers to "${label}"`);
  }
  assert.ok(!/step 1b above/.test(ex), 'no loose "step 1b above" reference');
  const v = ex.search(/write-tasks\.js" --check|Step 1c — Validate the payload/);
  assert.ok(v >= 0 && v < ex.indexOf('gh issue edit'), 'validation is named before gh issue edit');
});

test('brainstorm SKILL.md keeps the builder-check paths on unbroken lines', () => {
  const s = read(BS_SKILL_REL);
  assert.ok(/^- payload file: /m.test(s) && /^- schema path: /m.test(s), 'payload file and schema path are list items');
  assert.ok(!/Paths\n\s*for the check:/.test(s), 'no "Paths / for the check:" line break');
});

test('brainstorm builder check retries once on an unparseable reply, outside the two-run cap, then skips', () => {
  const t = readIfExists(BS_BUILDER_REL).replace(/\s+/g, ' ');
  assert.ok(/not (exactly )?one parseable json block/i.test(t), 'names the bad-reply case: not one parseable json block');
  assert.ok(/dispatch (it )?again once/i.test(t), 'a bad reply is dispatched again once');
  assert.ok(/does not count toward the two-run cap/i.test(t), 'the retry does not count toward the two-run cap');
  assert.ok(/check was skipped/i.test(t) && /continue/i.test(t), 'a second bad reply: tell the user the check was skipped and continue');
});

test('brainstorm builder check gates adopted lines through one AskUserQuestion with Keep all / Strike lines', () => {
  const t = readIfExists(BS_BUILDER_REL).replace(/\s+/g, ' ');
  assert.ok(/one AskUserQuestion/i.test(t), 'one AskUserQuestion shows the proposed constraints and reviewFocus');
  assert.ok(t.includes('"Keep all (Recommended)"') && t.includes('"Strike lines"'), 'the two options are "Keep all (Recommended)" and "Strike lines"');
  assert.ok(/remove the lines the user strikes/i.test(t), 'struck lines are removed');
  assert.ok(!/conflict with what the user approved in Phase 3\.5/.test(t), 'no vague Phase 3.5 conflict rule');
  assert.ok(/trim[^.]*reviewFocus[^.]*5|reviewFocus[^.]*trim[^.]*5/i.test(t), 'a reviewFocus list longer than 5 is trimmed to 5');
});

test('brainstorm builder check second run: payload rewritten before each run, run 2 merged with run 1, one gate after the last run', () => {
  const t = readIfExists(BS_BUILDER_REL).replace(/\s+/g, ' ');
  assert.ok(/rewrite the payload file at its path before each run/i.test(t), 'the payload file is rewritten at its path before each run');
  assert.ok(/merged? with (those from )?run 1/i.test(t) || /merge[^.]*run 2[^.]*run 1/i.test(t), 'run 2 constraints and reviewFocus are merged with run 1');
  assert.ok(/after the last run/i.test(t), 'one summary/gate after the last run');
});

// ---------------------------------------------------------------------------
// Brainstorm asks through the question tool, widens before it narrows, keeps
// its payload in the repo, and sizes tasks by context (#100 task-19).

const BS_PAYLOAD_PATH = '.envoy/brainstorm/tasks-payload.json';

for (const [label, headingRe] of [
  ['Phase 1', /^### Phase 1: Understanding the Idea.*$/m],
  ['Phase 3', /^### Phase 3: Presenting the Design.*$/m],
  ['Phase 3.5', /^### Phase 3\.5: Scope Confirmation.*$/m],
]) {
  test(`brainstorm ${label} asks through AskUserQuestion, one question per call, recommended option first`, () => {
    const sec = bsSection(headingRe, /^### /m);
    assert.ok(sec, `SKILL.md must carry the ${label} heading`);
    const flat = sec.replace(/\s+/g, ' ');
    assert.ok(/AskUserQuestion/.test(flat), `${label} names the AskUserQuestion tool`);
    assert.ok(/one question (per|each) (call|time)|one per call/i.test(flat), `${label} says one question per call`);
    assert.ok(/recommended (option|answer|choice)?\s*first|first (option|choice) is the recommended/i.test(flat),
      `${label} says recommended option first`);
  });
}

test('brainstorm Phase 1 treats the AskUserQuestion options as the multiple choice, with 2–4 options', () => {
  const sec = bsSection(/^### Phase 1: Understanding the Idea.*$/m, /^### /m);
  assert.ok(sec, 'SKILL.md must carry ### Phase 1: Understanding the Idea');
  const flat = sec.replace(/\s+/g, ' ');
  assert.ok(/options?[^.]*multiple choice|multiple choice[^.]*options?/i.test(flat),
    'Phase 1 says the AskUserQuestion options are the multiple choice');
  assert.ok(/2[-–]4 options/i.test(flat), 'Phase 1 gives 2–4 options');
  assert.ok(!/Prefer multiple choice questions when possible/.test(flat), 'no separate, unreconciled "Prefer multiple choice" item');
});

test('brainstorm Phase 2 lists every approach, the simplest and doing nothing, then narrows to one with the reason', () => {
  const raw = bsSection(/^### Phase 2: Exploring Approaches.*$/m, /^### /m);
  assert.ok(raw, 'SKILL.md must carry ### Phase 2: Exploring Approaches');
  const sec = raw.replace(/\s+/g, ' ');
  assert.ok(/(list|name) (every|all|each) (possible )?approach/i.test(sec), 'first list every approach');
  assert.ok(/simplest/i.test(sec), 'the list includes the simplest approach');
  assert.ok(/doing nothing|do nothing/i.test(sec), 'the list includes doing nothing');
  assert.ok(/narrow[^.]*\bone\b/i.test(sec) && /reason|why/i.test(sec), 'then narrow to one and give the reason');
  assert.ok(/never present the first idea as the only/i.test(sec), 'never present the first idea as the only one');
});

test('no /tmp/envoy-tasks-payload path remains in skills, docs or README.md', () => {
  const files = [...listMarkdown(path.join(REPO_ROOT, 'skills')), ...listMarkdown(path.join(REPO_ROOT, 'docs')),
    path.join(REPO_ROOT, 'README.md')];
  const hits = files.filter((f) => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('/tmp/envoy-tasks-payload'))
    .map((f) => path.relative(REPO_ROOT, f));
  assert.deepStrictEqual(hits, [], `files still naming /tmp/envoy-tasks-payload: ${hits.join(', ')}`);
});

test('brainstorm writes the payload to .envoy/brainstorm/tasks-payload.json and both write-tasks calls read it', () => {
  const s = read(BS_SKILL_REL);
  const p4 = bsSection(/^### Phase 4: Create GitHub Issue and Task Handoff.*$/m, /^### /m);
  const ex = bsSection(/^### Phase 4 — existing-issue mode.*$/m, /^### /m);
  assert.ok(p4.includes(`cat > ${BS_PAYLOAD_PATH} <<`), 'the heredoc writes the payload into the repo');
  const mk = p4.indexOf('mkdir -p .envoy/brainstorm');
  assert.ok(mk >= 0 && mk < p4.indexOf(`cat > ${BS_PAYLOAD_PATH}`), 'mkdir -p .envoy/brainstorm comes before the heredoc');
  const call = `write-tasks.js" "$ISSUE_NUMBER" ${BS_PAYLOAD_PATH}`;
  assert.ok(p4.includes(call), 'new-issue mode calls write-tasks.js with the repo payload path');
  assert.ok(ex.includes(call), 'existing-issue mode calls write-tasks.js with the repo payload path');
  assert.ok(p4.includes(`write-tasks.js" --check ${BS_PAYLOAD_PATH}`), 'the --check call reads the repo payload path');
  assert.ok(s.includes(`- payload file: \`${BS_PAYLOAD_PATH}\``), 'the builder-check payload file line names the repo path');
});

test('brainstorm Phase 4 example shows constraints, reviewFocus, dependsOn and a top-level outOfScope with item and reason', () => {
  const p4 = bsSection(/^### Phase 4: Create GitHub Issue and Task Handoff.*$/m, /^### /m);
  const m = p4.match(/<<'TASKS_EOF'\n([\s\S]*?)\nTASKS_EOF/);
  assert.ok(m, 'Phase 4 carries the TASKS_EOF heredoc');
  const example = JSON.parse(m[1]);
  assert.ok(Array.isArray(example.constraints) && example.constraints.length, 'top-level constraints');
  assert.ok(Array.isArray(example.outOfScope) && example.outOfScope.length, 'top-level outOfScope list');
  for (const o of example.outOfScope) {
    assert.ok(typeof o.item === 'string' && typeof o.reason === 'string', 'each outOfScope entry has item and reason');
  }
  assert.ok(example.tasks.some((t) => Array.isArray(t.reviewFocus) && t.reviewFocus.length <= 5), 'a task shows reviewFocus');
  assert.ok(example.tasks.some((t) => Array.isArray(t.dependsOn)), 'a task shows dependsOn');
  const { r } = runCheck(example);
  assert.strictEqual(r.status, 0, `write-tasks --check accepts the example: ${r.stderr}`);
});

test('task granularity is sized by one context window, not by minutes', () => {
  const t = read('contexts/discipline-task-granularity.md');
  assert.ok(!/2[-–]5 min/.test(t), 'no 2–5 min measure');
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/one implementer/i.test(flat) && /one context window/i.test(flat), 'one implementer, one context window');
  assert.ok(/test commit/i.test(flat) && /implementation commit/i.test(flat), 'with its test commit and its implementation commit');
  assert.ok(/split/i.test(flat), 'a bigger task is split');
  // Split heuristic a planner can apply (task-19 fix round).
  assert.ok(/one objective/i.test(flat), 'heuristic: one objective');
  assert.ok(/behaviou?r group/i.test(flat), 'heuristic: one behaviour group');
  assert.ok(/1[-–]3 files/.test(flat) && /module/i.test(flat), 'heuristic: usually 1–3 files in one module');
  assert.ok(/unrelated/i.test(flat), 'heuristic: no unrelated concerns');
  assert.ok(/more than one objective/i.test(flat) && /spans? (more than one |several |two or more )?modules/i.test(flat) && /unsure|not sure/i.test(flat),
    'split when: more than one objective, spans modules, or unsure one implementer can finish it');
  assert.ok(/Exact file paths/.test(t) && /One clear objective/.test(t), 'keeps the file-path and one-objective bullets');
});

test('pickup SKILL.md and the copilot brainstorm prompt carry no 2–5 min measure', () => {
  for (const rel of ['skills/pickup/SKILL.md', 'adapters/copilot/templates/prompts/brainstorm.prompt.md']) {
    assert.ok(!/2[-–]5 min/.test(read(rel)), `${rel} still names a 2–5 min measure`);
  }
  const line = read('skills/pickup/SKILL.md').split('\n').find((l) => l.includes('contexts/discipline-task-granularity.md') && /^- /.test(l));
  assert.ok(line && /one task\s*(=|is)\s*what one implementer finishes in one context window/i.test(line),
    `the pickup granularity line says "one task = what one implementer finishes in one context window": ${line}`);
});

test('brainstorm builder check second run: the rewrite before a run carries answers and untestable-line edits only', () => {
  const t = readIfExists(BS_BUILDER_REL).replace(/\s+/g, ' ');
  const hits = t.match(/answers and (the )?untestable-line edits only/gi) || [];
  assert.strictEqual(hits.length, 1, `"answers and untestable-line edits only" is stated exactly once (found ${hits.length})`);
  assert.ok(/constraints and reviewFocus wait for the gate/i.test(t), 'constraints and reviewFocus wait for the gate');
});
// --- out-of-scope ledger (#100 task-20) ------------------------------------

test('pickup worktree.md appends the out-of-scope list and commits it before task 1', () => {
  const t = read('skills/pickup/steps/worktree.md');
  assert.ok(t.includes('node "$ENVOY_ROOT/lib/out-of-scope.js" append <N> .envoy-tasks/<N>.json'),
    'runs the out-of-scope append CLI on the task file through $ENVOY_ROOT, as verify.md and tdd.md do');
  assert.ok(/cp [^\n]*\.envoy-tasks\/; \} && node "\$ENVOY_ROOT\//.test(t), 'the copy and the node command are one && chain');
  assert.ok(/if the node command exits non-zero, stop and report; do not continue to task 1/i.test(t.replace(/\s+/g, ' ')),
    'says to stop and report when the node command fails');
  assert.ok(/docs: record what #<n> leaves out/i.test(t), 'commit message "docs: record what #<n> leaves out"');
  assert.ok(t.includes('git add -- docs/out-of-scope.md'), 'stages docs/out-of-scope.md by explicit path');
  assert.ok(/git diff --cached --quiet -- docs\/out-of-scope\.md/.test(t), 'guards against an empty commit');
  assert.ok(/before task 1/i.test(t), 'runs before task 1');
  assert.ok(/git commit -m "docs: record what #<n> leaves out" -- docs\/out-of-scope\.md/i.test(t),
    'the commit is limited to docs/out-of-scope.md by pathspec');
  assert.ok(/\[ -f \.envoy-tasks\/<n>\.json \] \|\|/i.test(t) && /git rev-parse --path-format=absolute --git-common-dir/.test(t),
    'copies the task file from the main checkout when the worktree has none (migrateEnvoyState moves only .envoy/)');
});

test('pickup SKILL.md names docs/out-of-scope.md and lib/out-of-scope.js', () => {
  const t = read('skills/pickup/SKILL.md');
  assert.ok(t.includes('docs/out-of-scope.md'), 'names docs/out-of-scope.md');
  assert.ok(/^- `lib\/out-of-scope\.js`/m.test(t), 'lists lib/out-of-scope.js under Libraries used');
});

test('brainstorm Phase 1.5 reads docs/out-of-scope.md and names items excluded before', () => {
  const t = read('skills/brainstorm/SKILL.md');
  const start = t.indexOf('### Phase 1.5');
  const end = t.indexOf('### Phase 2', start);
  const phase = t.slice(start, end).replace(/\s+/g, ' ');
  assert.ok(phase.includes('docs/out-of-scope.md'), 'Phase 1.5 names docs/out-of-scope.md');
  assert.ok(/excluded before/i.test(phase), 'names a listed item as excluded before');
  assert.ok(/issue number/i.test(phase), 'with the issue number');
});


// --- debugging: one red command becomes the test (#100 task-22) ------------

const DEBUG_SKILL_REL = 'skills/systematic-debugging/SKILL.md';

function debugPhase(t, heading, nextHeading) {
  const start = t.indexOf(heading);
  assert.ok(start >= 0, `${heading} exists`);
  const end = nextHeading ? t.indexOf(nextHeading, start + heading.length) : -1;
  return t.slice(start, end > start ? end : undefined).replace(/\s+/g, ' ');
}

function stackSection(rel, name) {
  const t = read(rel);
  const m = t.match(new RegExp(`\\n## ${name}\\n([\\s\\S]*?)(?=\\n## |$)`));
  return m ? m[1] : null;
}

test('systematic-debugging carries no .NET/React layer block and no localhost:5000 curl', () => {
  const t = read(DEBUG_SKILL_REL);
  assert.ok(!t.includes('localhost:5000'), 'no localhost:5000 in the skill');
  assert.ok(!t.includes('For .NET/React stack'), 'no "For .NET/React stack" line in the skill');
});

test('systematic-debugging Phase 1 points a layer-boundary check at the stack profile ## Debugging section', () => {
  const p1 = debugPhase(read(DEBUG_SKILL_REL), '### Phase 1', '### Phase 2');
  assert.ok(/each layer boundary/i.test(p1), 'keeps a generic "each layer boundary" check');
  assert.ok(/## Debugging/.test(p1), 'points at the detected stack profile ## Debugging section');
});

test('systematic-debugging Phase 1 exit gate: one deterministic, seconds-fast red command, flaky made to fail more often, minimised', () => {
  const p1 = debugPhase(read(DEBUG_SKILL_REL), '### Phase 1', '### Phase 2');
  assert.ok(/exit gate/i.test(p1), 'Phase 1 names its exit gate');
  assert.ok(/\bone command\b/i.test(p1), 'the gate is one command');
  assert.ok(/fails deterministically/i.test(p1), 'the command fails deterministically');
  assert.ok(/runs in seconds/i.test(p1), 'the command runs in seconds');
  assert.ok(/flaky/i.test(p1) && /fail more often/i.test(p1), 'a flaky repro is first made to fail more often');
  assert.ok(/minimi[sz]e/i.test(p1) && /before Phase 2/i.test(p1), 'the repro is minimised before Phase 2');
});

test('systematic-debugging Phase 3 still forms one hypothesis at a time', () => {
  const p3 = debugPhase(read(DEBUG_SKILL_REL), '### Phase 3', '### Phase 4');
  assert.ok(/Form Single Hypothesis/.test(p3), 'keeps "Form Single Hypothesis"');
  assert.ok(/one hypothesis at a time/i.test(p3), 'says "one hypothesis at a time"');
  assert.ok(/one variable at a time/i.test(p3), 'keeps "one variable at a time"');
});

test('systematic-debugging Phase 4: the Phase 1 command becomes the test, [DEBUG-<id>] lines are removed by tag, the fix commit states the hypothesis', () => {
  const t = read(DEBUG_SKILL_REL);
  assert.ok(t.includes('DEBUG-'), 'the skill mentions a DEBUG- tag');
  const p4 = debugPhase(t, '### Phase 4', '## Red Flags');
  assert.ok(/Phase 1 command/i.test(p4) && /made permanent/i.test(p4), 'the test is the Phase 1 command made permanent');
  assert.ok(p4.includes('[DEBUG-<id>]'), 'temporary log lines carry a [DEBUG-<id>] tag');
  assert.ok(p4.includes("git grep -n --untracked '\\[DEBUG-<id>\\]'"), 'removal searches the tag with git grep -n --untracked');
  assert.ok(/before the test commit/i.test(p4), 'the tagged lines are removed before the test commit');
  assert.ok(/commit message states the confirmed hypothesis/i.test(p4), 'the fix commit message states the confirmed hypothesis');
});

test('stacks/dotnet.md has a ## Debugging section with the API curl, Serilog and PostgreSQL checks, before ## Resources', () => {
  const body = stackSection('stacks/dotnet.md', 'Debugging');
  assert.ok(body, 'stacks/dotnet.md has ## Debugging');
  assert.ok(body.includes('curl -v http://localhost:5000/api/endpoint'), 'carries the curl example');
  assert.ok(/Serilog/.test(body), 'names Serilog');
  assert.ok(/PostgreSQL/.test(body), 'names PostgreSQL');
  const t = read('stacks/dotnet.md');
  assert.ok(t.indexOf('## Sensitive Paths') < t.indexOf('## Debugging') && t.indexOf('## Debugging') < t.indexOf('## Resources'),
    '## Debugging sits after ## Sensitive Paths and before ## Resources');
});

test('stacks/react.md has a ## Debugging section with the browser console, network tab and API response checks, before ## Resources', () => {
  const body = stackSection('stacks/react.md', 'Debugging');
  assert.ok(body, 'stacks/react.md has ## Debugging');
  assert.ok(/console/i.test(body), 'names the browser console');
  assert.ok(/network tab/i.test(body), 'names the network tab');
  assert.ok(/API response/i.test(body), 'names the API response');
  const t = read('stacks/react.md');
  assert.ok(t.indexOf('## Sensitive Paths') < t.indexOf('## Debugging') && t.indexOf('## Debugging') < t.indexOf('## Resources'),
    '## Debugging sits after ## Sensitive Paths and before ## Resources');
});


// --- task-22 fix round -------------------------------------------------------

test('systematic-debugging Phase 4 removes [DEBUG-<id>] lines before the test commit and Verify re-runs the search', () => {
  const p4 = debugPhase(read(DEBUG_SKILL_REL), '### Phase 4', '## Red Flags');
  const removeAt = p4.search(/remove every `\[DEBUG-<id>\]` line/i);
  const testCommitAt = p4.indexOf('Commit: `test(<scope>)');
  assert.ok(removeAt >= 0, 'Phase 4 says to remove every [DEBUG-<id>] line');
  assert.ok(testCommitAt > removeAt, 'the removal step comes before the test commit step');
  assert.ok(/replace `<id>` with the real id/i.test(p4), 'says to replace <id> with the real id');
  const verify = debugPhase(read(DEBUG_SKILL_REL), '**Verify Fix**', '**If 3+ Fixes Failed');
  assert.ok(verify.includes("git grep -n --untracked '\\[DEBUG-<id>\\]'") && /prints nothing/i.test(verify),
    'Verify keeps the final search-prints-nothing check');
  assert.ok(!/grep -rn '\\\[DEBUG-<id>\\\]' \./.test(p4), 'no unbounded grep -rn over the whole tree (node_modules, .git)');
});

test('systematic-debugging Phase 4 fix commit carries a "Root cause:" body line', () => {
  const p4 = debugPhase(read(DEBUG_SKILL_REL), '### Phase 4', '## Red Flags');
  assert.ok(p4.includes('`Root cause: <confirmed hypothesis>`'), 'the fix commit body line "Root cause: <confirmed hypothesis>"');
});

test('systematic-debugging Phase 1 escape hatch: no command possible -> tell the user, nearest check, user OK before Phase 2', () => {
  const t = read(DEBUG_SKILL_REL);
  const p1 = debugPhase(t, '### Phase 1', '### Phase 2');
  assert.ok(/no command is possible/i.test(p1), 'names the case where no command is possible');
  assert.ok(/UI-only/i.test(p1) && /prod-only/i.test(p1), 'gives UI-only and prod-only as examples');
  assert.ok(/nearest check/i.test(p1), 'states the nearest check');
  assert.ok(/Playwright script/i.test(p1) && /log query/i.test(p1) && /expected vs actual/i.test(p1),
    'nearest check: a Playwright script, a log query, or manual steps with expected vs actual');
  assert.ok(/user's OK before Phase 2/i.test(p1), "gets the user's OK before Phase 2");
  const qr = t.split('\n').find((l) => l.startsWith('| **1. Root Cause**')) || '';
  assert.ok(/nearest check/i.test(qr) && /user's OK/i.test(qr), 'Quick Reference Phase 1 row allows the same exception');
  const qr4 = t.split('\n').find((l) => l.startsWith('| **4. Implementation**')) || '';
  assert.ok(qr4.includes('remove `[DEBUG-<id>]` lines, Phase 1 command becomes the test, fix'),
    `Quick Reference Phase 4 row lists the order: remove DEBUG lines, Phase 1 command becomes the test, fix: ${qr4}`);
  const flag = t.split('\n').find((l) => /^- Forming a hypothesis before you have one red command/.test(l)) || '';
  assert.ok(/nearest check/i.test(flag) && /user's OK/i.test(flag), 'the Red Flag allows the same exception');
});

test('root-cause-tracing.md tags its temporary log examples with [DEBUG-<id>]', () => {
  const t = read('skills/systematic-debugging/root-cause-tracing.md');
  assert.ok(/_logger\.LogDebug\("\[DEBUG-<id>\] GetByIdAsync/.test(t), 'the .NET LogDebug example carries [DEBUG-<id>]');
  assert.ok(/console\.debug\('\[DEBUG-<id>\] useUser called'/.test(t), 'the React console.debug example carries [DEBUG-<id>]');
  const rows = t.split('\n').filter((l) => /^\| (\.NET|React) \| `(_logger\.LogDebug|console\.debug)/.test(l));
  assert.strictEqual(rows.length, 2, 'the two logging rows of the Stack Trace Tips table exist');
  for (const r of rows) assert.ok(r.includes('[DEBUG-<id>]'), `the table row names the tag: ${r}`);
});

test('stack ## Debugging examples search the tag with git grep -n --untracked', () => {
  for (const rel of ['stacks/react.md', 'stacks/dotnet.md']) {
    const body = stackSection(rel, 'Debugging') || '';
    assert.ok(/git grep -n --untracked '\\\[DEBUG-142\\\]'/.test(body), `${rel} uses git grep -n --untracked`);
    assert.ok(!/grep -rn '\\\[DEBUG-/.test(body), `${rel} has no grep -rn form left`);
  }
});


// --- TDD: tests that cannot fail, and a mutation check (#100 task-23) -------

const TDD_SKILL_REL = 'skills/test-driven-development/SKILL.md';

function tddSection(heading, nextHeading) {
  const t = read(TDD_SKILL_REL);
  const start = t.indexOf(heading);
  assert.ok(start >= 0, `${heading} exists`);
  const end = t.indexOf(nextHeading, start + heading.length);
  assert.ok(end > start, `${nextHeading} follows ${heading}`);
  return t.slice(start, end);
}

function goodTestsRows() {
  return tddSection('## Good Tests', '## Why Order Matters').split('\n').filter((l) => /^\| \*\*/.test(l));
}

test('TDD Good Tests table: the expected value is a literal, never recomputed with the implementation logic', () => {
  const row = goodTestsRows().find((r) => /literal/i.test(r)) || '';
  assert.ok(row, 'a Good Tests row names a literal expected value');
  assert.ok(/never recomputed/i.test(row) && /implementation's logic/i.test(row),
    `the row says never recomputed with the implementation's logic: ${row}`);
});

test('TDD Good Tests table: a test asserts through the public interface', () => {
  const row = goodTestsRows().find((r) => /public interface/i.test(r)) || '';
  assert.ok(row, 'a Good Tests row names the public interface');
  assert.ok(/private|internal/i.test(row.split('|')[3] || ''), `the Bad cell names private fields or internals: ${row}`);
});

test('TDD Good Tests Fast row: database/network tests are not bad, they go in a marked lane', () => {
  const row = goodTestsRows().find((r) => r.startsWith('| **Fast**')) || '';
  assert.ok(row, 'the Fast row exists');
  const bad = row.split('|')[3] || '';
  assert.ok(!/database|network/i.test(bad), `the Fast row Bad cell does not list database/network: ${bad}`);
  assert.ok(/database lane/i.test(row) && /marked/i.test(row), `a database/network test goes in the database lane, marked so: ${row}`);
});

test('TDD Verify GREEN is followed by one mutation check: change one condition, see red, undo, rewrite a test that stays green', () => {
  const g = tddSection('### Verify GREEN', '### REFACTOR').replace(/\s+/g, ' ');
  assert.ok(/mutation check/i.test(g), 'Verify GREEN names a mutation check');
  assert.ok(/change one condition/i.test(g), 'change one condition in the implementation');
  assert.ok(/see red/i.test(g), 'run the test and see red');
  assert.ok(/undo/i.test(g), 'undo the change');
  assert.ok(/stays green/i.test(g) && /rewr/i.test(g), 'a test that stays green is rewritten');
  assert.ok(g.search(/mutation check/i) > g.indexOf('Test passes'), 'the mutation check comes after the GREEN pass');
});

test('TDD SKILL.md stays below 20000 bytes', () => {
  const size = fs.statSync(path.join(REPO_ROOT, TDD_SKILL_REL)).size;
  assert.ok(size < 20000, `size ${size} < 20000`);
});


// --- task-23 fix round -------------------------------------------------------

test('TDD mutation check re-runs the test to green after the undo (Verify GREEN, checklist, Bug Fix example)', () => {
  const g = tddSection('### Verify GREEN', '### REFACTOR').replace(/\s+/g, ' ');
  assert.ok(/undo[^.]*re-run the test and confirm green again/i.test(g), 'Verify GREEN: after undo, re-run the test and confirm green again');
  const item = read(TDD_SKILL_REL).split('\n').find((l) => /^- \[ \] .*mutation check/i.test(l)) || '';
  assert.ok(/undid it/i.test(item) && /green again/i.test(item), `checklist item: undo and green again: ${item}`);
  const ex = tddSection('## Example: Bug Fix with TDD', '## The Bottom Line').replace(/\s+/g, ' ');
  assert.ok(/\*\*Mutation check:\*\*[^*]*undo[^*]*re-run[^*]*green again/i.test(ex), 'Bug Fix example: undo, re-run, green again');
});

test('TDD Fast row: the database lane runs outside the fast red/green loop, at review time or in CI', () => {
  const row = goodTestsRows().find((r) => r.startsWith('| **Fast**')) || '';
  const good = row.split('|')[2] || '';
  assert.ok(/outside the fast red\/green loop/i.test(good) && /review time or in CI/i.test(good),
    `the Good cell says the lane runs outside the red/green loop, at review time or in CI: ${good}`);
});


// --- task-24: visual review URL, two widths, fresh judge --------------------

const VR_REL = 'skills/visual-review/SKILL.md';
const VR_LAYER_REL = 'skills/review/layers/visual.md';
const VERIFY_REL = 'skills/verification/SKILL.md';

function allFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? allFiles(p) : [p];
  });
}

test('no file under skills/ holds the literal 5173', () => {
  const hits = allFiles(path.join(REPO_ROOT, 'skills')).flatMap((f) =>
    fs.readFileSync(f, 'utf8').split('\n')
      .map((l, i) => (l.includes('5173') ? `${path.relative(REPO_ROOT, f)}:${i + 1}` : null))
      .filter(Boolean));
  assert.deepStrictEqual(hits, [], `5173 found:\n${hits.join('\n')}`);
});

for (const rel of [VR_REL, VR_LAYER_REL, VERIFY_REL]) {
  test(`${rel} builds the page URL from lib/dev-server.js resolveUrl and asks through AskUserQuestion on null`, () => {
    const t = read(rel);
    assert.ok(/dev-server\.js"? url\b/.test(t) || /\bresolveUrl\b/.test(t), 'the URL comes from `dev-server.js url` / resolveUrl');
    const flat = t.replace(/\s+/g, ' ');
    assert.ok(/AskUserQuestion/.test(flat), 'names AskUserQuestion');
    assert.ok(/(null|empty)[^.]*AskUserQuestion|AskUserQuestion[^.]*(null|empty)/i.test(flat),
      'on a null/empty URL the skill asks the user through AskUserQuestion');
  });
}

// visual-review starts the dev server itself, so its Step 1 asks for the
// framework default port too; the health checks keep the probed url (#100 review-fix).
test('visual-review Step 1 gets the start URL with `dev-server.js url --allow-default`', () => {
  const t = read(VR_REL);
  const step1 = t.slice(t.indexOf('### Step 1'), t.indexOf('### Step 2'));
  assert.ok(/dev-server\.js"? url --allow-default\b/.test(step1), 'Step 1 runs `dev-server.js url --allow-default`');
  assert.ok(!/\(Next: 3000\)/.test(t), 'the old "(Next: 3000)" wording is gone');
  assert.ok(/default/i.test(step1) && /3000/.test(step1), 'Step 1 says a framework default port is returned unprobed');
});

for (const rel of [VR_LAYER_REL, VERIFY_REL]) {
  test(`${rel} keeps the probed url (no --allow-default) and says null means no server answers`, () => {
    const t = read(rel);
    assert.ok(!/--allow-default|allowUnprobedDefault/.test(t), 'health check stays on the probed url');
    const flat = t.replace(/\s+/g, ' ');
    assert.ok(/null[^.]*no server answers|no server answers[^.]*null/i.test(flat), 'says null means no server answers');
  });
}

test('verification allowed-tools pins AskUserQuestion', () => {
  const lines = frontmatterLines(read(VERIFY_REL));
  assert.ok(lines.some((l) => /^\s*-\s*AskUserQuestion\s*$/.test(l)), 'allowed-tools lists AskUserQuestion');
});

test('visual-review URL line runs from a consumer cwd and prints the override url', () => {
  const s = read(VR_REL);
  const line = s.split('\n').find((l) => /^APP_URL=\$\(node "\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\/lib\/dev-server\.js" url( --allow-default)?\)/.test(l.trim()));
  assert.ok(line, 'visual-review holds APP_URL=$(node "${CLAUDE_SKILL_DIR}/../../lib/dev-server.js" url [--allow-default])');
  const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-text-consumer-'));
  tmpRoots.push(consumer);
  fs.mkdirSync(path.join(consumer, '.envoy'));
  fs.writeFileSync(path.join(consumer, '.envoy', 'visual.json'), JSON.stringify({ url: 'http://localhost:7001' }));
  const res = spawnSync('bash', ['-c', `${line.trim()}; echo "$APP_URL"`], {
    cwd: consumer,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_SKILL_DIR: path.join(REPO_ROOT, 'skills', 'visual-review') },
  });
  assert.strictEqual(res.stdout.trim(), 'http://localhost:7001', res.stderr);
});

test('visual-review captures at 375 and 1280 px wide, checks overflow at 375 and a focus ring after Tab', () => {
  const t = read(VR_REL).replace(/\s+/g, ' ');
  assert.ok(/\b375\b/.test(t) && /\b1280\b/.test(t), 'names the 375 and 1280 widths');
  assert.ok(/resize_page/.test(t) && /take_screenshot/.test(t), 'resizes the page, then takes a screenshot');
  assert.ok(/overflow/i.test(t) && /scrollWidth\s*>\s*window\.innerWidth/.test(t), 'checks horizontal overflow at 375');
  assert.ok(/press_key/.test(t) && /\bTab\b/.test(t), 'presses Tab');
  assert.ok(/focus ring/i.test(t) && /activeElement/.test(t), 'confirms a visible focus ring on the first interactive element');
  assert.ok(/\.envoy\/visual-review\//.test(t) && /filePath/.test(t), 'screenshots are saved as files under .envoy/visual-review/');
});

test('visual-review dispatches one fresh general-purpose judge on sonnet with screenshots, acceptance criteria and changed files', () => {
  const blocks = agentBlocks(read(VR_REL));
  assert.strictEqual(blocks.length, 1, 'visual-review holds exactly one Agent({ block');
  const b = blocks[0].lines.join('\n');
  assert.ok(/^\s*subagent_type\s*:\s*["']general-purpose["']/m.test(b), 'subagent_type: "general-purpose"');
  assert.ok(/^\s*model\s*:\s*["']sonnet["']/m.test(b), 'model: "sonnet"');
  const flat = b.replace(/\s+/g, ' ');
  assert.ok(/screenshot/i.test(flat) && /acceptance criteria/i.test(flat) && /changed files?/i.test(flat),
    'the prompt carries the screenshot paths, the acceptance criteria and the changed file list');
  assert.ok(/first word/i.test(flat) && /`?ship`?/.test(flat) && /`?fix`?/.test(flat) && /`?recapture`?/.test(flat),
    'the prompt asks for ship, fix or recapture as the first word');
  // The prompt is a template literal, so the verdict words appear without backticks.
  assert.ok(/\bfix\b:?[^.]*findings/i.test(flat) && /\brecapture\b:?[^.]*missing/i.test(flat),
    'fix lists the findings; recapture names what was missing');
});

test('visual-review acts on fix or recapture with one more capture and dispatch, then reports as is', () => {
  const t = read(VR_REL).replace(/\s+/g, ' ');
  assert.ok(/ship\|fix\|recapture/.test(t), 'names the ship|fix|recapture first word');
  assert.ok(/one more capture and dispatch/i.test(t), 'one more capture and dispatch on fix or recapture');
  assert.ok(/report[^.]*as is/i.test(t), 'after that the result is reported as is');
});

test('review visual layer captures two widths and uses the visual-review judge', () => {
  const t = read(VR_LAYER_REL).replace(/\s+/g, ' ');
  assert.ok(/\b375\b/.test(t) && /\b1280\b/.test(t), 'names both widths');
  assert.ok(/ship\|fix\|recapture/.test(t), 'names the judge verdicts');
  assert.ok(/visual-layer-skip/.test(t), 'keeps the skip/observe-log section');
});

test('visual-review sets 375 through an emulate viewport and confirms window.innerWidth, since Chrome may refuse a narrow window', () => {
  const t = read(VR_REL).replace(/\s+/g, ' ');
  assert.ok(/emulate/.test(t) && /viewport: "375x/.test(t), 'emulate with viewport "375x..."');
  assert.ok(/window\.innerWidth/.test(t) && /\b375\b[^.]*innerWidth|innerWidth[^.]*\b375\b/.test(t), 'confirms innerWidth is 375');
  assert.ok(/pageId/.test(t), 'tool blocks carry the required pageId');
});

test('verification asks for the frontend URL only when the change has a frontend to check', () => {
  const t = read(VERIFY_REL).replace(/\s+/g, ' ');
  assert.ok(/no frontend[^.]*skip/i.test(t), 'a repo or change with no frontend skips the frontend check instead of asking');
});

// --- task-24 fix round -------------------------------------------------------

test('visual-review clears the 375 emulation explicitly and checks window.innerWidth === 1280 after the resize', () => {
  const t = read(VR_REL);
  const flat = t.replace(/\s+/g, ' ');
  assert.ok(/window\.innerWidth === 1280/.test(flat), 'checks window.innerWidth === 1280');
  assert.ok(/clear the 375 emulation[^.]*`emulate` call[^.]*without `viewport`/i.test(flat),
    'states how the 375 emulation is cleared: an emulate call without viewport');
  const i1280 = flat.indexOf('width: 1280');
  assert.ok(i1280 > -1 && flat.indexOf('window.innerWidth === 1280') > i1280, 'the 1280 width check comes after the resize');
  assert.ok(/`<repo>`[^.]*absolute repo root/i.test(flat), '<repo> in filePath is the absolute repo root');
});

test('visual-review: a second fix or recapture answer lists the open findings as unresolved and is not reported as passed', () => {
  const t = read(VR_REL).replace(/\s+/g, ' ');
  assert.ok(/second answer is still `fix` or `recapture`/i.test(t), 'names the case of a second fix/recapture answer');
  assert.ok(/unresolved/i.test(t) && /(do not|never) (call|report) the visual review passed/i.test(t),
    'lists findings or gaps as unresolved and does not call the review passed');
});

test('review visual layer: a second fix or recapture answer is unresolved, not passed', () => {
  const t = read(VR_LAYER_REL).replace(/\s+/g, ' ');
  assert.ok(/unresolved/i.test(t) && /not (passed|`passed`)/i.test(t), 'a standing fix/recapture is unresolved, not passed');
});

test('verification gives a concrete frontend detection rule', () => {
  const t = read(VERIFY_REL).replace(/\s+/g, ' ');
  // The rule names file names, so it runs to the sentence end, not the first dot.
  const rule = t.match(/has a frontend when.*?\.(?= [A-Z]|$)/i);
  assert.ok(rule, 'states "has a frontend when ..."');
  const r = rule[0];
  assert.ok(/package\.json/.test(r) && /`dev`/.test(r) && /`start`/.test(r), 'package.json with a dev or start script');
  assert.ok(/vite\.config\.\*/.test(r) && /next\.config\.\*/.test(r), 'a vite.config.* or next.config.* file');
  assert.ok(/\.envoy\/visual\.json/.test(r), 'or .envoy/visual.json');
});

test('visual-review SKILL.md stays below 20000 bytes', () => {
  const size = Buffer.byteLength(read(VR_REL), 'utf8');
  assert.ok(size < 20000, `SKILL.md is ${size} bytes`);
});

const ROOT_FOR_COPILOT = path.join(__dirname, '..');

// --- PR #103 Copilot review ---------------------------------------------------

// Claude Code substitutes ${CLAUDE_SKILL_DIR} only in SKILL.md, and the Bash
// tool gets neither CLAUDE_SKILL_DIR nor CLAUDE_PLUGIN_ROOT, so both forms
// expand to /../.. in a step or layer file. SKILL.md renders the plugin root;
// step and layer files carry it as ENVOY_ROOT (#100 copilot-review).
const PLUGIN_ROOT_PLACEHOLDER = '<plugin root from SKILL.md>';
const PLUGIN_ROOT_LINE = '**Plugin root:** `${CLAUDE_SKILL_DIR}/../..`';

function stepAndLayerFiles() {
  const out = [];
  for (const skill of fs.readdirSync(path.join(ROOT_FOR_COPILOT, 'skills'))) {
    for (const sub of ['steps', 'layers']) {
      const dir = path.join(ROOT_FOR_COPILOT, 'skills', skill, sub);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
        out.push({ skill, rel: `skills/${skill}/${sub}/${f}`, text: fs.readFileSync(path.join(dir, f), 'utf8') });
      }
    }
  }
  return out;
}

test('steps/ and layers/ files never use ${CLAUDE_SKILL_DIR} or ${CLAUDE_PLUGIN_ROOT in any form', () => {
  const bad = [];
  for (const { rel, text } of stepAndLayerFiles()) {
    text.split('\n').forEach((l, i) => {
      if (l.includes('${CLAUDE_SKILL_DIR}') || l.includes('${CLAUDE_PLUGIN_ROOT')) bad.push(`${rel}:${i + 1}`);
    });
  }
  assert.deepStrictEqual(bad, [], 'step and layer files get no substitution and the Bash tool sets neither variable');
});

test('every step or layer code block that uses $ENVOY_ROOT sets it, guards it with :? and rejects the placeholder first', () => {
  const bad = [];
  let blocks = 0;
  for (const { rel, text } of stepAndLayerFiles()) {
    const re = /```[^\n]*\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text))) {
      const lines = m[1].split('\n').map((l) => l.trim());
      const s = lines.findIndex((l) => l === `ENVOY_ROOT="${PLUGIN_ROOT_PLACEHOLDER}"`);
      const g = lines.findIndex((l) => l.startsWith(': "${ENVOY_ROOT:?'));
      // Rejects an unfilled placeholder, a copied ${...} and an expanded /../.. alike.
      const c = lines.findIndex((l) => l.startsWith(`case "$ENVOY_ROOT" in '<'*|*'$'*|/..*)`) && /exit 1/.test(l));
      const use = lines.findIndex((l, i) => i !== s && i !== g && i !== c && /\$\{?ENVOY_ROOT\b/.test(l));
      if (use < 0) continue;
      blocks++;
      if (!(s >= 0 && s < g && g < c && c < use)) bad.push(`${rel}: block starting "${lines[0]}"`);
    }
  }
  assert.ok(blocks > 0, 'expected at least one block that uses $ENVOY_ROOT');
  assert.deepStrictEqual(bad, [], 'each block must set ENVOY_ROOT, guard it with :? and run the \'<\'*|*\'$\'*|/..* check before its first use');
});

test('the ENVOY_ROOT guard rejects a placeholder, a copied ${...} and /../.., and accepts an absolute path', () => {
  const block = read('skills/review/layers/visual.md').match(/```bash\n([\s\S]*?)```/)[1];
  const guardLines = block.split('\n').map((l) => l.trim()).filter((l) => /^ENVOY_ROOT=|^: "\$\{ENVOY_ROOT:\?|^case "\$ENVOY_ROOT"/.test(l));
  assert.strictEqual(guardLines.length, 3, block);
  const runWith = (value) => spawnSync('bash', ['-c', [`ENVOY_ROOT='${value}'`, ...guardLines.slice(1), 'echo ok'].join('\n')], { encoding: 'utf8' });
  for (const bad of ['<plugin root from SKILL.md>', '${CLAUDE_SKILL_DIR}/../..', '/../..', '']) {
    const r = runWith(bad);
    assert.notStrictEqual(r.status, 0, `guard must reject ${JSON.stringify(bad)}`);
    assert.ok(!/ok/.test(r.stdout), r.stdout);
  }
  const good = runWith(REPO_ROOT);
  assert.strictEqual(good.status, 0, good.stderr);
  assert.strictEqual(good.stdout.trim(), 'ok');
});

test('docs/wiki and README never show $CLAUDE_PLUGIN_ROOT or process.env.CLAUDE_PLUGIN_ROOT for skill snippets', () => {
  const files = [path.join(REPO_ROOT, 'README.md'), ...listMarkdown(path.join(REPO_ROOT, 'docs', 'wiki'))].filter((f) => fs.existsSync(f));
  const bad = [];
  for (const f of files) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
      if (/\$\{?CLAUDE_PLUGIN_ROOT|process\.env\.CLAUDE_PLUGIN_ROOT/.test(l)) bad.push(`${path.relative(REPO_ROOT, f)}:${i + 1}`);
    });
  }
  assert.deepStrictEqual(bad, [], 'the Bash tool does not set CLAUDE_PLUGIN_ROOT; docs describe the SKILL.md Plugin root line and ENVOY_ROOT');
  const ce = read('docs/wiki/Context-Efficiency.md');
  assert.ok(ce.includes('**Plugin root:**') && ce.includes('ENVOY_ROOT'), 'Context-Efficiency.md names the Plugin root line and ENVOY_ROOT');
});

test('each SKILL.md whose steps or layers need the plugin root carries the Plugin root line', () => {
  const skills = new Set(stepAndLayerFiles()
    .filter(({ text }) => text.includes(PLUGIN_ROOT_PLACEHOLDER))
    .map(({ skill }) => skill));
  assert.ok(skills.size > 0, 'expected step or layer files that reference the plugin root');
  const missing = [...skills].filter((skill) => !read(`skills/${skill}/SKILL.md`).includes(PLUGIN_ROOT_LINE));
  assert.deepStrictEqual(missing, [], `SKILL.md must carry ${PLUGIN_ROOT_LINE}`);
});

test('the always-loaded security profile flags JS and TS route files', () => {
  const sec = fs.readFileSync(path.join(ROOT_FOR_COPILOT, 'stacks', 'security.md'), 'utf8');
  const body = sec.split('## Sensitive Paths')[1].split(/\n## /)[0];
  assert.ok(body.includes('- `**/*.routes.js`'), 'security.md must list **/*.routes.js');
  assert.ok(body.includes('- `**/*.routes.ts`'), 'security.md must list **/*.routes.ts');
});


for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
