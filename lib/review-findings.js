// ABOUTME: Schema-checked review findings file (.envoy/review/findings.json) with refuter verdicts, tiers and waivers.
// ABOUTME: CLI init/add/verdicts/waive/resolve/status/rejected/match; computeStatus is the one place the review status rule lives.
'use strict';

const fs = require('fs');
const path = require('path');
const { validate } = require('./validate-schema');

const SOURCES = ['code-reviewer', 'security-audit'];
const VERDICTS = ['confirmed', 'rejected', 'needs_validation'];
const TIERS = ['floor', 'reflex', 'finish'];
// The only fields a reviewer may set; verdicts and resolutions belong to the refuter and the fixer.
const REVIEWER_FIELDS = ['file', 'line', 'claim', 'what', 'why', 'fix', 'ifSkipped', 'level'];

class FindingsError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.errors = errors;
  }
}

function findingsPath(dir) {
  return path.join(dir, '.envoy', 'review', 'findings.json');
}

// Schema check plus the rules the minimal validator cannot express.
function checkDoc(doc) {
  const { errors } = validate('review-findings', doc);
  if (errors.length === 0) {
    if (!Number.isInteger(doc.pass) || doc.pass < 1) {
      errors.push(`pass: expected an integer >= 1, got ${JSON.stringify(doc.pass)}`);
    }
    const seen = new Set();
    doc.findings.forEach((f, i) => {
      if (!Number.isInteger(f.line) || f.line < 0) {
        errors.push(`findings[${i}].line: expected an integer >= 0, got ${JSON.stringify(f.line)}`);
      }
      if (seen.has(f.id)) errors.push(`findings[${i}].id: duplicate id ${f.id}`);
      seen.add(f.id);
    });
  }
  return errors;
}

function assertValid(doc, what) {
  const errors = checkDoc(doc);
  if (errors.length) throw new FindingsError(`${what}: schema errors`, errors);
  return doc;
}

function clone(doc) {
  return JSON.parse(JSON.stringify(doc));
}

function findById(doc, id) {
  const f = doc.findings.find(x => x.id === id);
  if (!f) throw new FindingsError(`unknown finding id: ${id}`);
  return f;
}

// ── Pure functions ────────────────────────────────────────────────

function initDoc(previous, { issueNumber, branch }) {
  if (previous && previous.branch === branch) {
    return {
      $schemaVersion: '1',
      issueNumber,
      branch,
      pass: previous.pass + 1,
      findings: previous.findings
        .filter(f => f.verdict === 'rejected' || f.resolution === 'waived')
        .map(f => ({ ...f })),
    };
  }
  return { $schemaVersion: '1', issueNumber, branch, pass: 1, findings: [] };
}

function addFindings(doc, reviewerFindings, source) {
  if (!SOURCES.includes(source)) throw new FindingsError(`unknown source: ${source}`);
  if (!Array.isArray(reviewerFindings)) {
    throw new FindingsError('reviewer input must be a JSON array of findings');
  }
  const next = clone(doc);
  const prefix = `${source}-${next.pass}-`;
  let n = 0;
  for (const f of next.findings) {
    if (f.id.startsWith(prefix)) {
      const k = Number(f.id.slice(prefix.length));
      if (Number.isInteger(k) && k > n) n = k;
    }
  }
  for (const raw of reviewerFindings) {
    const isObj = raw && typeof raw === 'object' && !Array.isArray(raw);
    n += 1;
    const finding = { id: `${prefix}${n}`, source };
    for (const key of REVIEWER_FIELDS) {
      if (isObj && Object.prototype.hasOwnProperty.call(raw, key)) finding[key] = raw[key];
    }
    finding.resolution = 'open';
    next.findings.push(finding);
  }
  return assertValid(next, 'add');
}

function applyVerdicts(doc, refuterVerdicts) {
  if (!Array.isArray(refuterVerdicts)) {
    throw new FindingsError('refuter input must be a JSON array of verdicts');
  }
  const next = clone(doc);
  const errors = [];
  refuterVerdicts.forEach((v, i) => {
    const at = `verdicts[${i}]`;
    if (!v || typeof v !== 'object') return errors.push(`${at}: expected an object`);
    if (!next.findings.some(f => f.id === v.id)) errors.push(`${at}.id: unknown finding id ${v.id}`);
    if (!VERDICTS.includes(v.verdict)) errors.push(`${at}.verdict: expected one of ${JSON.stringify(VERDICTS)}`);
    if (v.tier !== undefined && !TIERS.includes(v.tier)) errors.push(`${at}.tier: expected one of ${JSON.stringify(TIERS)}`);
    if (v.verdict === 'confirmed' && v.tier === undefined) errors.push(`${at}.tier: required when verdict is confirmed`);
    if (v.verdict === 'rejected' && !v.reason) errors.push(`${at}.reason: required when verdict is rejected`);
  });
  if (errors.length) throw new FindingsError('verdicts: invalid input', errors);

  for (const v of refuterVerdicts) {
    const f = findById(next, v.id);
    f.verdict = v.verdict;
    for (const key of ['tier', 'evidence', 'reason', 'question']) {
      if (v[key] !== undefined) f[key] = v[key];
    }
    if (f.verdict === 'confirmed' && f.tier === 'finish') f.resolution = 'reported';
    else if (!f.resolution || f.resolution === 'reported') f.resolution = 'open';
  }
  for (const f of next.findings) {
    if (f.level === 'note' && f.verdict === undefined) {
      f.tier = 'finish';
      f.resolution = 'reported';
    }
  }
  return assertValid(next, 'verdicts');
}

