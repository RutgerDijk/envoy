#!/usr/bin/env node
/**
 * SessionStart Hook Output Shape — Test Suite
 *
 * Run: node tests/hooks/session-start-output.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..', '..');
const HOOK = path.join(REPO_ROOT, 'hooks', 'session-start.sh');


// The real hook launches lib/tab-title.js; strip terminal markers so a run
// inside cmux / opted-in VS Code never renames the developer's tab.
function hermeticEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ['CMUX_WORKSPACE_ID', 'CMUX_SURFACE_ID', 'CMUX_TAB_ID', 'TERM_PROGRAM',
    'CLAUDE_CODE_DISABLE_TERMINAL_TITLE', 'ENVOY_TAB_TITLE_TTY', 'ENVOY_TAB_TITLE_PID']) {
    delete env[k];
  }
  return env;
}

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

function runHook() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-start-'));
  try {
    return execFileSync('bash', [HOOK], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'test', cwd }),
      env: hermeticEnv({ CLAUDE_PLUGIN_ROOT: REPO_ROOT })
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

test('hook emits valid JSON', () => {
  const parsed = JSON.parse(runHook());
  assert.ok(parsed && typeof parsed === 'object');
});

test('hookSpecificOutput is the required object shape, not a string', () => {
  const parsed = JSON.parse(runHook());
  const hso = parsed.hookSpecificOutput;
  assert.strictEqual(typeof hso, 'object', 'hookSpecificOutput must be an object');
  assert.ok(!Array.isArray(hso), 'hookSpecificOutput must not be an array');
  assert.strictEqual(hso.hookEventName, 'SessionStart');
});

test('additionalContext carries the bootstrap content', () => {
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.strictEqual(typeof ctx, 'string');
  assert.ok(ctx.includes('Envoy'), 'bootstrap must mention Envoy');
});

test('additionalContext is plain context: no <EXTREMELY_IMPORTANT> wrapper', () => {
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.ok(!ctx.includes('EXTREMELY_IMPORTANT'), 'shouting wrapper must be gone');
});

test('additionalContext keeps the routing table and the stack section', () => {
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.ok(/^pickup: /m.test(ctx), 'routing table row for pickup missing');
  assert.ok(/^review: /m.test(ctx), 'routing table row for review missing');
  assert.ok(/Detected stacks:|No specific stacks detected/.test(ctx), 'stack section missing');
});

test('additionalContext has no trailing whitespace', () => {
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.ok(!/\s$/.test(ctx), 'banner must not end with whitespace');
});

test('output stays lean (<=2000 bytes) when there is no active workflow', () => {
  // Budget: 2000 bytes. With the lead-in strip fixed to handle BOTH
  // description shapes (rigid "<Skill> expert. ALWAYS invoke when..." and
  // flexible "Use when..."), 27 routing-table entries at a 42-char
  // per-description cap measure ~1900 bytes — this budget keeps a small
  // margin (~100 bytes) for skill-count/description drift rather than the
  // much wider slack an unfixed strip previously required. Still cuts the
  // original ~4.7KB (full using-envoy body inlined) by more than half.
  const raw = runHook();
  assert.ok(
    raw.length <= 2000,
    `expected SessionStart output <= 2000 bytes with no active workflow, got ${raw.length}`
  );
});

test('additionalContext routes to skills via the Skill tool rather than inlining the full using-envoy body', () => {
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.ok(!ctx.includes('## Red Flags'), 'full using-envoy body (Red Flags section) must not be inlined');
  assert.ok(ctx.includes('using-envoy'), 'routing table must reference using-envoy');
});

test('routing table entries are not all near-identical truncated boilerplate', () => {
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  const lines = ctx.split('\n').filter((l) => /^[a-z0-9-]+: /.test(l));
  assert.ok(lines.length >= 5, `expected several routing-table lines, got ${lines.length}`);
  // Strip the "name: " prefix and common generic lead-ins, then require
  // meaningful (differentiating) content to remain — not a stub cut off
  // mid lead-in like "Use when you...".
  const stripLeadIn = (desc) =>
    desc.replace(/^(ALWAYS\s+)?(invoke\s+)?(use\s+(when|before|after|this)|before|when)\b[.:]?\s*/i, '');
  const meaningful = lines.map((l) => {
    const desc = l.slice(l.indexOf(': ') + 2);
    return stripLeadIn(desc).replace(/\.\.\.$/, '');
  });
  for (const m of meaningful) {
    assert.ok(
      m.trim().length >= 15,
      `expected meaningful content (>=15 chars after stripping lead-in), got "${m}"`
    );
  }
  // Entries should actually differ from each other, not collapse into the
  // same generic stub.
  const unique = new Set(meaningful.map((m) => m.trim().toLowerCase()));
  assert.ok(unique.size >= Math.min(5, meaningful.length) - 1, 'routing-table entries must be differentiated, not near-identical stubs');
});

test('routing table lines never contain raw boilerplate phrases (independent of the stripping regex)', () => {
  // Deliberately does NOT reuse the implementation's own lead-in-stripping
  // regex — it checks for the literal boilerplate substrings straight out
  // of the rigid-skill description template ("<Skill> expert. ALWAYS
  // invoke when...") and the flexible-skill template ("Use when...").
  // This is the check that a same-regex tautology cannot catch: if the
  // implementation's strip is incomplete (e.g. only anchored at position
  // 0, missing the "<Skill> expert." prefix rigid skills prepend), these
  // raw phrases leak straight into the output and this test fails.
  const parsed = JSON.parse(runHook());
  const ctx = parsed.hookSpecificOutput.additionalContext;
  const lines = ctx.split('\n').filter((l) => /^[a-z0-9-]+: /.test(l));
  assert.ok(lines.length >= 5, `expected several routing-table lines, got ${lines.length}`);
  const rawBoilerplatePhrases = ['ALWAYS invoke when', 'ALWAYS invoke before', 'expert. ALWAYS', 'Use when'];
  for (const line of lines) {
    for (const phrase of rawBoilerplatePhrases) {
      assert.ok(
        !line.includes(phrase),
        `routing-table line "${line}" still contains raw boilerplate phrase "${phrase}"`
      );
    }
  }
});

