#!/usr/bin/env node
// ABOUTME: Decides whether finalize asks CodeRabbit for one last full review: the PR's own change since CodeRabbit's last reviewed commit, main's files left out.
// ABOUTME: Also tells whether that requested review really happened on the head commit; a limited or skipped review is never a clean one.
'use strict';

/*
 * CLI:
 *   node lib/coderabbit-final-review.js check <pr>
 *   node lib/coderabbit-final-review.js reviewed <pr> --since <iso> [--retrigger-count N]
 *
 * `check` prints {lastReviewedSha, headSha, ownChangedLines, changedFiles,
 * newFiles, sensitiveHits, significant, reason, warnings}. `reviewed` prints
 * {headSha, since, done, via, blocked, resetsAt, action[, waitSeconds]}.
 * Exit codes: 0 the JSON is printed, 3 unavailable (gh or git failed; the
 * reason is on stderr), 64 usage error.
 *
 * Last reviewed commit: the latest of CodeRabbit's PR reviews (commit.oid)
 * and the commit its summary comment says it covered. A review with no
 * findings leaves no PR review, only the summary comment, so both count.
 *
 * Own change: the PR's patch against its base at the reviewed commit and at
 * the head, each `git diff $(git merge-base <base> <sha>) <sha>`, compared
 * file by file as multisets of added and removed lines. A file only main
 * changed is in neither patch, so a main merge adds nothing; an own line
 * that changed, appeared or went away counts once per patch it differs in.
 *
 * Thresholds: the `## CodeRabbit Final Review` section of the project's
 * CLAUDE.md (see parseFinalReviewConfig). Defaults: more than 150 own lines,
 * any new file, or any changed file on a sensitive path.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseResetTime } = require('./pr-status');
const { shouldReTrigger, DEFAULT_MAX_RETRIGGERS } = require('./coderabbit-retrigger');
const { stripFencedCodeBlocks } = require('./test-commands');
const {
  detectStacksFromFiles,
  detectStacksCached,
  sensitivePathGlobs,
  matchesSensitivePath,
  sensitiveGlobToRegExp,
} = require('./stack-loader');

const EXIT = Object.freeze({ OK: 0, UNAVAILABLE: 3 });
const EXIT_USAGE = 64;
const DEFAULT_LINES = 150;
const GIT_TIMEOUT_MS = 120000;
const MAX_BUFFER = 200 * 1024 * 1024;
const LIST_LIMIT = 5;

const isCoderabbit = (login) => typeof login === 'string' && login.toLowerCase().includes('coderabbit');

/** Epoch ms of an ISO timestamp; 0 when missing or invalid. */
function timeOf(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/** True when two SHAs name the same commit (either may be abbreviated, 7+ hex). */
function sameCommit(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (Math.min(x.length, y.length) < 7) return false;
  return x.startsWith(y) || y.startsWith(x);
}

const short = (sha) => String(sha || '').slice(0, 7);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function listOf(items) {
  const shown = items.slice(0, LIST_LIMIT).join(', ');
  return items.length > LIST_LIMIT ? `${shown} and ${items.length - LIST_LIMIT} more` : shown;
}

// ═══════════════════════════════════════════════════════════════════
// Last reviewed commit
// ═══════════════════════════════════════════════════════════════════

const COVERAGE_RE = /final_review_risk_coverage:(\{[^}]*\})/g;
const BETWEEN_RE = /Reviewing files that changed from the base of the PR and between ([0-9a-f]{7,40}) and ([0-9a-f]{7,40})/gi;
const PROCESSING_RE = /currently processing new changes/i;

/** The commit of the last `final_review_risk_coverage` marker of kind "reviewed", or null. */
function coverageMarkerCommit(text) {
  let covered = null;
  for (const m of text.matchAll(COVERAGE_RE)) {
    try {
      const marker = JSON.parse(m[1]);
      if (marker && marker.kind === 'reviewed' && /^[0-9a-f]{7,40}$/i.test(marker.coveredCommitId || '')) {
        covered = marker.coveredCommitId;
      }
    } catch (_err) {
      // a malformed marker names no commit
    }
  }
  return covered;
}

