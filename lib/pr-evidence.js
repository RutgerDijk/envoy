#!/usr/bin/env node
// ABOUTME: Renders the PR-body '## Review evidence' (review layers, waived findings, or hotfix verification) and '## Reversibility' sections.
// ABOUTME: Reversibility is two-way, or one-way with the reason of the matching One-Way Changes glob, from the handoff's commit range.
'use strict';

/*
 * Usage:
 *   node lib/pr-evidence.js --pr-body <dir> [--verification <file>]
 *
 * Reads <dir>/.envoy/review/handoff-to-finalize.json and
 * <dir>/.envoy/review/findings.json. Hotfix has no handoff and passes
 * --verification with the result it recorded in Step 4. A handoff whose
 * `branch` is not the branch checked out in <dir> (or when that branch
 * cannot be read, e.g. a detached HEAD) is ignored with a one-line note;
 * reversibility then uses the merge-base fallback.
 *
 * Like `compliance.js --pr-body`, it never fails the PR step: a missing or
 * invalid input prints a short line, an internal error prints a degraded
 * section, and the exit code is 0. Only bad arguments exit 2.
 *
 * Every value from the handoff, the findings, the verification file and git
 * is untrusted: each field is collapsed to one line, control/bidi characters
 * and the home directory are removed (compliance.js sanitizeForPrBody), and
 * both sections are fenced with a fence longer than any backtick run inside.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sanitizeForPrBody, fence } = require('./compliance');
const { validate } = require('./validate-schema');
const { checkDoc, findingsPath } = require('./review-findings');
const { detectStacks, detectStacksFromFiles, oneWayRules, matchesSensitivePath } = require('./stack-loader');

const EVIDENCE_HEADING = '## Review evidence';
const REVERSIBILITY_HEADING = '## Reversibility';
const HANDOFF_REL = path.join('.envoy', 'review', 'handoff-to-finalize.json');
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const GIT_TIMEOUT_MS = 10000;

class UsageError extends Error {}

/** One untrusted field on one line. */
function oneLine(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

function git(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
  });
}

