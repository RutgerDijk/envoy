#!/usr/bin/env node
'use strict';

/**
 * Review preflight.
 *
 * Reads .envoy/pickup/handoff-to-review.json, validates it, verifies
 * that the baseSha/headSha exist in the current repo (degraded if not),
 * writes .envoy/active-skill.json, then prints a briefing.
 */

const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const CWD = process.cwd();
const REPO_ROOT = process.env.ENVOY_REPO_ROOT || path.resolve(__dirname, '..', '..');
const { validateFile } = require(path.join(REPO_ROOT, 'lib', 'validate-schema'));
const { appendEvent } = require(path.join(REPO_ROOT, 'lib', 'ledger'));
const {
  detectStacksFromDiff, detectStacksCached, anyFrontendStack, sensitivePathGlobs, matchesSensitivePath,
} = require(path.join(REPO_ROOT, 'lib', 'stack-loader'));

function say(line) { process.stdout.write(`${line}\n`); }
function banner(tier) { say(`## STATUS: ${tier}`); }

function strictPromote(tier) {
  if (tier === 'degraded' && process.env.ENVOY_HOOK_PROFILE === 'strict') return 'fatal';
  return tier;
}

function writeJson(rel, data) {
  const full = path.join(CWD, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, JSON.stringify(data, null, 2));
}

function nowIso() { return new Date().toISOString(); }

// ### Known patterns — confirmed review/CodeRabbit patterns plus team
// corrections from lib/learning-loader.js, rendered by formatReminders().
// Fail-soft: any loader error is reported inside the section and never
// touches the STATUS banner. The loader swallows parse errors, so a file
// that exists but cannot be read (or carries an unparseable DATA block) is
// detected here and named explicitly.
function printKnownPatterns(stackNames) {
  say('### Known patterns');
  say('');
  const unreadable = [];
  let reminders = '';
  try {
    const loader = require(path.join(REPO_ROOT, 'lib', 'learning-loader'));
    const readable = (full) => {
      if (!fs.existsSync(full)) return null;
      try { return fs.readFileSync(full, 'utf8'); } catch { return false; }
    };
    for (const rel of ['memory/review-learnings.md', 'memory/coderabbit-patterns.md']) {
      const content = readable(path.join(CWD, rel));
      if (content === false || (content && /<!--\s*DATA:/.test(content) && loader.loadDataFromFile(path.join(CWD, rel)) === null)) {
        unreadable.push(rel);
      }
    }
    const userCorrections = path.join(process.env.HOME || process.env.USERPROFILE || '~', '.claude', 'learnings', 'corrections.md');
    if (readable(path.join(CWD, 'memory', 'corrections.md')) === false) unreadable.push('memory/corrections.md');
    if (readable(userCorrections) === false) unreadable.push('~/.claude/learnings/corrections.md');

    let patterns = [];
    let corrections = [];
    try { patterns = loader.loadConfirmedPatterns(stackNames); } catch { unreadable.push('confirmed patterns (loader error)'); }
    try { corrections = loader.loadCorrections(CWD); } catch { unreadable.push('team corrections (loader error)'); }
    reminders = loader.formatReminders(patterns, corrections);
  } catch {
    unreadable.push('lib/learning-loader.js (loader error)');
  }
  if (reminders) say(reminders);
  for (const f of [...new Set(unreadable)]) {
    say(`Learnings could not be read from ${f} (corrupt or unreadable) — skipped.`);
  }
  if (!reminders && unreadable.length === 0) say('(none recorded)');
}

// ### File relevance — files changed in baseSha..headSha plus the files
// they import (forward walk only; importers are not discovered), scored by
// lib/relevance-scorer.js scoreTaskRelevance() and rendered by
// formatForPrompt(). The orchestrator fills layers/ai-review.md's
// ${relevanceBriefing} from this section. Fail-soft: any error (no git,
// unknown SHA, empty diff, scorer failure) is reported inside the section
// and never touches the STATUS banner.
const RELEVANCE_MAX_DEPTH = 3;
const RELEVANCE_FILE_CAP = 200;
const SHA_RE = /^[0-9a-f]{4,64}$/i;