/**
 * The commit a CodeRabbit summary comment says it finished reviewing: its
 * "reviewed" coverage marker. Null while the comment says it is still
 * processing, and never the commits line alone, which an unfinished review
 * may already carry.
 *
 * @param {string} body
 * @returns {string|null}
 */
function summaryCoveredCommit(body) {
  const text = String(body || '');
  return PROCESSING_RE.test(text) ? null : coverageMarkerCommit(text);
}

/**
 * The commit a CodeRabbit summary comment (or review body) says it reviewed:
 * the "reviewed" coverage marker, else the second SHA of the last
 * "Reviewing files ... between X and Y" line.
 *
 * @param {string} body
 * @returns {string|null}
 */
function summaryReviewedCommit(body) {
  const text = String(body || '');
  const covered = coverageMarkerCommit(text);
  if (covered) return covered;
  let reviewed = null;
  for (const m of text.matchAll(BETWEEN_RE)) reviewed = m[2];
  return reviewed;
}

/**
 * The commit CodeRabbit last reviewed on a PR.
 *
 * @param {{reviews?: object[], comments?: object[]}} input - `gh pr view --json reviews`
 *   reviews, and CodeRabbit issue comments as {login, body, created_at, updated_at}
 * @returns {{sha: string, at: string, source: 'review'|'summary'}|null}
 */
function lastReviewedCommit({ reviews = [], comments = [] } = {}) {
  const candidates = [];
  for (const r of reviews || []) {
    if (!r || !isCoderabbit(r.author && r.author.login)) continue;
    const sha = r.commit && r.commit.oid;
    if (sha) candidates.push({ sha, at: r.submittedAt || null, source: 'review' });
  }
  for (const c of comments || []) {
    if (!c || !isCoderabbit(c.login || (c.user && c.user.login))) continue;
    const sha = summaryReviewedCommit(c.body);
    if (sha) candidates.push({ sha, at: c.updated_at || c.created_at || null, source: 'summary' });
  }
  let best = null;
  for (const c of candidates) {
    if (!best || timeOf(c.at) >= timeOf(best.at)) best = c;
  }
  return best;
}

// ═══════════════════════════════════════════════════════════════════
// Configuration (CLAUDE.md)
// ═══════════════════════════════════════════════════════════════════

const SECTION_RE = /^## CodeRabbit Final Review[ \t]*\n([\s\S]*?)(?=\n#{1,6} |$(?![\s\S]))/m;

function yesNo(value) {
  const v = String(value).trim().toLowerCase();
  if (['yes', 'true', 'on'].includes(v)) return true;
  if (['no', 'false', 'off'].includes(v)) return false;
  return null;
}

/**
 * Read the `## CodeRabbit Final Review` section of a CLAUDE.md:
 *
 *   lines: 150                  more own changed lines than this is significant
 *   new-files: yes              a file the PR adds after the review is significant
 *   stack-sensitive-paths: yes  the detected stacks' `## Sensitive Paths` count
 *   - `**` + `/Payments/**`     more sensitive globs (Sensitive Paths syntax)
 *
 * A missing section, line or invalid value keeps the default; an invalid
 * value or refused glob adds a warning. A fenced example is not configuration.
 *
 * @param {string|null} content - CLAUDE.md text
 * @returns {{lines: number, newFiles: boolean, stackSensitivePaths: boolean, globs: string[], warnings: string[]}}
 */