function tryGit(dir, args) {
  try {
    return git(dir, args);
  } catch (_err) {
    return null;
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ── Review evidence ───────────────────────────────────────────────

function layerLine(layer) {
  const counts = ['findings', 'waived', 'rejected']
    .filter((k) => typeof layer[k] === 'number')
    .map((k) => `${k} ${layer[k]}`);
  let line = `- ${oneLine(layer.name)}: ${oneLine(layer.status)}`;
  if (counts.length) line += ` (${counts.join(', ')})`;
  if (layer.note) line += ` — ${oneLine(layer.note)}`;
  return line;
}

function waivedLines(dir) {
  const file = findingsPath(dir);
  if (!fs.existsSync(file)) return ['Waived findings: none recorded (no findings file).'];
  let doc;
  try {
    doc = readJson(file);
  } catch (_err) {
    return ['Waived findings: the findings file could not be read (invalid JSON).'];
  }
  const errors = checkDoc(doc);
  if (errors.length) return [`Waived findings: the findings file failed its schema check (${errors.length} errors).`];
  const waived = doc.findings.filter((f) => f.resolution === 'waived');
  if (!waived.length) return ['Waived findings: none.'];
  return [
    'Waived findings:',
    ...waived.map((f) => `- ${oneLine(f.id)} ${oneLine(f.file)}:${f.line} — ${oneLine(f.claim)} — reason: ${oneLine(f.waiverReason || '(no reason given)')}`),
  ];
}

function handoffLines(dir) {
  const file = path.join(dir, HANDOFF_REL);
  if (!fs.existsSync(file)) return { handoff: null, lines: [] };
  let handoff;
  try {
    handoff = readJson(file);
  } catch (_err) {
    return { handoff: null, lines: ['Review handoff could not be read (invalid JSON); no layer evidence shown.'] };
  }
  const { errors } = validate('handoff-review-to-finalize', handoff);
  // A handoff without a tests layer is still shown (finalize preflight only warns on it).
  const hard = errors.filter((e) => !/^layers: missing required item with name "tests"$/.test(e));
  if (hard.length || !handoff || !Array.isArray(handoff.layers)) {
    return { handoff: null, lines: [`Review handoff failed its schema check (${hard.length || 1} errors); no layer evidence shown.`] };
  }
  // Hotfix inherits migrated .envoy/ state, so a handoff can be left over
  // from another branch: use it only for the branch that is checked out.
  const out = tryGit(dir, ['branch', '--show-current']);
  const current = out === null ? '' : out.trim();
  // An unreadable branch never matches, not even a handoff with an empty branch.
  if (!current || current !== handoff.branch) {
    const now = current ? `not ${oneLine(current)}` : 'and the current branch could not be read';
    return { handoff: null, lines: [`Review handoff is for branch ${oneLine(handoff.branch)}, ${now}; ignored.`] };
  }
  const lines = [
    `Review: ${oneLine(handoff.reviewStatus)} (issue #${oneLine(handoff.issueNumber)}, branch ${oneLine(handoff.branch)})`,
    'Layers:',
    ...handoff.layers.map(layerLine),
    ...waivedLines(dir),
  ];
  return { handoff, lines };
}

/** The verification file, relative to the cwd first, then to <dir>. */
function verificationLines(dir, verification) {
  const candidates = path.isAbsolute(verification)
    ? [verification]
    : [path.resolve(process.cwd(), verification), path.resolve(dir, verification)];
  for (const file of candidates) {
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const text = fs.readFileSync(file, 'utf8').replace(/\s+$/, '');
      return ['Verification (recorded by hotfix):', '', text || '(empty verification file)'];
    }
  }
  return [`Verification file not found: ${oneLine(verification)}`];
}

// ── Reversibility ─────────────────────────────────────────────────

function splitZ(out) {
  return (out || '').split('\0').filter(Boolean);
}

function emptyTree(dir) {
  const out = tryGit(dir, ['hash-object', '-t', 'tree', '/dev/null']);
  return out ? out.trim() : null;
}

/** Changed files of the handoff's commit range, or null when the SHAs do not resolve. */
function filesFromShas(dir, commitShas) {
  // Any SHA that is not hex, or does not resolve to a commit (rebased away,
  // ambiguous), makes the recorded range untrustworthy: return null so the
  // merge-base fallback runs, rather than diffing a shrunken range.
  const wanted = commitShas.filter((raw) => typeof raw === 'string' && SHA_RE.test(raw));
  if (!wanted.length || wanted.length !== commitShas.length) return null;
  // Resolve every SHA in one git call; an unknown or ambiguous one prints
  // "missing"/"ambiguous" instead of "<sha> commit".
  let resolved;
  try {
    resolved = execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      cwd: dir,
      encoding: 'utf8',
      input: wanted.map((s) => `${s}^{commit}`).join('\n') + '\n',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
    });
  } catch (_err) {
    return null;
  }
  const lines = resolved.split('\n').filter(Boolean);
  const matched = lines.map((l) => l.match(/^([0-9a-f]{40,64}) commit$/));
  if (matched.length !== wanted.length || matched.some((m) => !m)) return null;
  const shas = Array.from(new Set(matched.map((m) => m[1])));
  // Order by ancestry, never by date, in two git calls: the one SHA no other
  // SHA descends from is the newest (--independent), and the common ancestor
  // of all is the oldest (--octopus). When either is not exactly one listed
  // SHA (a non-linear range), fall back to git log order: newest first.
  const single = (args) => {
    const out = tryGit(dir, ['merge-base', ...args, ...shas]);
    const list = out ? out.trim().split('\n').filter(Boolean) : [];
    return list.length === 1 && shas.includes(list[0]) ? list[0] : null;
  };
  const newest = shas.length === 1 ? shas[0] : single(['--independent']) || shas[0];
  const oldest = shas.length === 1 ? shas[0] : single(['--octopus']) || shas[shas.length - 1];
  const parent = tryGit(dir, ['rev-parse', '--verify', '--quiet', `${oldest}^`]);
  let base = parent ? parent.trim() : null;
  if (!base) {
    // No parent: a true root commit diffs against the empty tree. In a
    // shallow clone the parent is only cut off, and the empty tree would
    // list every file in the repo, so fall back instead.
    const shallow = tryGit(dir, ['rev-parse', '--is-shallow-repository']);
    if (shallow === null || shallow.trim() !== 'false') return null;
    base = emptyTree(dir);
  }
  if (!base) return null;
  const out = tryGit(dir, ['diff', '--name-only', '-z', base, newest, '--']);
  return out === null ? null : splitZ(out);
}

