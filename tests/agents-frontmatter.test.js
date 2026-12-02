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

// ---------------------------------------------------------------------------
// code-reviewer.md content contract (#100 task-11)
// ---------------------------------------------------------------------------
// The code reviewer is review Layer 1's reviewer. It reports only findings with
// a concrete case, as a JSON array in the review-findings shape, and its
// exclusions match the ai-review.md dispatch prompt word for word.

const CODE_REVIEWER = path.join(AGENTS_DIR, 'code-reviewer.md');
const reviewerText = fs.existsSync(CODE_REVIEWER) ? fs.readFileSync(CODE_REVIEWER, 'utf8') : '';
const AI_REVIEW = path.join(__dirname, '..', 'skills', 'review', 'layers', 'ai-review.md');
const aiReviewText = fs.existsSync(AI_REVIEW) ? fs.readFileSync(AI_REVIEW, 'utf8') : '';
// The code-reviewer dispatch: from the `Agent({` call up to its closing `})`.
const dispatchText = (() => {
  const start = aiReviewText.indexOf('Agent({');
  if (start < 0) return '';
  const end = aiReviewText.indexOf('\n})', start);
  return aiReviewText.slice(start, end < 0 ? undefined : end + 3);
})();
// The "Apply Fixes from Layer 1" section of ai-review.md, up to the next heading.
const applyFixesText = (() => {
  const m = aiReviewText.match(/^## Apply Fixes from Layer 1\r?\n([\s\S]*?)(?=^## )/m);
  return m ? m[1] : '';
})();

// Bullets that follow the first "do not check" line, up to the first non-bullet line.
function exclusionBullets(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*(#+\s*)?do not check\b/i.test(l));
  if (start < 0) return [];
  const out = [];
  let i = start + 1;
  while (i < lines.length && /^\s*$/.test(lines[i])) i++;
  for (; i < lines.length; i++) {
    const m = lines[i].match(/^\s*-\s+(.*)$/);
    if (!m) break;
    out.push(m[1].trim().replace(/\s+/g, ' ').toLowerCase());
  }
  return out.sort();
}

test('code-reviewer.md never says Layer 2', () => {
  assert.ok(!/Layer 2/.test(reviewerText), 'remove every "Layer 2" mention');
});

test('code-reviewer.md frontmatter and body say Layer 1', () => {
  const fm = parseFrontmatter(reviewerText) || {};
  assert.ok(/Layer 1/.test(fm.description || ''), 'frontmatter description must say Layer 1');
  const body = reviewerText.replace(/^---[\s\S]*?\n---\r?\n/, '');
  assert.ok(/Layer 1/.test(body), 'body must say Layer 1');
});

test('code-reviewer.md names neither SOLID nor commit messages', () => {
  assert.ok(!/SOLID/i.test(reviewerText), 'remove SOLID');
  assert.ok(!/commit message/i.test(reviewerText), 'remove commit message');
});

test('code-reviewer.md expertise line names no stack', () => {
  const line = reviewerText.split(/\r?\n/).find((l) => /^You are\b/.test(l));
  assert.ok(line, 'must carry a "You are ..." expertise line');
  for (const stack of [/\.NET/, /React/, /TypeScript/, /Azure/, /Node/i, /Python/i, /Java\b/]) {
    assert.ok(!stack.test(line), `expertise line must not name ${stack}`);
  }
  assert.ok(/stack profiles?/i.test(reviewerText), 'must say stack profiles arrive with the dispatch');
});

test('code-reviewer.md drops the Critical/Important/Suggestions tiers', () => {
  assert.ok(!/\*\*Critical\*\*|### Critical|Critical issues/i.test(reviewerText), 'remove the Critical tier');
  assert.ok(!/\*\*Important\*\*|### Important|Important issues/i.test(reviewerText), 'remove the Important tier');
  assert.ok(!/\*\*Suggestions\*\*|### Suggestions/i.test(reviewerText), 'remove the Suggestions tier');
});

test('code-reviewer.md reports only findings with a concrete case', () => {
  assert.ok(/concrete case/i.test(reviewerText), 'must require a concrete case');
  assert.ok(/not reported/i.test(reviewerText), 'must say a finding without one is not reported');
  assert.ok(/input or state/i.test(reviewerText), 'must define a concrete case as an input or state');
  assert.ok(/wrong result/i.test(reviewerText), 'must tie the concrete case to a wrong result');
});

test('code-reviewer.md outputs a JSON array in the review-findings shape', () => {
  assert.ok(/JSON array/i.test(reviewerText), 'must name a JSON array as the output');
  assert.ok(reviewerText.includes('lib/schemas/review-findings.json'), 'must name the findings schema');
  assert.ok(reviewerText.includes('--source code-reviewer'), 'must name --source code-reviewer');
  assert.ok(/findings tool adds `source`/i.test(reviewerText), 'must say the findings tool adds source');
  assert.ok(!/reported with `source: code-reviewer`/.test(reviewerText), 'the agent does not write source itself');
  for (const field of ['file', 'line', 'claim', 'what', 'why', 'fix', 'ifSkipped', 'level']) {
    assert.ok(reviewerText.includes(`"${field}"`), `must name the "${field}" field`);
  }
  for (const level of ['issue', 'concern', 'note']) {
    assert.ok(reviewerText.includes(`"${level}"`), `must name the "${level}" level`);
  }
  assert.ok(reviewerText.includes('[]'), 'must say an empty array is valid output');
});

test('code-reviewer.md JSON example is a valid findings array', () => {
  const m = reviewerText.match(/```json\r?\n([\s\S]*?)\r?\n```/);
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
    findings: arr.map((f, i) => ({ id: `code-reviewer-1-${i + 1}`, source: 'code-reviewer', resolution: 'open', ...f })),
  };
  const { valid, errors } = validate('review-findings', doc);
  assert.ok(valid, `example must validate against review-findings: ${JSON.stringify(errors)}`);
});

test('code-reviewer.md excludes style and naming as Layer 0 work', () => {
  const bullets = exclusionBullets(reviewerText);
  assert.ok(bullets.length > 0, 'must carry a "Do not check" bullet list');
  assert.ok(bullets.some((b) => /style/.test(b) && /naming/.test(b) && /layer 0/.test(b)), 'must exclude style and naming as Layer 0 work');
});

test('code-reviewer.md exclusions equal the ai-review.md dispatch exclusions', () => {
  assert.ok(dispatchText, 'ai-review.md must carry an Agent({ dispatch block');
  const agent = exclusionBullets(reviewerText);
  const dispatch = exclusionBullets(dispatchText);
  assert.ok(dispatch.length > 0, 'ai-review.md dispatch must carry a "Do not check" bullet list');
  assert.deepStrictEqual(
    agent,
    dispatch,
    `exclusion lists must be the same items\n  agent:    ${JSON.stringify(agent)}\n  dispatch: ${JSON.stringify(dispatch)}`
  );
});

test('code-reviewer.md and the dispatch do not exclude security', () => {
  for (const [name, text] of [['code-reviewer.md', reviewerText], ['ai-review.md dispatch', dispatchText]]) {
    const bullets = exclusionBullets(text);
    assert.ok(!bullets.some((b) => /security/.test(b)), `${name} must not exclude security: ${JSON.stringify(bullets)}`);
  }
});

test('code-reviewer.md never drops a finding that has a concrete case', () => {
  assert.ok(!/even with a concrete case/i.test(reviewerText), 'remove "even with a concrete case"');
});

const SINGLE_FENCE = /exactly one fenced `?json`? block in the whole reply,\s+containing the array,\s+and nothing after it/i;

test('code-reviewer.md output allows the retrieval context the dispatch asks for, then one fenced JSON block last', () => {
  assert.ok(!/JSON array and nothing else/i.test(reviewerText), 'must not forbid the retrieval context the dispatch asks for');
  assert.ok(/retrieval context/i.test(reviewerText), 'must name the retrieval context block that comes first');
  assert.ok(SINGLE_FENCE.test(reviewerText), 'agent must require exactly one fenced json block with nothing after it');
  assert.ok(SINGLE_FENCE.test(dispatchText), 'dispatch must require exactly one fenced json block with nothing after it');
  assert.ok(/do not echo the example/i.test(reviewerText), 'agent must say not to echo the example');
  assert.ok(/no `?json`? fences? in the retrieval[- ]context section/i.test(reviewerText), 'agent must forbid json fences in the retrieval context');
});

test('ai-review.md Apply Fixes parses the single json block from the reviewer reply', () => {
  assert.ok(applyFixesText, 'ai-review.md must carry an "Apply Fixes from Layer 1" section');
  assert.ok(/single (fenced )?`{0,3}json`{0,3} block/i.test(applyFixesText), 'must name the single json block');
  assert.ok(/parse/i.test(applyFixesText), 'must say to parse it');
});

test('ai-review.md dispatch focus areas include Correctness', () => {
  const m = dispatchText.match(/Focus areas:([\s\S]*?)\n\s*\n/);
  assert.ok(m, 'dispatch must carry a Focus areas list');
  assert.ok(/Correctness/.test(m[1]), 'dispatch focus areas must include Correctness');
});

test('ai-review.md dispatch asks for the review-findings JSON array', () => {
  assert.ok(/JSON array/i.test(aiReviewText), 'dispatch must ask for a JSON array');
  assert.ok(dispatchText.includes('--source code-reviewer'), 'dispatch must name --source code-reviewer');
  assert.ok(!/- Concern: <file>:<line>/.test(aiReviewText), 'dispatch must drop the prose Pass/Concern/Issue format');
});

// ---------------------------------------------------------------------------
// finding-refuter.md content contract (#100 task-13)
// ---------------------------------------------------------------------------
// The refuter is a fresh read-only agent that did not write the findings. It
// tries to disprove every issue and concern before anything is fixed and
// returns one verdict per id in the shape `review-findings.js verdicts` takes.

const REFUTER = path.join(AGENTS_DIR, 'finding-refuter.md');
const refuterText = fs.existsSync(REFUTER) ? fs.readFileSync(REFUTER, 'utf8') : '';
const refuterFlat = refuterText.replace(/\s+/g, ' ');

test('finding-refuter.md exists with name finding-refuter and a description', () => {
  assert.ok(refuterText, 'agents/finding-refuter.md must exist');
  const fm = parseFrontmatter(refuterText) || {};
  assert.strictEqual(fm.name, 'finding-refuter');
  assert.ok(fm.description && fm.description.length > 20, 'must carry a description');
});

test('finding-refuter.md reads each finding file and line itself and is read-only', () => {
  assert.ok(/read each finding's (`file`|file) and (`line`|line)/i.test(refuterFlat), "must say to read each finding's file and line");
  assert.ok(/read-only/i.test(refuterText) && /do not edit files/i.test(refuterText), 'must say read-only and forbid editing files');
  assert.ok(/did not write the findings/i.test(refuterFlat), 'must say the refuter did not write the findings');
});

test('finding-refuter.md names the three verdicts with their companion fields', () => {
  assert.ok(/`"?confirmed"?`[^\n]*`"?evidence"?`[^\n]*file:line/i.test(refuterText), 'confirmed needs file:line evidence');
  assert.ok(/`"?rejected"?`[^\n]*`"?reason"?`/i.test(refuterText), 'rejected needs a reason');
  assert.ok(/`"?needs_validation"?`[^\n]*`"?question"?`[^\n]*cannot answer from the code/i.test(refuterText),
    'needs_validation needs the question it cannot answer from the code');
});

test('finding-refuter.md names the three tiers and the floor list', () => {
  const floor = refuterText.split(/\r?\n/).find((l) => /`"?floor"?`/.test(l)) || '';
  for (const item of [/failing test/i, /build break/i, /data loss/i, /confirmed security finding/i, /acceptance behaviou?r without a test/i]) {
    assert.ok(item.test(floor), `floor line must name ${item}`);
  }
  assert.ok(/`"?reflex"?`[^\n]*should normally be fixed/i.test(refuterText), 'reflex = should normally be fixed');
  assert.ok(/`"?finish"?`[^\n]*advisory/i.test(refuterText), 'finish = advisory items');
});

test('finding-refuter.md handles duplicates and earlier rejections', () => {
  assert.ok(/duplicate of <id>/.test(refuterText), 'a duplicate is rejected with reason "duplicate of <id>"');
  assert.ok(/re-verify the earlier reason against the current code/i.test(refuterFlat), 'must re-verify an earlier reason against the current code');
  assert.ok(/callees/i.test(refuterFlat) && /inputs that reach it/i.test(refuterFlat), 're-verify covers the line, its callees and the inputs that reach it');
  assert.ok(/reuse it only if it still holds/i.test(refuterFlat), 'reuse an earlier reason only if it still holds');
  assert.ok(!/unless the code at that line has changed/i.test(refuterFlat), 'an unchanged line alone is not a reason to reuse');
});

test('finding-refuter.md never reuses a carried duplicate rejection and judges only the sent findings', () => {
  assert.ok(/`?duplicate of …`? is never reused|duplicate of <id>`? is never reused/i.test(refuterFlat),
    'an earlier rejection whose reason is "duplicate of" must never be reused');
  assert.ok(/only for (the )?ids in the findings[- ]to[- ]judge list/i.test(refuterFlat), 'verdicts only for ids in the findings-to-judge list');
  assert.ok(/reference only/i.test(refuterFlat), 'the previous-pass rejections are reference only');
  const ref = aiReviewText.slice(aiReviewText.indexOf('subagent_type: "envoy:finding-refuter"'));
  const prompt = ref.slice(0, ref.indexOf('\n})')).replace(/\s+/g, ' ');
  assert.ok(/duplicate of" is never reused|duplicate of …" is never reused/i.test(prompt), 'the dispatch prompt says a duplicate rejection is never reused');
  assert.ok(/reference only/i.test(prompt) && /only for (the )?ids in the findings[- ]to[- ]judge list/i.test(prompt),
    'the dispatch prompt limits verdicts to the findings to judge');
});

test('finding-refuter.md makes a confirmed security finding floor regardless of exploit likelihood', () => {
  assert.ok(/confirmed security finding is `?"?floor"?`? regardless of how likely exploitation seems/i.test(refuterFlat),
    'must say a confirmed security finding is floor regardless of how likely exploitation seems');
});

test('ai-review.md refuter prompt re-verifies earlier reasons instead of copying them', () => {
  const ref = aiReviewText.slice(aiReviewText.indexOf('subagent_type: "envoy:finding-refuter"'));
  const prompt = ref.slice(0, ref.indexOf('\n})')).replace(/\s+/g, ' ');
  assert.ok(/re-verify the earlier reason against the current code/i.test(prompt), 'dispatch prompt must re-verify the earlier reason');
  assert.ok(/reuse it only if it still holds/i.test(prompt), 'dispatch prompt reuses an earlier reason only if it still holds');
  assert.ok(!/unless the code at that line changed/i.test(prompt), 'dispatch prompt must drop the unchanged-line shortcut');
});

test('finding-refuter Copilot template carries the re-verify, duplicate-of and reference-only rules', () => {
  const tpl = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'copilot', 'templates', 'agents', 'finding-refuter.agent.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(/re-verify the earlier reason against the current code/i.test(tpl), 'template must re-verify earlier reasons');
  assert.ok(/duplicate of …`? is never reused/i.test(tpl), 'template must never reuse a duplicate-of rejection');
  assert.ok(/previous-pass list is reference only/i.test(tpl), 'template must say the previous-pass list is reference only');
  assert.ok(/regardless of how likely exploitation seems/i.test(tpl), 'template must keep the security floor rule');
});

test('finding-refuter.md outputs exactly one fenced json block naming review-findings.js verdicts', () => {
  assert.ok(/exactly one fenced `?json`? block/i.test(refuterFlat), 'must require exactly one fenced json block');
  assert.ok(/review-findings\.js verdicts/.test(refuterText), 'must name the verdicts command its output feeds');
});

test('finding-refuter.md JSON example is accepted by applyVerdicts with the right companion fields', () => {
  const m = refuterText.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  assert.ok(m, 'must carry a fenced ```json example');
  const arr = JSON.parse(m[1]);
  assert.ok(Array.isArray(arr) && arr.length >= 3, 'example must be an array with at least three verdicts');
  const seen = new Set();
  arr.forEach((v, i) => {
    assert.ok(typeof v.id === 'string' && v.id, `example[${i}].id`);
    assert.ok(['floor', 'reflex', 'finish'].includes(v.tier), `example[${i}].tier must be floor|reflex|finish`);
    seen.add(v.verdict);
    if (v.verdict === 'confirmed') assert.ok(/\S+:\d+/.test(v.evidence || ''), `example[${i}] confirmed needs file:line evidence`);
    else if (v.verdict === 'rejected') assert.ok(v.reason, `example[${i}] rejected needs a reason`);
    else if (v.verdict === 'needs_validation') assert.ok(v.question, `example[${i}] needs_validation needs a question`);
    else assert.fail(`example[${i}].verdict must be confirmed|rejected|needs_validation`);
  });
  for (const v of ['confirmed', 'rejected', 'needs_validation']) assert.ok(seen.has(v), `example must show a ${v} verdict`);
  assert.ok(arr.some((v) => /^duplicate of \S+/.test(v.reason || '')), 'example must show a duplicate rejection');
  const { applyVerdicts } = require('../lib/review-findings.js');
  const finding = (id) => ({
    id, source: id.startsWith('security-audit') ? 'security-audit' : 'code-reviewer',
    file: 'lib/x.js', line: 1, claim: 'c', what: 'w', why: 'y', fix: 'f', ifSkipped: 's', level: 'issue', resolution: 'open',
  });
  const doc = { $schemaVersion: '1', issueNumber: 1, branch: 'example', pass: 1, findings: arr.map((v) => finding(v.id)) };
  try {
    applyVerdicts(doc, arr);
  } catch (e) {
    assert.fail(`applyVerdicts rejected the example: ${e.message} ${JSON.stringify(e.errors || [])}`);
  }
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