// Files changed in baseSha..headSha, relative to the repo top level.
// Throws with a one-line reason on a bad SHA, missing git or unknown range.
// includeDeleted: false adds --diff-filter=d (drop deleted files).
function changedFiles(handoff, { includeDeleted }) {
  const { baseSha, headSha } = handoff;
  // SHAs come from a file: validate before handing them to git so a
  // value like "--output=x" can never be read as an option.
  if (!SHA_RE.test(String(baseSha)) || !SHA_RE.test(String(headSha))) {
    throw new Error('baseSha/headSha are not hex commit SHAs');
  }
  const gitOut = (args) => execFileSync('git', args, {
    cwd: CWD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
  });
  try {
    const root = gitOut(['rev-parse', '--show-toplevel']).trim();
    // -z: NUL-separated, unquoted paths (core.quotepath would otherwise
    // escape non-ASCII names).
    // includeDeleted also adds --no-renames, so a rename lists its old path
    // as a deletion: moving a file out of a sensitive path is sensitive too.
    const filter = includeDeleted ? ['--no-renames'] : ['--diff-filter=d'];
    const names = gitOut(['diff', '-z', '--name-only', ...filter, `${baseSha}..${headSha}`]);
    return { root, files: names.split('\0').filter(Boolean) };
  } catch {
    throw new Error('git unavailable or diff range unknown');
  }
}