function parseFinalReviewConfig(content) {
  const config = { lines: DEFAULT_LINES, newFiles: true, stackSensitivePaths: true, globs: [], warnings: [] };
  if (!content || typeof content !== 'string') return config;
  const match = stripFencedCodeBlocks(content).match(SECTION_RE);
  if (!match) return config;
  const body = match[1];

  const lines = body.match(/^lines:[ \t]*(.*)$/m);
  if (lines) {
    if (/^\d+$/.test(lines[1].trim())) config.lines = parseInt(lines[1].trim(), 10);
    else config.warnings.push(`CodeRabbit Final Review: "lines: ${lines[1].trim()}" is not a whole number; using ${DEFAULT_LINES}`);
  }
  for (const [key, field] of [['new-files', 'newFiles'], ['stack-sensitive-paths', 'stackSensitivePaths']]) {
    const m = body.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'));
    if (!m) continue;
    const value = yesNo(m[1]);
    if (value === null) config.warnings.push(`CodeRabbit Final Review: "${key}: ${m[1].trim()}" is not yes or no; using ${config[field] ? 'yes' : 'no'}`);
    else config[field] = value;
  }
  for (const line of body.split('\n')) {
    const m = line.match(/^\s*-\s+.*?`([^`]+)`/);
    if (!m) continue;
    const glob = m[1].trim();
    if (glob && sensitiveGlobToRegExp(glob)) config.globs.push(glob);
    else config.warnings.push(`CodeRabbit Final Review: glob ${JSON.stringify(glob)} is refused (more than two **); skipped`);
  }
  return config;
}

/** The project's CLAUDE.md at the repository root, or null. */
function readClaudeMd(cwd) {
  try {
    const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    return fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
  } catch (_err) {
    return null;
  }
}

/**
 * The sensitive-path globs for a set of changed files: the project's own
 * globs, plus (stack-sensitive-paths: yes) the `## Sensitive Paths` of the
 * stacks detected from those files and the repo, with `security` always in.
 *
 * @param {string} cwd
 * @param {string[]} files
 * @param {{stackSensitivePaths: boolean, globs: string[]}} config
 * @returns {string[]}
 */
function sensitiveGlobs(cwd, files, config) {
  const globs = new Set(config.globs || []);
  if (config.stackSensitivePaths) {
    let repoStacks = [];
    try { repoStacks = detectStacksCached(cwd) || []; } catch (_err) { repoStacks = []; }
    const stacks = [...new Set([...detectStacksFromFiles(files || []), ...repoStacks, 'security'])];
    for (const glob of sensitivePathGlobs(stacks)) globs.add(glob);
  }
  return [...globs];
}

// ═══════════════════════════════════════════════════════════════════
// Own change since the reviewed commit (git)
// ═══════════════════════════════════════════════════════════════════

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch (_err) {
    return null;
  }
}

