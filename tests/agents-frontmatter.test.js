#!/usr/bin/env node
/**
 * agents/ frontmatter — contract test.
 *
 * Run: node tests/agents-frontmatter.test.js
 *
 * Claude Code loads every agents/*.md as an agent definition. A file
 * without a leading frontmatter block carrying `name` and `description`
 * shows up as a nameless agent (e.g. "envoy:README") that Claude cannot
 * select meaningfully. Every agents/*.md must therefore declare a
 * non-empty `name` equal to its basename and a non-empty `description`.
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

const AGENTS_DIR = path.join(__dirname, '..', 'agents');

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return fields;
}

const agentFiles = fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith('.md')).sort();

test('agents/ contains at least one agent definition', () => {
  assert.ok(agentFiles.length > 0, 'expected agents/*.md files');
});

for (const file of agentFiles) {
  const base = path.basename(file, '.md');
  test(`agents/${file} has name (= "${base}") and description frontmatter`, () => {
    const content = fs.readFileSync(path.join(AGENTS_DIR, file), 'utf8');
    const fm = parseFrontmatter(content);
    assert.ok(fm, `agents/${file} must open with a --- frontmatter block`);
    assert.ok(fm.name, `agents/${file} frontmatter must have a non-empty name`);
    assert.ok(fm.description, `agents/${file} frontmatter must have a non-empty description`);
    assert.strictEqual(fm.name, base, `agents/${file} name must equal file basename "${base}"`);
  });
}

// ---------------------------------------------------------------------------
// security-audit.md content contract (#100 task-10)
// ---------------------------------------------------------------------------
// The auditor is dispatched by review Layer 1 on a security-sensitive diff and
// reports findings in the review-findings shape. A finding must name an actor,
// a failed control, a crossed trust boundary and a concrete result.

const SECURITY_AUDIT = path.join(AGENTS_DIR, 'security-audit.md');
const securityText = fs.existsSync(SECURITY_AUDIT) ? fs.readFileSync(SECURITY_AUDIT, 'utf8') : '';

test('security-audit.md names no cloud vendor', () => {
  for (const vendor of [/azure/i, /\baws\b/i, /\bgcp\b/i, /key vault/i, /amazon/i, /google cloud/i]) {
    assert.ok(!vendor.test(securityText), `security-audit.md must not mention ${vendor}`);
  }
});

test('security-audit.md does not claim another layer includes security', () => {
  assert.ok(!securityText.includes('Layer 2 includes security'), 'remove "Layer 2 includes security"');
  assert.ok(!/layer \d+ includes security/i.test(securityText), 'no line may claim another layer includes security');
});

test('security-audit.md says review Layer 1 dispatches it on securitySensitive', () => {
  assert.ok(/Layer 1/.test(securityText), 'must name review Layer 1 as the dispatcher');
  assert.ok(securityText.includes('securitySensitive'), 'must name the securitySensitive preflight flag');
});

test('security-audit.md scopes the audit to the diff and the code it reaches', () => {
  assert.ok(/\bdiff\b/i.test(securityText), 'must scope the audit to the diff');
  assert.ok(/baseSha/.test(securityText) && /headSha/.test(securityText), 'must name the baseSha..headSha range');
  assert.ok(
    /(do not|does not|never|not)\s+(audit|review)?\s*(the\s+)?(whole|entire|rest of the)\s+(repo|repository|codebase)/i.test(securityText),
    'must say it does not audit the whole repository'
  );
  assert.ok(/callers|callees|code (the changed lines|it) reach/i.test(securityText), 'must extend scope to code the diff reaches');
});

test('security-audit.md says the agent is read-only', () => {
  assert.ok(/read-only/i.test(securityText), 'must state the agent is read-only');
  assert.ok(/do not edit files/i.test(securityText), 'must forbid editing files');
  assert.ok(/run the application/i.test(securityText), 'must forbid running the application');
  assert.ok(/network calls/i.test(securityText), 'must forbid network calls');
});

function levelDefinition(level) {
  // A level is defined on its own bullet: - `"<level>"` — <definition>, up to the next bullet or blank line.
  const re = new RegExp('^\\s*-\\s*`"' + level + '"`([\\s\\S]*?)(?=^\\s*-\\s|^\\s*$)', 'm');
  const m = securityText.match(re);
  return m ? m[1] : '';
}

for (const level of ['issue', 'concern', 'note']) {
  test(`security-audit.md level "${level}" requires all four parts`, () => {
    const def = levelDefinition(level);
    assert.ok(def, `must define level "${level}" on its own bullet`);
    assert.ok(/\bactor\b/i.test(def), `"${level}" definition must name the actor`);
    assert.ok(/\bcontrol\b/i.test(def), `"${level}" definition must name the control`);
    assert.ok(/trust boundary/i.test(def), `"${level}" definition must name the trust boundary`);
    assert.ok(/\bresult\b/i.test(def), `"${level}" definition must name the result`);
  });
}

test('security-audit.md never suggests a part of a finding may be missing', () => {
  assert.ok(!/one of the (four )?parts (depends|may|can|is optional)/i.test(securityText), 'no level may permit a missing part');
  assert.ok(/outside\s+the\s+diff/i.test(levelDefinition('concern')), '"concern" must tie exploitability to configuration outside the diff');
  assert.ok(/low\s+impact/i.test(levelDefinition('note')), '"note" must say what low impact means');
});

test('security-audit.md JSON example is a valid findings array', () => {
  const m = securityText.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  assert.ok(m, 'must carry a fenced ```json example');
  const arr = JSON.parse(m[1]);
  assert.ok(Array.isArray(arr) && arr.length > 0, 'example must be a non-empty array');
  const FIELDS = ['claim', 'file', 'fix', 'ifSkipped', 'level', 'line', 'what', 'why'];
  arr.forEach((f, i) => {
    assert.deepStrictEqual(Object.keys(f).sort(), FIELDS, `example[${i}] must have exactly the eight fields`);
    assert.ok(Number.isInteger(f.line) && f.line >= 0, `example[${i}].line must be an integer >= 0`);
    assert.ok(['issue', 'concern', 'note'].includes(f.level), `example[${i}].level must be issue|concern|note`);
  });
  const { validate } = require('../lib/validate-schema.js');
  const doc = {
    $schemaVersion: '1',
    issueNumber: 1,
    branch: 'example',
    pass: 1,
    findings: arr.map((f, i) => ({ id: `security-audit-1-${i + 1}`, source: 'security-audit', resolution: 'open', ...f })),
  };
  const { valid, errors } = validate('review-findings', doc);
  assert.ok(valid, `example must validate against review-findings: ${JSON.stringify(errors)}`);
});

test('security-audit.md Control definition names a control by its absence or failure', () => {
  assert.ok(!/a secret kept in the secret store/i.test(securityText), 'reword "a secret kept in the secret store" as a control that fails');
});

test('security-audit.md names the four parts of a finding', () => {
  assert.ok(/\bactor\b/i.test(securityText), 'must name the actor');
  assert.ok(/\bcontrol\b/i.test(securityText), 'must name the failed control');
  assert.ok(/trust boundary/i.test(securityText), 'must name the trust boundary');
  assert.ok(/\bresult\b/i.test(securityText), 'must name the concrete result');
});

test('security-audit.md says a finding missing a part is not reported', () => {
  assert.ok(/not reported/i.test(securityText), 'must say an unqualified finding is not reported');
});

test('security-audit.md outputs a JSON array in the review-findings shape', () => {
  assert.ok(/JSON array/i.test(securityText), 'must name a JSON array as the output');
  assert.ok(securityText.includes('lib/schemas/review-findings.json'), 'must name the findings schema');
  assert.ok(securityText.includes('source: security-audit'), 'must name source: security-audit');
  for (const field of ['file', 'line', 'claim', 'what', 'why', 'fix', 'ifSkipped', 'level']) {
    assert.ok(securityText.includes(`"${field}"`), `must name the "${field}" field`);
  }
  for (const level of ['issue', 'concern', 'note']) {
    assert.ok(securityText.includes(`"${level}"`), `must name the "${level}" level`);
  }
  assert.ok(securityText.includes('[]'), 'must say an empty array is valid output');
});

test('security-audit.md drops the severity/CWE markdown output format', () => {
  assert.ok(!securityText.includes('[SEVERITY]'), 'remove the [SEVERITY] heading format');
  assert.ok(!/CWE-XXX/.test(securityText), 'remove the CWE-XXX heading format');
  assert.ok(!/\[ \]/.test(securityText), 'OWASP and stack lists are places to look, not checkboxes');
});

test('security-audit.md presents OWASP and stack lists as places to look', () => {
  assert.ok(/OWASP/.test(securityText), 'must keep the OWASP categories');
  assert.ok(/\.NET/.test(securityText) && /React/.test(securityText), 'must keep the .NET and React lists');
  assert.ok(/places to look/i.test(securityText), 'must frame the lists as places to look');
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