function filesFromMergeBase(dir) {
  for (const ref of ['origin/main', 'main', 'origin/HEAD']) {
    const base = tryGit(dir, ['merge-base', ref, 'HEAD']);
    if (!base) continue;
    const out = tryGit(dir, ['diff', '--name-only', '-z', `${base.trim()}..HEAD`, '--']);
    if (out !== null) return splitZ(out);
  }
  return null;
}

function changedFiles(dir, handoff) {
  const shas = handoff && Array.isArray(handoff.commitShas) ? handoff.commitShas : [];
  if (shas.length) {
    const files = filesFromShas(dir, shas);
    if (files) return files;
  }
  return filesFromMergeBase(dir);
}

function reversibilityLines(dir, handoff) {
  const files = changedFiles(dir, handoff);
  if (files === null) return ['unknown: the changed files could not be read from git'];
  const stacks = Array.from(new Set([...detectStacksFromFiles(files), ...detectStacks(dir)]));
  const rules = oneWayRules(stacks);
  const hits = [];
  for (const rule of rules) {
    const file = files.find((f) => matchesSensitivePath(f, [rule.glob]));
    if (file && !hits.some((h) => h.rule.reason === rule.reason)) hits.push({ rule, file });
  }
  if (!hits.length) return ['two-way'];
  const describe = ({ rule, file }) => `${oneLine(file)} matches ${rule.glob} (${rule.stack})`;
  const lines = [`one-way: ${hits[0].rule.reason}`, `- ${describe(hits[0])}`];
  if (hits.length > 1) {
    lines.push(`Reason shown: the first matching rule. Other one-way reasons (${hits.length - 1}):`);
    for (const h of hits.slice(1)) lines.push(`- ${h.rule.reason} — ${describe(h)}`);
  }
  return lines;
}

// ── Rendering ─────────────────────────────────────────────────────

function block(lines) {
  return fence(sanitizeForPrBody(lines.join('\n')));
}

function prBodySection(dir, { verification } = {}) {
  const { handoff, lines } = handoffLines(dir);
  const evidence = [...lines];
  if (verification) {
    if (evidence.length) evidence.push('');
    evidence.push(...verificationLines(dir, verification));
  }
  if (!evidence.length) evidence.push('No review evidence recorded.');
  let reversibility;
  try {
    reversibility = reversibilityLines(dir, handoff);
  } catch (_err) {
    reversibility = ['unknown: reversibility could not be computed'];
  }
  return `\n${EVIDENCE_HEADING}\n\n${block(evidence)}\n\n${REVERSIBILITY_HEADING}\n\n${block(reversibility)}\n`;
}

function degradedSection() {
  return `\n${EVIDENCE_HEADING}\n\n\`\`\`\nReview evidence could not be rendered (internal error).\n\`\`\`\n\n` +
    `${REVERSIBILITY_HEADING}\n\n\`\`\`\nunknown: reversibility could not be computed\n\`\`\`\n`;
}

function parseArgs(argv) {
  const opts = { dir: null, verification: null };
  let prBody = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pr-body' || a === '--verification') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${a} needs a value`);
      if (a === '--pr-body') { prBody = true; opts.dir = value; } else opts.verification = value;
      i++;
    } else {
      throw new UsageError(`unknown argument: ${a}`);
    }
  }
  if (!prBody) throw new UsageError('--pr-body <dir> is required');
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`pr-evidence: ${err.message}\nUsage: node lib/pr-evidence.js --pr-body <dir> [--verification <file>]\n`);
    process.exitCode = 2;
    return;
  }
  try {
    process.stdout.write(prBodySection(path.resolve(opts.dir), { verification: opts.verification }));
  } catch (_err) {
    process.stdout.write(degradedSection());
  }
  process.exitCode = 0;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { prBodySection, reversibilityLines, changedFiles, parseArgs };