/** Undo git's C-style quoting of a path ("a/b\tc" with \", \\, \t, \n, octal). */
function unquotePath(text) {
  if (!text.startsWith('"')) return text;
  const bytes = [];
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i];
    if (ch !== '\\') { bytes.push(...Buffer.from(ch, 'utf8')); continue; }
    const next = text[++i];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(text.slice(i, i + 3), 8));
      i += 2;
    } else {
      const map = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
      bytes.push(map[next] != null ? map[next] : next.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path named by a `diff --git a/<p> b/<p>` line (renames are off, so both sides match). */
function pathFromDiffLine(rest) {
  if (rest.startsWith('"')) {
    let end = 1;
    while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1;
    return end < rest.length ? unquotePath(rest.slice(0, end + 1)).replace(/^a\//, '') : null;
  }
  const len = (rest.length - 5) / 2;
  return Number.isInteger(len) && len > 0 ? rest.slice(2, 2 + len) : null;
}

function bump(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

/**
 * Parse a `git diff -U0 --full-index --no-renames` patch into per-file
 * added/removed line multisets. The path comes from the `diff --git` line
 * (a `---`/`+++` name with a space carries a trailing tab). A type change
 * (symlink to file) is a delete entry and an add entry for one path; they
 * are merged.
 *
 * @param {string} text
 * @returns {Map<string, {status: 'added'|'deleted'|'modified', plus: Map<string, number>, minus: Map<string, number>, binary: boolean, postBlob: string|null}>}
 */
function parsePatch(text) {
  const files = new Map();
  let cur = null;
  let inHunk = false;
  const finish = () => {
    if (!cur || !cur.path) return;
    const prev = files.get(cur.path);
    if (prev) {
      for (const [key, n] of cur.plus) prev.plus.set(key, (prev.plus.get(key) || 0) + n);
      for (const [key, n] of cur.minus) prev.minus.set(key, (prev.minus.get(key) || 0) + n);
      prev.binary = prev.binary || cur.binary;
      prev.postBlob = cur.postBlob || prev.postBlob;
      prev.status = 'modified';
    } else {
      files.set(cur.path, cur);
    }
  };
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      finish();
      cur = { path: pathFromDiffLine(line.slice('diff --git '.length)), status: 'modified', plus: new Map(), minus: new Map(), binary: false, postBlob: null };
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (inHunk) {
      if (line.startsWith('+')) bump(cur.plus, line.slice(1));
      else if (line.startsWith('-')) bump(cur.minus, line.slice(1));
      else if (line.startsWith('@@')) inHunk = true;
      continue;
    }
    if (line.startsWith('@@')) inHunk = true;
    else if (line.startsWith('new file mode')) cur.status = 'added';
    else if (line.startsWith('deleted file mode')) cur.status = 'deleted';
    else if (line.startsWith('index ')) {
      const m = line.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/);
      if (m) cur.postBlob = m[1];
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') cur.binary = true;
  }
  finish();
  return files;
}

/** Sum over keys of |a[k] - b[k]| for two line multisets. */
function multisetDistance(a, b) {
  let n = 0;
  for (const key of new Set([...a.keys(), ...b.keys()])) n += Math.abs((a.get(key) || 0) - (b.get(key) || 0));
  return n;
}

const EMPTY_FILE = Object.freeze({ status: null, plus: new Map(), minus: new Map(), binary: false, postBlob: null });

/**
 * Compare the PR's patch at the reviewed commit with its patch at the head.
 *
 * @param {Map} before - parsePatch of the PR at the reviewed commit
 * @param {Map} after - parsePatch of the PR at the head
 * @returns {{ownChangedLines: number, changedFiles: string[], newFiles: string[]}}
 */
function interdiff(before, after) {
  let ownChangedLines = 0;
  const changedFiles = [];
  const newFiles = [];
  for (const p of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.get(p) || EMPTY_FILE;
    const a = after.get(p) || EMPTY_FILE;
    const lines = multisetDistance(b.plus, a.plus) + multisetDistance(b.minus, a.minus);
    const binaryChanged = (a.binary || b.binary) && a.postBlob !== b.postBlob;
    const isNew = a.status === 'added' && b.status !== 'added';
    if (lines > 0 || binaryChanged || isNew) changedFiles.push(p);
    if (isNew) newFiles.push(p);
    ownChangedLines += lines;
  }
  return { ownChangedLines, changedFiles, newFiles };
}

/** The PR's patch at `sha`: its diff from the merge base with `baseRef`. */
function prPatch(cwd, baseRef, sha) {
  const mergeBase = git(cwd, ['merge-base', baseRef, sha]).trim();
  return git(cwd, [
    '-c', 'core.quotePath=false',
    'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', '--full-index',
    '--src-prefix=a/', '--dst-prefix=b/', mergeBase, sha, '--',
  ]);
}

/**
 * The PR's own change between the reviewed commit and the head, main's
 * changes left out (see the file header).
 *
 * @param {string} cwd
 * @param {string} baseRef - e.g. origin/main
 * @param {string} reviewedSha
 * @param {string} headSha
 * @returns {{ownChangedLines: number, changedFiles: string[], newFiles: string[]}}
 */
function ownChangeSince(cwd, baseRef, reviewedSha, headSha) {
  return interdiff(parsePatch(prPatch(cwd, baseRef, reviewedSha)), parsePatch(prPatch(cwd, baseRef, headSha)));
}

// ═══════════════════════════════════════════════════════════════════
// Decision
// ═══════════════════════════════════════════════════════════════════

/**
 * Is the own change significant enough for one last full review?
 *
 * @param {{ownChangedLines: number, changedFiles: string[], newFiles: string[]}} change
 * @param {{lines: number, newFiles: boolean}} config
 * @param {string[]} globs - sensitive-path globs
 * @returns {{significant: boolean, reason: string, sensitiveHits: string[]}}
 */
function decide(change, config, globs) {
  const sensitiveHits = (change.changedFiles || []).filter((f) => matchesSensitivePath(f, globs));
  const n = change.ownChangedLines;
  const reasons = [];
  if (n > config.lines) reasons.push(`${plural(n, 'own line')} changed since the last review (more than ${config.lines})`);
  if (config.newFiles && change.newFiles.length > 0) reasons.push(`${change.newFiles.length === 1 ? 'new file' : 'new files'}: ${listOf(change.newFiles)}`);
  if (sensitiveHits.length > 0) reasons.push(`${sensitiveHits.length === 1 ? 'sensitive path' : 'sensitive paths'}: ${listOf(sensitiveHits)}`);
  if (reasons.length > 0) return { significant: true, reason: reasons.join('; '), sensitiveHits };
  const parts = [`small change: ${plural(n, 'own line')} in ${plural(change.changedFiles.length, 'file')} since the last review (limit ${config.lines})`];
  if (config.newFiles) parts.push('no new file');
  parts.push('no sensitive path');
  return { significant: false, reason: parts.join(', '), sensitiveHits };
}

// ═══════════════════════════════════════════════════════════════════
// Did the requested full review happen?
// ═══════════════════════════════════════════════════════════════════

/**
 * CodeRabbit notices that mean a requested review did not run. The phrase must
 * open a line (after quote, heading, bold or warning marks), the way CodeRabbit
 * writes its notices: the walkthrough describes the PR and may say "rate limit"
 * mid-sentence.
 */
const NOTICE_RE = /^[ \t]*(?:>[ \t]*)*(?:#+[ \t]*)?(?:\*\*)?(?:\u26a0\ufe0f?[ \t]*)?(rate limit exceeded|review rate limited|review limit reached|action not completed)/im;
/** How long a requested full review may take before the round counts as not performed. */
const REVIEW_WAIT_MS = 30 * 60 * 1000;
/** How much text after a notice's first line can hold its reset time. */
const NOTICE_SPAN = 600;

/**
 * The notice a comment or status carries, or null: the text from its phrase
 * on, where the reset time ("wait N minutes", an ISO time) is stated.
 * @param {string} body
 * @returns {string|null}
 */
function findNotice(body) {
  const text = String(body || '');
  const m = NOTICE_RE.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length - m[1].length;
  return text.slice(start, start + NOTICE_SPAN);
}

/** The first line of a notice, without trailing punctuation or markdown. */
function noticeHeadline(notice) {
  return notice.split('\n')[0].replace(/[\s.*:—-]+$/, '').slice(0, 160);
}

/**
 * Whether the full review requested at `since` happened on the head commit.
 * Done: a CodeRabbit review on the head submitted at or after `since`, or a
 * summary comment edited since then whose "reviewed" coverage marker names
 * the head (summaryCoveredCommit). Not done
 * and a CodeRabbit limit notice since then, in a comment or in the
 * description of its status or check on the head (a green "Review rate
 * limited" status has no comment at all): blocked, with the action of the
 * shared re-trigger decision (wait / retrigger / handoff / capped). Not done
 * and no notice: pending, or expired once 30 minutes have passed since `since`.
 *
 * @param {object} o
 * @param {string} o.headSha
 * @param {string} o.since - ISO time the full review was requested
 * @param {object[]} [o.reviews]
 * @param {object[]} [o.comments] - {login, body, created_at, updated_at}
 * @param {object[]} [o.statuses] - CodeRabbit status/check on the head as {description, updated_at}
 * @param {number} [o.retriggerCount]
 * @param {Date} [o.now]
 * @returns {{done: boolean, via: 'review'|'summary'|null, blocked: string|null, resetsAt: string|null, action: string, waitSeconds?: number}}
 */
function finalReviewState({ headSha, since, reviews = [], comments = [], statuses = [], retriggerCount = 0, now = new Date() }) {
  const sinceMs = timeOf(since);
  const fromCoderabbit = (c) => c && isCoderabbit(c.login || (c.user && c.user.login));
  const reviewed = (reviews || []).some((r) => r && isCoderabbit(r.author && r.author.login)
    && sameCommit(r.commit && r.commit.oid, headSha) && timeOf(r.submittedAt) >= sinceMs);
  if (reviewed) return { done: true, via: 'review', blocked: null, resetsAt: null, action: 'none' };

  const recent = (comments || []).filter((c) => fromCoderabbit(c) && timeOf(c.updated_at || c.created_at) >= sinceMs);
  if (recent.some((c) => sameCommit(summaryCoveredCommit(c.body), headSha))) {
    return { done: true, via: 'summary', blocked: null, resetsAt: null, action: 'none' };
  }

  const sources = [
    ...recent.map((c) => ({ text: c.body, at: timeOf(c.updated_at || c.created_at) })),
    ...(statuses || []).map((st) => ({ text: st && st.description, at: timeOf(st && st.updated_at) })).filter((st) => st.at >= sinceMs),
  ];
  let latest = null;
  for (const source of sources) {
    const notice = findNotice(source.text);
    if (notice && (!latest || source.at >= latest.at)) latest = { notice, at: source.at };
  }
  if (!latest) {
    const expired = sinceMs > 0 && now.getTime() - sinceMs > REVIEW_WAIT_MS;
    return { done: false, via: null, blocked: null, resetsAt: null, action: expired ? 'expired' : 'pending' };
  }

  const resetsAt = parseResetTime(latest.notice, new Date(latest.at || now.getTime()));
  const decision = shouldReTrigger({ rateLimited: true, resetsAt }, now, {
    currentDeadlineSeconds: 0,
    retriggerCount,
    maxRetriggers: DEFAULT_MAX_RETRIGGERS,
  });
  const out = { done: false, via: null, blocked: noticeHeadline(latest.notice), resetsAt, action: decision.action };
  if (decision.action === 'wait') out.waitSeconds = decision.extendedDeadlineSeconds;
  return out;
}

// ═══════════════════════════════════════════════════════════════════
// gh wrappers
// ═══════════════════════════════════════════════════════════════════

function ghText(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
}

const jsonLines = (out) => String(out || '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

function readPr(pr, gh) {
  const view = JSON.parse(gh(['pr', 'view', String(pr), '--json', 'headRefOid,baseRefName,reviews']));
  const comments = jsonLines(gh([
    'api', `repos/{owner}/{repo}/issues/${pr}/comments?per_page=100`, '--paginate',
    '--jq', '.[] | select(.user.login | test("coderabbit"; "i")) | {login: .user.login, body, created_at, updated_at}',
  ]));
  return { view, comments };
}

/** CodeRabbit's commit statuses and check runs on a commit, as {description, updated_at}. */
function readCoderabbitStatuses(sha, gh) {
  const statuses = jsonLines(gh([
    'api', `repos/{owner}/{repo}/commits/${sha}/statuses?per_page=100`, '--paginate',
    '--jq', '.[] | select(.context | test("coderabbit"; "i")) | {description, updated_at}',
  ]));
  const checks = jsonLines(gh([
    'api', `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`, '--paginate',
    '--jq', '.check_runs[] | select(.name | test("coderabbit"; "i")) | {description: (.output.title // .output.summary), updated_at: (.completed_at // .started_at)}',
  ]));
  return [...statuses, ...checks];
}

/** The full SHA of `sha` once it is a local commit, fetching it from origin if needed; null when unavailable. */
function ensureCommit(cwd, sha) {
  const local = () => tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  let full = local();
  if (!full) {
    tryGit(cwd, ['fetch', '--quiet', 'origin', sha]);
    full = local();
  }
  return full ? full.trim() : null;
}

/**
 * The whole decision for a PR.
 *
 * @param {number} pr
 * @param {{cwd?: string, gh?: (args: string[]) => string}} [opts]
 * @returns {object} see the file header
 */
function check(pr, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const gh = opts.gh || ghText;
  const { view, comments } = readPr(pr, gh);
  const config = parseFinalReviewConfig(readClaudeMd(cwd));
  const result = {
    lastReviewedSha: null,
    headSha: view.headRefOid || null,
    ownChangedLines: 0,
    changedFiles: [],
    newFiles: [],
    sensitiveHits: [],
    significant: false,
    reason: '',
    warnings: [...config.warnings],
  };
  const last = lastReviewedCommit({ reviews: view.reviews, comments });
  if (!last) {
    if (comments.length > 0) {
      result.significant = true;
      result.reason = 'CodeRabbit commented on this PR but never finished a review; a full review is the safe side';
    } else {
      result.reason = 'no CodeRabbit review or comment on this PR (is CodeRabbit installed?), so there is nothing to compare against';
    }
    return result;
  }
  result.lastReviewedSha = last.sha;

  const base = view.baseRefName || 'main';
  if (tryGit(cwd, ['fetch', '--quiet', 'origin', base]) === null) {
    result.warnings.push(`could not fetch origin/${base}; comparing against the local origin/${base}`);
  }
  const head = result.headSha && ensureCommit(cwd, result.headSha);
  if (!head) throw new Error(`head commit ${short(result.headSha) || '(none)'} is not available locally or on origin`);
  result.headSha = head;

  const reviewed = ensureCommit(cwd, last.sha);
  if (!reviewed) {
    result.significant = true;
    result.reason = `the last reviewed commit ${short(last.sha)} is not available (history rewritten?); a full review is the safe side`;
    return result;
  }
  result.lastReviewedSha = reviewed;
  if (sameCommit(reviewed, head)) {
    result.reason = 'CodeRabbit reviewed the head commit';
    return result;
  }

  const change = ownChangeSince(cwd, `origin/${base}`, reviewed, head);
  const decision = decide(change, config, sensitiveGlobs(cwd, change.changedFiles, config));
  return {
    ...result,
    ownChangedLines: change.ownChangedLines,
    changedFiles: change.changedFiles,
    newFiles: change.newFiles,
    sensitiveHits: decision.sensitiveHits,
    significant: decision.significant,
    reason: decision.reason,
  };
}

/**
 * Whether the full review requested at `since` happened on the PR's head.
 *
 * @param {number} pr
 * @param {{since: string, retriggerCount?: number, gh?: Function, now?: Date}} opts
 * @returns {object} see the file header
 */
function reviewed(pr, opts) {
  const gh = opts.gh || ghText;
  const { view, comments } = readPr(pr, gh);
  if (!/^[0-9a-f]{40}$/i.test(view.headRefOid || '')) throw new Error(`invalid head SHA: ${JSON.stringify(view.headRefOid)}`);
  const state = finalReviewState({
    headSha: view.headRefOid,
    since: opts.since,
    reviews: view.reviews,
    comments,
    statuses: readCoderabbitStatuses(view.headRefOid, gh),
    retriggerCount: opts.retriggerCount || 0,
    now: opts.now || new Date(),
  });
  return { headSha: view.headRefOid || null, since: opts.since, ...state };
}

// ═══════════════════════════════════════════════════════════════════
// CLI
// ═══════════════════════════════════════════════════════════════════

/**
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {{command: 'check'|'reviewed', pr: number, since: string|null, retriggerCount: number}}
 */
function parseArgs(argv) {
  const out = { command: argv[0], pr: NaN, since: null, retriggerCount: 0 };
  if (!['check', 'reviewed'].includes(out.command)) throw new Error('command must be check or reviewed');
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--since') out.since = argv[++i];
    else if (a === '--retrigger-count') out.retriggerCount = Number(argv[++i]);
    else if (!a.startsWith('--') && Number.isNaN(out.pr) && /^#?\d+$/.test(a)) out.pr = parseInt(a.replace(/^#/, ''), 10);
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!Number.isInteger(out.pr) || out.pr <= 0) throw new Error('missing or invalid <pr>');
  if (out.command === 'reviewed' && !timeOf(out.since)) throw new Error('reviewed needs --since <ISO time>');
  if (!Number.isInteger(out.retriggerCount) || out.retriggerCount < 0) throw new Error('--retrigger-count must be a non-negative integer');
  return out;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`coderabbit-final-review: ${err.message}\nUsage: node lib/coderabbit-final-review.js check <pr>\n       node lib/coderabbit-final-review.js reviewed <pr> --since <iso> [--retrigger-count N]\n`);
    process.exit(EXIT_USAGE);
  }
  try {
    const result = args.command === 'check'
      ? check(args.pr)
      : reviewed(args.pr, { since: args.since, retriggerCount: args.retriggerCount });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(EXIT.OK);
  } catch (err) {
    process.stderr.write(`coderabbit-final-review: unavailable: ${String((err && err.message) || err).replace(/\s+/g, ' ').trim()}\n`);
    process.exit(EXIT.UNAVAILABLE);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  EXIT,
  EXIT_USAGE,
  DEFAULT_LINES,
  summaryReviewedCommit,
  lastReviewedCommit,
  parseFinalReviewConfig,
  sensitiveGlobs,
  parsePatch,
  interdiff,
  ownChangeSince,
  decide,
  finalReviewState,
  check,
  reviewed,
  parseArgs,
};