function requireConfirmed(f, action) {
  if (f.verdict !== 'confirmed') {
    throw new FindingsError(`cannot ${action} ${f.id}: only a confirmed finding can be ${action === 'waive' ? 'waived' : 'fixed'} (verdict: ${f.verdict || 'none'})`);
  }
}

function waive(doc, id, reason) {
  const next = clone(doc);
  const f = findById(next, id);
  requireConfirmed(f, 'waive');
  if (f.tier === 'floor') throw new FindingsError(`cannot waive ${id}: a confirmed floor finding must be fixed`);
  f.resolution = 'waived';
  f.waiverReason = reason;
  return assertValid(next, 'waive');
}

function resolve(doc, id, sha) {
  const next = clone(doc);
  const f = findById(next, id);
  requireConfirmed(f, 'resolve');
  f.resolution = 'fixed';
  f.commitSha = sha;
  return assertValid(next, 'resolve');
}

// The review status rule. Implemented here only; skills read the result.
function computeStatus(doc) {
  const counts = { open: 0, fixed: 0, waived: 0, rejected: 0, reported: 0, needs_validation: 0 };
  let blocked = false;
  for (const f of doc.findings) {
    const resolution = f.resolution || 'open';
    if (f.verdict === 'rejected') counts.rejected++;
    else if (f.verdict === 'needs_validation') counts.needs_validation++;
    else counts[resolution]++;

    if (f.verdict === 'needs_validation') blocked = true;
    if ((f.level === 'issue' || f.level === 'concern') && f.verdict === undefined) blocked = true;
    if (f.verdict === 'confirmed' && f.tier !== 'finish') {
      // reflex may be fixed or waived; floor (and a confirmed finding missing its tier) is fix-only
      const done = f.tier === 'reflex' ? resolution === 'fixed' || resolution === 'waived' : resolution === 'fixed';
      if (!done) blocked = true;
    }
  }
  return { status: blocked ? 'changes-required' : 'approved', counts };
}

function rejected(doc) {
  return doc.findings.filter(f => f.verdict === 'rejected');
}

const MATCH_DISTANCE = 5;

function normalisePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^(\.?\/)+/, '');
}

// The rejected or waived finding on the same file within MATCH_DISTANCE lines,
// nearest first (tie → first in file order), or null.
function match(doc, file, line) {
  if (!Number.isInteger(line) || line < 0) return null;
  const want = normalisePath(file);
  let best = null;
  let bestDistance = Infinity;
  for (const f of doc.findings) {
    if (f.verdict !== 'rejected' && f.resolution !== 'waived') continue;
    if (normalisePath(f.file) !== want) continue;
    const distance = Math.abs(f.line - line);
    if (distance <= MATCH_DISTANCE && distance < bestDistance) {
      best = f;
      bestDistance = distance;
    }
  }
  return best;
}

// ── File I/O ──────────────────────────────────────────────────────

function readJsonInput(source) {
  const text = source === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(source, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new FindingsError(`invalid JSON in ${source === '-' ? 'stdin' : source}: ${err.message}`);
  }
}

function loadDoc(dir, { optional = false } = {}) {
  const file = findingsPath(dir);
  if (!fs.existsSync(file)) {
    if (optional) return null;
    throw new FindingsError(`no findings file at ${file}; run init first`);
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new FindingsError(`invalid JSON in ${file}: ${err.message}`);
  }
  return assertValid(doc, file);
}

// init only: move a corrupt or schema-invalid findings file aside so it
// does not block every later review. Returns the backup path.
function backupCorrupt(dir) {
  const file = findingsPath(dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backup = path.join(path.dirname(file), `findings.corrupt-${stamp}.json`);
  for (let n = 1; fs.existsSync(backup); n++) {
    backup = path.join(path.dirname(file), `findings.corrupt-${stamp}-${n}.json`);
  }
  fs.renameSync(file, backup);
  return backup;
}

function saveDoc(dir, doc) {
  assertValid(doc, 'write');
  const file = findingsPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* temp file may not exist */ }
    throw err;
  }
}

// ── CLI ───────────────────────────────────────────────────────────