test('surfaces pickup session state from .envoy/pickup/session.json with decisions[].note', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-start-'));
  try {
    fs.mkdirSync(path.join(cwd, '.envoy', 'pickup'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.envoy', 'pickup', 'session.json'), JSON.stringify({
      $schemaVersion: '1',
      branch: 'feature/session-test',
      updatedAt: '2026-11-02T00:00:00.000Z',
      tasks: [{ id: 'task-1', status: 'done' }, { id: 'task-2', status: 'pending' }],
      decisions: [{ at: '2026-11-02T00:00:00.000Z', note: 'Chose atomic rename' }],
      nextSteps: ['Run review'],
    }));
    const out = execFileSync('bash', [HOOK], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'test', cwd }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT }
    });
    const ctx = JSON.parse(out).hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes('.envoy/pickup/session.json'), 'must name the new session path');
    assert.ok(ctx.includes('feature/session-test'), 'must surface the branch');
    assert.ok(ctx.includes('1/2'), 'must surface task progress');
    assert.ok(ctx.includes('Chose atomic rename'), 'must surface decisions[].note');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

function runHookWithSession(content) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-start-'));
  try {
    fs.mkdirSync(path.join(cwd, '.envoy', 'pickup'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.envoy', 'pickup', 'session.json'),
      typeof content === 'string' ? content : JSON.stringify(content));
    const out = execFileSync('bash', [HOOK], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'test', cwd }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT }
    });
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const validSession = (extra = {}) => ({
  $schemaVersion: '1',
  branch: 'feature/session-test',
  tasks: [{ id: 'task-1', status: 'done' }],
  decisions: [],
  nextSteps: [],
  ...extra,
});

test('decisions without a note never render as "undefined"', () => {
  const ctx = runHookWithSession(validSession({
    decisions: [{ at: '2026-11-02T00:00:00.000Z' }, { at: '2026-11-02T00:00:01.000Z', note: 'Kept note' }],
  }));
  assert.ok(ctx.includes('Kept note'));
  assert.ok(!ctx.includes('undefined'), 'a note-less decision rendered as undefined');
});

test('corrupt session JSON prints no session block', () => {
  const ctx = runHookWithSession('{ not json');
  assert.ok(!ctx.includes('Session state detected'));
});

test('schema-invalid session (empty branch) prints no session block', () => {
  const ctx = runHookWithSession(validSession({ branch: '' }));
  assert.ok(!ctx.includes('Session state detected'));
});

test('schema-invalid session (bad task status) prints no session block', () => {
  const ctx = runHookWithSession(validSession({ tasks: [{ id: 't', status: 'bogus' }] }));
  assert.ok(!ctx.includes('Session state detected'));
});

test('load hint resolves session-state from the plugin root, not ./lib', () => {
  const ctx = runHookWithSession(validSession());
  assert.ok(!ctx.includes("require('./lib/session-state')"), 'hint uses a cwd-relative require');
  assert.ok(ctx.includes(path.join(REPO_ROOT, 'lib', 'session-state')) || ctx.includes('CLAUDE_PLUGIN_ROOT'),
    'hint must name the plugin lib path');
});

// contextWith FILES [SUBDIR] [{raw}]: runs the hook in a temp project holding FILES. With SUBDIR the
// project is a git repo and the hook starts in that subfolder, as a session opened below the root does.
function contextWith(files, subdir, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-start-aff-'));
  const cwd = subdir ? path.join(root, subdir) : root;
  try {
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), body);
    if (subdir) {
      execFileSync('git', ['init', '-q'], { cwd: root });
      fs.mkdirSync(cwd, { recursive: true });
    }
    const out = execFileSync('bash', [HOOK], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'test', cwd }),
      env: hermeticEnv({ CLAUDE_PLUGIN_ROOT: REPO_ROOT })
    });
    if (opts.raw) return out;
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the note is found from a subfolder: it reads the git root, as stop-verify does', () => {
  const ctx = contextWith({ 'CLAUDE.md': '# P\n\n## Test Command\n\nfull: npm test\n' }, 'src/deep');
  assert.ok(/affected check inactive/.test(ctx), ctx);
});

test('output stays within the 2000-byte budget when the inactive note prints', () => {
  const raw = contextWith({ 'CLAUDE.md': '# P\n\n## Test Command\n\nfull: npm test\n' }, null, { raw: true });
  assert.ok(/affected check inactive/.test(raw), 'note must print in this case');
  assert.ok(raw.length <= 2000, `expected <= 2000 bytes with the note, got ${raw.length}`);
});

test('context says the affected check is inactive when CLAUDE.md has a test command but no affected: line', () => {
  const ctx = contextWith({ 'CLAUDE.md': '# P\n\n## Test Command\n\nfull: npm test\n' });
  assert.ok(/affected check inactive/.test(ctx), ctx);
});

test('context stays silent about the affected check when an affected: line exists', () => {
  const ctx = contextWith({ 'CLAUDE.md': '# P\n\n## Test Command\n\nfull: npm test\naffected: scripts/test-affected.sh\n' });
  assert.ok(!/affected check inactive/.test(ctx), ctx);
});

test('context stays silent about the affected check when no test command resolves', () => {
  const ctx = contextWith({});
  assert.ok(!/affected check inactive/.test(ctx), ctx);
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