function printFileRelevance(handoff) {
  say('### File relevance');
  say('');
  try {
    // Paths are relative to the repo top level, so resolve them against it.
    const { root, files } = changedFiles(handoff, { includeDeleted: false });
    const changed = files.map((rel) => path.join(root, rel));
    if (changed.length === 0) throw new Error('no changed files in diff range');

    const { scoreTaskRelevance, formatForPrompt } = require(path.join(REPO_ROOT, 'lib', 'relevance-scorer'));
    const results = scoreTaskRelevance(changed, root, { maxDepth: RELEVANCE_MAX_DEPTH, maxFiles: RELEVANCE_FILE_CAP });
    // formatForPrompt opens with a level-2 "## Relevant Files" heading;
    // this section already has its own heading, so drop it.
    const body = formatForPrompt(results).replace(/^## Relevant Files\n?/, '');
    if (!body) throw new Error('scorer returned no files');
    say(body);
    if (results.walk && results.walk.capped) {
      say(`Import walk capped at ${results.walk.maxFiles} files (maxDepth ${results.walk.maxDepth}) — files beyond the cap were not scored.`);
    }
  } catch (err) {
    say(`File relevance could not be computed: ${err && err.message ? err.message : String(err)} — review the diff directly.`);
  }
}

// Print the ### File relevance section and the orchestrator instruction.
function printRelevanceBriefing(handoff) {
  printFileRelevance(handoff);
  say('');
  say('Fill ${relevanceBriefing} in layers/ai-review.md with this section verbatim.');
}

// ### Complexity — FILE_COUNT, LINE_COUNT and TIER for baseSha..headSha, so
// SKILL.md step 3 needs no shell arithmetic. FILE_COUNT counts every changed
// file (deleted ones included); LINE_COUNT sums added lines only (numstat
// column 1; binary files report "-" and add 0). Tier rules match the step 3
// table. Fail-soft: any error is reported inside the section and never
// touches the STATUS banner.
function classifyTier(files, lines) {
  if (files < 5 && lines < 50) return 'Trivial';
  if (files < 10 && lines < 200) return 'Small';
  if (files < 20 && lines < 500) return 'Medium';
  return 'Large';
}

function printComplexity(handoff) {
  say('### Complexity');
  say('');
  try {
    const { baseSha, headSha } = handoff;
    if (!SHA_RE.test(String(baseSha)) || !SHA_RE.test(String(headSha))) {
      throw new Error('baseSha/headSha are not hex commit SHAs');
    }
    let numstat;
    try {
      numstat = execFileSync('git', ['diff', '-z', '--numstat', `${baseSha}..${headSha}`], {
        cwd: CWD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      throw new Error('git unavailable or diff range unknown');
    }
    // -z: each record is "added\tdeleted\tpath\0"; a rename adds two more
    // NUL-terminated paths after an empty path field.
    let files = 0;
    let lines = 0;
    const parts = numstat.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const m = parts[i].match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
      if (!m) continue;
      files++;
      if (m[1] !== '-') lines += Number(m[1]);
      if (m[3] === '') i += 2; // skip rename source + destination paths
    }
    say(`Diff range: ${baseSha}..${headSha}`);
    say(`FILE_COUNT: ${files}`);
    say(`LINE_COUNT: ${lines}`);
    say(`TIER: ${classifyTier(files, lines)}`);
  } catch (err) {
    say(`Complexity could not be computed: ${err && err.message ? err.message : String(err)} — treat the tier as Large.`);
  }
}

// ### Security — securitySensitive is true when any path changed in
// baseSha..headSha (deleted ones included: removing an auth file is
// sensitive too) matches a `## Sensitive Paths` glob of a candidate stack.
// Candidates: repo-detected ∪ diff-detected ∪ security (always appended,
// as the session-start convention does), so a changed .env or shell hook
// counts in any repo. Fail closed: on any error the flag is true with a
// one-line reason — running the security auditor when unsure is the safe
// side. The STATUS banner is never touched.
function computeSecuritySensitive(handoff, diffStacks) {
  try {
    const { files } = changedFiles(handoff, { includeDeleted: true });
    let repoStacks = [];
    try { repoStacks = detectStacksCached(CWD); } catch { repoStacks = []; }
    const stacks = [...new Set([...repoStacks, ...diffStacks, 'security'])];
    const globs = sensitivePathGlobs(stacks);
    // security is always a candidate, so no globs means the profiles could
    // not be read — never a reason to report false.
    if (globs.length === 0) throw new Error('no Sensitive Paths globs could be loaded');
    const hit = files.find((f) => matchesSensitivePath(f, globs));
    return hit ? { value: true, reason: `${hit} matches a sensitive path glob` } : { value: false, reason: null };
  } catch (err) {
    return { value: true, reason: `security flag could not be computed: ${err && err.message ? err.message : String(err)} — failing closed` };
  }
}

function printSecurity(security) {
  say('### Security');
  say('');
  // The flag line stays exact (`securitySensitive: true|false`) for the
  // Layer 1 dispatch to parse; the reason goes on its own line.
  say(`securitySensitive: ${security.value}`);
  if (security.reason) say(`Reason: ${security.reason}`);
}

function isGitRepo() {
  try {
    execSync('git rev-parse --git-dir', { cwd: CWD, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function gitHasSha(sha) {
  // The SHA comes from the handoff file: validate it and pass it as an
  // argument, never through a shell string.
  if (!SHA_RE.test(String(sha))) return false;
  try {
    execFileSync('git', ['cat-file', '-e', sha], { cwd: CWD, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function main() {
  const handoffPath = path.join(CWD, '.envoy', 'pickup', 'handoff-to-review.json');

  if (!fs.existsSync(handoffPath)) {
    banner('fatal');
    say('pickup handoff not found at .envoy/pickup/handoff-to-review.json');
    say('');
    say('Remediation: run /envoy:pickup to completion first — it writes the handoff on Step 14.');
    return;
  }

  const result = validateFile('handoff-pickup-to-review', handoffPath);
  if (!result.valid) {
    banner('fatal');
    say('pickup handoff schema validation failed:');
    for (const e of result.errors) say(`  - ${e}`);
    return;
  }

  const handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
  const warnings = [];
  if (!Array.isArray(handoff.tasksCompleted) || handoff.tasksCompleted.length === 0) {
    warnings.push('tasksCompleted is empty — no task-level diffs will be reviewed');
  }
  if (isGitRepo()) {
    if (!gitHasSha(handoff.baseSha)) warnings.push(`baseSha ${handoff.baseSha} not found in current repo`);
    if (!gitHasSha(handoff.headSha)) warnings.push(`headSha ${handoff.headSha} not found in current repo`);
  }

  // Frontend detection (Task 13): if the diff touches any frontend-stack
  // file (react, tailwind, shadcn-radix, react-query, react-hook-form),
  // Layer 2 (visual) is required regardless of complexity tier. Best-effort
  // — a detection failure must never block review, so this stays fail-soft.
  let frontendDetected = false;
  let detectedStacks = [];
  try {
    // detectStacksFromDiff interpolates its argument into a shell string.
    if (SHA_RE.test(String(handoff.baseSha))) {
      detectedStacks = detectStacksFromDiff(handoff.baseSha, CWD);
    }
    frontendDetected = anyFrontendStack(detectedStacks);
  } catch {
    frontendDetected = false;
  }

  const security = computeSecuritySensitive(handoff, detectedStacks);

  writeJson('.envoy/active-skill.json', {
    $schemaVersion: '1',
    skill: 'review',
    issueNumber: handoff.issueNumber,
    branch: handoff.branch,
    startedAt: nowIso(),
    pid: process.pid,
    frontendDetected,
    securitySensitive: security.value,
    detectedStacks,
  });
  appendEvent(CWD, { type: 'skill-started', skill: 'review', issue: handoff.issueNumber });

  if (warnings.length > 0) {
    const tier = strictPromote('degraded');
    banner(tier);
    say('');
    say('## DEGRADED:');
    for (const w of warnings) say(`  - ${w}`);
    say('');
    say('Proceeding, but the diff walk may be incomplete. If strict mode is needed, rerun pickup to refresh the handoff.');
    // Degraded review still proceeds, so the reviewer still needs the
    // learned patterns; a strict-promoted fatal stops here instead.
    if (tier !== 'fatal') {
      say('');
      printComplexity(handoff);
      say('');
      printSecurity(security);
      say('');
      printKnownPatterns(detectedStacks);
      say('');
      say('Give the Layer 1 reviewer this section verbatim as its **Known patterns** block (see layers/ai-review.md).');
      say('');
      printRelevanceBriefing(handoff);
    }
    return;
  }

  banner('ok');
  const n = handoff.tasksCompleted.length;
  say('');
  say(`Reviewing branch ${handoff.branch} — ${n} task${n === 1 ? '' : 's'} to verify`);
  say(`Issue: #${handoff.issueNumber}`);
  say(`Diff range: ${handoff.baseSha}..${handoff.headSha}`);
  if (handoff.stackProfiles && handoff.stackProfiles.length) {
    say(`Stack profiles: ${handoff.stackProfiles.join(', ')}`);
  }
  if (frontendDetected) {
    say('');
    say(`Frontend stack detected in diff (${detectedStacks.filter((s) => ['react', 'shadcn-radix', 'react-query', 'react-hook-form', 'tailwind'].includes(s)).join(', ')}) — Layer 2 (visual) is REQUIRED regardless of complexity tier.`);
  }
  say('');
  printComplexity(handoff);
  say('');
  printSecurity(security);
  say('');
  printKnownPatterns(detectedStacks);
  say('');
  say('Give the Layer 1 reviewer this section verbatim as its **Known patterns** block (see layers/ai-review.md).');
  say('');
  printRelevanceBriefing(handoff);
  say('');
  say('Next: run pre-review setup from skills/review/SKILL.md, then proceed layer by layer (layers/lint.md, layers/cleanup.md, …).');
}

main();