const USAGE = `usage:
  node lib/review-findings.js init <dir> --issue <n> --branch <b>
      (a corrupt or invalid findings.json is renamed to findings.corrupt-<UTC time>.json first)
  node lib/review-findings.js add <dir> <reviewer-json|-> --source <code-reviewer|security-audit>
  node lib/review-findings.js verdicts <dir> <refuter-json|->
  node lib/review-findings.js waive <dir> <id> <reason>
  node lib/review-findings.js resolve <dir> <id> <sha>
  node lib/review-findings.js status <dir>
  node lib/review-findings.js rejected <dir>
  node lib/review-findings.js match <dir> <path> <line>`;

class UsageError extends Error {}

// The only flags the CLI reads. Any other word, even one that starts with
// `--` (a waiver reason such as "--not reachable in prod"), is positional.
const KNOWN_FLAGS = new Set(['--issue', '--branch', '--source']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (KNOWN_FLAGS.has(a)) {
      const val = argv[i + 1];
      if (val === undefined) throw new UsageError(`missing value for ${a}`);
      flags[a.slice(2)] = val;
      i++;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function need(value, name) {
  if (value === undefined || value === '') throw new UsageError(`missing ${name}`);
  return value;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  const dir = positional[0];

  switch (cmd) {
    case 'init': {
      need(dir, '<dir>');
      const issueRaw = need(flags.issue, '--issue');
      if (!/^[1-9]\d*$/.test(issueRaw)) throw new UsageError('--issue must be a positive decimal integer');
      const issueNumber = Number(issueRaw);
      const branch = need(flags.branch, '--branch');
      let previous;
      try {
        previous = loadDoc(dir, { optional: true });
      } catch (err) {
        if (!(err instanceof FindingsError)) throw err;
        const backup = backupCorrupt(dir);
        process.stderr.write(
          `warning: ${findingsPath(dir)} is corrupt or invalid (${err.message}); ` +
          `moved it to ${backup}. Its recorded waivers and rejections are in that backup; ` +
          'this init starts a fresh pass 1.\n'
        );
        previous = null;
      }
      const doc = initDoc(previous, { issueNumber, branch });
      saveDoc(dir, doc);
      process.stdout.write(`pass ${doc.pass}: ${doc.findings.length} carried finding(s)\n`);
      return 0;
    }
    case 'add': {
      need(dir, '<dir>');
      const input = need(positional[1], '<reviewer-json>');
      const source = need(flags.source, '--source');
      if (!SOURCES.includes(source)) throw new UsageError(`--source must be one of ${SOURCES.join(', ')}`);
      const doc = loadDoc(dir);
      const next = addFindings(doc, readJsonInput(input), source);
      saveDoc(dir, next);
      process.stdout.write(`added ${next.findings.length - doc.findings.length} finding(s)\n`);
      return 0;
    }
    case 'verdicts': {
      need(dir, '<dir>');
      const input = need(positional[1], '<refuter-json>');
      saveDoc(dir, applyVerdicts(loadDoc(dir), readJsonInput(input)));
      return 0;
    }
    case 'waive': {
      need(dir, '<dir>');
      const id = need(positional[1], '<id>');
      const reason = need(positional[2], '<reason>');
      saveDoc(dir, waive(loadDoc(dir), id, reason));
      return 0;
    }
    case 'resolve': {
      need(dir, '<dir>');
      const id = need(positional[1], '<id>');
      const sha = need(positional[2], '<sha>');
      saveDoc(dir, resolve(loadDoc(dir), id, sha));
      return 0;
    }
    case 'status': {
      need(dir, '<dir>');
      const { status, counts } = computeStatus(loadDoc(dir));
      const lines = [status, ...Object.entries(counts).map(([k, v]) => `${k}: ${v}`)];
      process.stdout.write(lines.join('\n') + '\n');
      return 0;
    }
    case 'rejected': {
      need(dir, '<dir>');
      process.stdout.write(JSON.stringify(rejected(loadDoc(dir)), null, 2) + '\n');
      return 0;
    }
    case 'match': {
      need(dir, '<dir>');
      const file = need(positional[1], '<path>');
      const lineRaw = need(positional[2], '<line>');
      // A file-level comment has no line (null): treat it as no match, not a usage error.
      if (!/^\d+$/.test(lineRaw)) return 0;
      const doc = loadDoc(dir, { optional: true });
      const hit = doc ? match(doc, file, Number(lineRaw)) : null;
      if (hit) process.stdout.write(JSON.stringify(hit, null, 2) + '\n');
      return 0;
    }
    default:
      throw new UsageError(cmd ? `unknown command: ${cmd}` : 'missing command');
  }
}

if (require.main === module) {
  let code;
  try {
    code = main(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n${USAGE}\n`);
      code = 2;
    } else {
      process.stderr.write(`${err.message}\n`);
      for (const e of err.errors || []) process.stderr.write(`  ${e}\n`);
      code = 1;
    }
  }
  process.exit(code);
}

module.exports = {
  initDoc,
  addFindings,
  applyVerdicts,
  waive,
  resolve,
  computeStatus,
  rejected,
  match,
  checkDoc,
  saveDoc,
  findingsPath,
  FindingsError,
};
