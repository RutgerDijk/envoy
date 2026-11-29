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
  assert.ok(/not the whole repo/i.test(securityText), 'must say it does not audit the whole repo');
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
