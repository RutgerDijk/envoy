#!/usr/bin/env node
/**
 * PR status snapshot engine.
 *
 * Produces one schema-stable JSON snapshot of a PR's status: CI, CodeRabbit
 * (check state, unresolved review threads via GraphQL, rate-limit), reviewers, idle.
 * Parsing/counting is pure and unit-tested; gh/GraphQL fetch lives in thin
 * wrappers kept out of the tests.
 */

const { execFileSync } = require('child_process');

// ═══════════════════════════════════════════════════════════════════
// Pure functions (unit-tested with fixtures — no network)
// ═══════════════════════════════════════════════════════════════════

/**
 * Parse a CodeRabbit "rate limit exceeded" comment body.
 *
 * Detects the rate-limit marker, then resolves the reset time from either an
 * absolute ISO timestamp in the body or a relative "N minutes [and M seconds]"
 * phrase measured from `now`.
 *
 * @param {string} body - Comment body text
 * @param {Date} [now] - Reference time for relative resets (defaults to current time)
 * @returns {{ rateLimited: boolean, resetsAt: string|null }} ISO reset time or null
 */
function parseRateLimit(body, now = new Date()) {
  if (!body || !/rate limit exceeded/i.test(body)) {
    return { rateLimited: false, resetsAt: null };
  }
  return { rateLimited: true, resetsAt: parseResetTime(body, now) };
}

/**
 * The reset time a CodeRabbit limit notice states: an absolute ISO timestamp
 * in the body, else a relative "N minutes [and M seconds]" measured from `now`.
 *
 * @param {string} body - Notice text
 * @param {Date} [now] - Reference time for a relative reset
 * @returns {string|null} ISO reset time, or null when the body states none
 */
function parseResetTime(body, now = new Date()) {
  const text = String(body || '');
  // Absolute ISO timestamp takes precedence when present.
  const isoMatch = text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/);
  if (isoMatch) {
    const parsed = new Date(isoMatch[0]);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }

  // Relative "N minutes [and M seconds]".
  const relMatch = text.match(/(\d+)\s*minutes?(?:\s*and\s*(\d+)\s*seconds?)?/i);
  if (relMatch) {
    const minutes = parseInt(relMatch[1], 10);
    const seconds = relMatch[2] ? parseInt(relMatch[2], 10) : 0;
    return new Date(now.getTime() + (minutes * 60 + seconds) * 1000).toISOString();
  }

  return null;
}

/**
 * Count unresolved CodeRabbit review threads from a GraphQL reviewThreads payload.
 *
 * A thread counts when its first comment's author login contains "coderabbit"
 * (case-insensitive) AND the thread is not resolved. This is the #25 fix — REST
 * comment counts miss CodeRabbit inline threads, so the count MUST come from
 * GraphQL reviewThreads.
 *
 * @param {{nodes: object[]}|object[]} payload - reviewThreads object or its nodes array
 * @returns {number} Count of unresolved CodeRabbit threads
 */
function countUnresolvedThreads(payload) {
  if (!payload) return 0;
  const nodes = Array.isArray(payload) ? payload : payload.nodes;
  if (!Array.isArray(nodes)) return 0;

  return nodes.filter((threadNode) => {
    if (!threadNode || threadNode.isResolved !== false) return false;
    const comments = threadNode.comments && threadNode.comments.nodes;
    if (!Array.isArray(comments) || comments.length === 0) return false;
    const login = comments[0].author && comments[0].author.login;
    return typeof login === 'string' && login.toLowerCase().includes('coderabbit');
  }).length;
}

/**
 * Count unresolved review threads from all authors in a GraphQL reviewThreads payload.
 *
 * A thread counts when it is not resolved (`isResolved === false`), regardless of
 * author. Mirrors `countUnresolvedThreads` in accepting either the reviewThreads
 * object or a bare nodes array.
 *
 * @param {{nodes: object[]}|object[]} payload - reviewThreads object or its nodes array
 * @returns {number} Count of unresolved threads across all authors
 */
function countUnresolvedTotal(payload) {
  if (!payload) return 0;
  const nodes = Array.isArray(payload) ? payload : payload.nodes;
  if (!Array.isArray(nodes)) return 0;

  return nodes.filter((threadNode) => threadNode && threadNode.isResolved === false).length;
}

/** GitHub's Copilot code-review bot. Other Copilot actors (the coding agent) are not reviewers. */
const COPILOT_REVIEWER_LOGIN = 'copilot-pull-request-reviewer';

function isCopilotReviewer(login) {
  return typeof login === 'string' && login.toLowerCase().replace(/\[bot\]$/, '') === COPILOT_REVIEWER_LOGIN;
}

/**
 * A pending review request for Copilot. Exact logins only: a Team named
 * "Copilot ..." or a user like "copilotdev" is not Copilot. A Bot request with
 * no login (a gh build that does not select Bot.login) counts as Copilot:
 * waiting out a deadline is safer than settling "not requested" and missing
 * its findings.
 */
function isCopilotRequest(r) {
  if (!r) return false;
  if (typeof r.login === 'string' && r.login !== '') {
    return isCopilotReviewer(r.login) || r.login.toLowerCase() === 'copilot';
  }
  return r.__typename === 'Bot';
}

/**
 * Count unresolved Copilot code-review threads (first comment by the Copilot
 * reviewer bot). Same payload shapes as `countUnresolvedThreads`.
 *
 * @param {{nodes: object[]}|object[]} payload - reviewThreads object or its nodes array
 * @returns {number}
 */
function countUnresolvedCopilotThreads(payload) {
  if (!payload) return 0;
  const nodes = Array.isArray(payload) ? payload : payload.nodes;
  if (!Array.isArray(nodes)) return 0;
  return nodes.filter((threadNode) => {
    if (!threadNode || threadNode.isResolved !== false) return false;
    const comments = threadNode.comments && threadNode.comments.nodes;
    if (!Array.isArray(comments) || comments.length === 0) return false;
    return isCopilotReviewer(comments[0].author && comments[0].author.login);
  }).length;
}

/**
 * Copilot review state from a `gh pr view --json headRefOid,reviews,reviewRequests`
 * payload. Copilot has no check run: a pending review request says a review is
 * coming, and a review on the head commit says it is done. A review whose body
 * says "Copilot was unable to review" (for example, quota) is done but unavailable.
 *
 * @param {{headRefOid?: string, reviews?: object[], reviewRequests?: object[]}} view
 * @returns {{requested: boolean, reviewedHead: boolean, unavailable: boolean}}
 */
function copilotReviewState(view) {
  const v = view || {};
  const requested = (v.reviewRequests || []).some(isCopilotRequest);
  const onHead = v.headRefOid
    ? (v.reviews || []).filter((r) => r && isCopilotReviewer(r.author && r.author.login) && r.commit && r.commit.oid === v.headRefOid)
    : [];
  const reviewedHead = onHead.length > 0;
  const last = onHead[onHead.length - 1];
  const unavailable = reviewedHead && /^\s*Copilot was unable to review/i.test((last && last.body) || '');
  return { requested, reviewedHead, unavailable };
}

/**
 * Whole minutes elapsed between `lastActivityAt` and `now`.
 *
 * @param {string|null} lastActivityAt - ISO timestamp of last PR activity
 * @param {Date} now - Reference time
 * @returns {number|null} Idle minutes, or null when lastActivityAt is absent/invalid
 */
function idleMinutesSince(lastActivityAt, now) {
  if (!lastActivityAt) return null;
  const then = new Date(lastActivityAt);
  if (Number.isNaN(then.getTime())) return null;
  return Math.floor((now.getTime() - then.getTime()) / 60000);
}

/**
 * Reference time for a relative rate-limit cooldown: the comment's last edit
 * time (CodeRabbit edits its summary comment in place) when valid, else now. Anchoring on now would make an old comment look active forever.
 * @param {string|null|undefined} commentAt
 * @param {Date} now
 * @returns {Date}
 */
function rateLimitAnchor(commentAt, now) {
  const d = commentAt ? new Date(commentAt) : null;
  return d && !Number.isNaN(d.getTime()) ? d : now;
}

/**
 * True when CodeRabbit submitted a PR review on the given head commit.
 * @param {object[]|undefined} reviews - gh pr view reviews (with commit.oid)
 * @param {string|null|undefined} headOid
 * @returns {boolean}
 */
function coderabbitReviewedCommit(reviews, headOid) {
  if (!headOid) return false;
  return (reviews || []).some((r) => {
    const login = (r && r.author && r.author.login) || '';
    return login.toLowerCase().includes('coderabbit') && r.commit && r.commit.oid === headOid;
  });
}

/**
 * The snapshot's rateLimit block. A comment is stale once CodeRabbit reviewed
 * the head commit: it no longer describes this PR, so it is not rate limited.
 * @returns {{rateLimited: boolean, resetsAt: string|null, stale: boolean}}
 */
function rateLimitState(raw, now) {
  const parsed = parseRateLimit(raw.rateLimitCommentBody, rateLimitAnchor(raw.rateLimitCommentAt, now));
  if (parsed.rateLimited && raw.coderabbitReviewedHead === true) {
    return { rateLimited: false, resetsAt: null, stale: true };
  }
  return { ...parsed, stale: false };
}

/** True for a check or status name that belongs to CodeRabbit. */
const isCoderabbitName = (name) => /coderabbit/i.test(String(name || ''));

/** CodeRabbit commit-status states that mean the run finished. */
const CODERABBIT_STATUS_FINISHED = new Set(['SUCCESS', 'FAILURE', 'ERROR']);
/** CodeRabbit check-run states that mean the run finished. */
const CODERABBIT_CHECK_FINISHED = new Set([
  'SUCCESS', 'FAILURE', 'COMPLETED', 'NEUTRAL', 'SKIPPED', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE',
]);
/** Finished check-run states that also count as passed. */
const CODERABBIT_CHECK_PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/**
 * Whether CodeRabbit's run on the head commit finished (no point waiting
 * longer) and whether it passed. CodeRabbit reports through a commit status,
 * a check run, or both; a status, when present, governs.
 * @param {{statusState?: string|null, checkState?: string|null}} cr
 * @returns {{source: 'status'|'check'|null, state: string, finished: boolean, passed: boolean}}
 */
function coderabbitRunState(cr) {
  const c = cr || {};
  if (c.statusState != null) {
    const state = String(c.statusState).toUpperCase();
    return { source: 'status', state, finished: CODERABBIT_STATUS_FINISHED.has(state), passed: state === 'SUCCESS' };
  }
  if (c.checkState != null) {
    const state = String(c.checkState).toUpperCase();
    return { source: 'check', state, finished: CODERABBIT_CHECK_FINISHED.has(state), passed: CODERABBIT_CHECK_PASSED.has(state) };
  }
  return { source: null, state: '', finished: false, passed: false };
}

/**
 * Assemble the schema-stable PR status snapshot from already-fetched raw inputs.
 *
 * @param {object} raw - Fetched inputs
 * @param {number} raw.pr - PR number
 * @param {{state: string, checks: object[], fullSuiteSkipped?: boolean, fullSuiteOwed?: boolean, pinned?: boolean}} raw.ci - CI rollup state, checks, raw FULL SUITE NOT RUN marker (fullSuiteSkipped) and the derived "fast run green, full run owed" signal (fullSuiteOwed) and whether the read was SHA-pinned (pinned; missing = false, fail closed); all set by getSnapshot via deriveCi
 * @param {string} raw.coderabbitCheckState - CodeRabbit check run state
 * @param {string|null} [raw.coderabbitStatusState] - CodeRabbit commit status state (latest per context); null when no such status exists on the head SHA
 * @param {{nodes: object[]}|object[]} raw.reviewThreads - GraphQL reviewThreads payload
 * @param {string|null} raw.rateLimitCommentBody - CodeRabbit rate-limit comment body, if any
 * @param {string|null} [raw.rateLimitCommentAt] - ISO last-edit time of that comment; anchors a relative "N minutes" cooldown (falls back to now)
 * @param {boolean} [raw.coderabbitReviewedHead] - CodeRabbit reviewed the head commit. A rate-limit comment is then stale: the snapshot reports rateLimited=false (stale=true), so every consumer (pr-poll, full-ci, babysit) sees the same answer. CodeRabbit marks its check SUCCESS while rate limited, so the check state cannot tell
 * @param {{requested: boolean, reviewedHead: boolean, unavailable: boolean}} [raw.copilot] - Copilot review state (copilotReviewState); missing = not requested, not reviewed
 * @param {object[]} raw.reviewers - Reviewer review states
 * @param {string|null} raw.lastActivityAt - ISO timestamp of last activity
 * @param {Date} [raw.now] - Reference time (defaults to current time)
 * @returns {object} Snapshot with { pr, ci, coderabbit, copilot, threads, reviewers, idle }
 */
function buildSnapshot(raw) {
  const now = raw.now || new Date();
  return {
    pr: raw.pr,
    ci: {
      state: raw.ci ? raw.ci.state : null,
      checks: (raw.ci && raw.ci.checks) || [],
      fullSuiteSkipped: !!(raw.ci && raw.ci.fullSuiteSkipped),
      fullSuiteOwed: !!(raw.ci && raw.ci.fullSuiteOwed),
      // Fail closed: only an explicit pinned:true (from deriveCi) marks a SHA-pinned read.
      pinned: !!(raw.ci && raw.ci.pinned === true),
    },
    coderabbit: {
      checkState: raw.coderabbitCheckState || null,
      statusState: raw.coderabbitStatusState || null,
      unresolvedThreads: countUnresolvedThreads(raw.reviewThreads),
      reviewedHead: raw.coderabbitReviewedHead === true,
      rateLimit: rateLimitState(raw, now),
    },
    copilot: {
      requested: !!(raw.copilot && raw.copilot.requested === true),
      reviewedHead: !!(raw.copilot && raw.copilot.reviewedHead === true),
      unavailable: !!(raw.copilot && raw.copilot.unavailable === true),
      unresolvedThreads: countUnresolvedCopilotThreads(raw.reviewThreads),
    },
    threads: {
      unresolved: countUnresolvedTotal(raw.reviewThreads),
    },
    reviewers: raw.reviewers || [],
    idle: {
      lastActivityAt: raw.lastActivityAt || null,
      idleMinutes: idleMinutesSince(raw.lastActivityAt, now),
    },
  };
}

/** True when a rollup/API node is a commit status (context + state) rather than a check run. */
function isStatusNode(n) {
  return n.__typename === 'StatusContext' || (!n.__typename && !n.name && !!n.context);
}

/** Latest of a node's completed/started/created timestamps as epoch ms (gh camelCase and API snake_case); 0 when none parse. */
function nodeTime(n) {
  let best = 0;
  for (const v of [n.completedAt, n.completed_at, n.startedAt, n.started_at, n.updatedAt, n.updated_at, n.createdAt, n.created_at]) {
    const t = v ? Date.parse(v) : NaN;
    if (!Number.isNaN(t) && t > best) best = t;
  }
  return best;
}

/**
 * Keep one node per (kind, case-sensitive name/context, app slug or workflow name):
 * the one with the latest timestamp, so only true reruns of the same check collapse. Ties (including no timestamps) go to the later array entry.
 * @param {object[]} nodes
 * @returns {object[]} Deduped nodes in first-seen order
 */
function dedupeLatest(nodes) {
  const byKey = new Map();
  for (const n of nodes) {
    const origin = (n.app && n.app.slug) || n.workflowName || '';
    const key = JSON.stringify([isStatusNode(n) ? 's' : 'c', String(n.name || n.context || 'unknown'), origin]);
    const prev = byKey.get(key);
    if (!prev || nodeTime(n) >= nodeTime(prev)) byKey.set(key, n);
  }
  return [...byKey.values()];
}

/** Check/status states that mean a check has not finished yet ('' = no state reported). */
const PENDING_CHECK_STATES = new Set(['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED', '']);
/** Check/status states that make the CI rollup FAILURE. */
const FAILED_CHECK_STATES = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);

/**
 * Derive CI state and per-check list from check-run / commit-status nodes, pull out
 * CodeRabbit's check-run and commit-status states separately, and collect candidate
 * CI-gate checks. Nodes are first deduped by (name, app/workflow) keeping the latest
 * completed_at/started_at, so a stale failed rerun never outlives a newer run.
 * A gate check is one named ENVOY_CI_GATE_CHECK (default 'ci-gate', case-insensitive)
 * whose state is FAILURE/ERROR/TIMED_OUT and whose detailsUrl yields a check-run id
 * (/job/<id>). The FULL SUITE NOT RUN marker lives in those checks' annotations, so
 * detection is done by detectFullSuiteSkipped. This function stays pure (no I/O).
 * `onlyGateFailing` is true iff every failed/pending item is such a gate check and no
 * commit status is non-success (precondition for fullSuiteOwed, see deriveCi).
 * @param {object[]} rollup - statusCheckRollup nodes from gh pr view, or normalizePinnedNodes output
 * @returns {{ci: {state: string, checks: object[]}, coderabbitCheckState: string|null, coderabbitStatusState: string|null, onlyGateFailing: boolean, gateChecks: {name: string, state: string, checkRunId: string}[]}}
 */
function summarizeChecks(rollup) {
  const nodes = dedupeLatest(rollup || []);
  const checks = nodes.map((n) => ({
    name: n.name || n.context || 'unknown',
    state: n.conclusion || n.state || n.status || null,
  }));
  let state = 'SUCCESS';
  for (const c of checks) {
    const s = (c.state || '').toUpperCase();
    if (FAILED_CHECK_STATES.has(s)) {
      state = 'FAILURE';
      break;
    }
    if (PENDING_CHECK_STATES.has(s)) {
      state = 'PENDING';
    }
  }
  if (checks.length === 0) state = 'NONE';

  const isCr = (i) => isCoderabbitName(checks[i].name);
  const crCheckIdx = nodes.findIndex((n, i) => !isStatusNode(n) && isCr(i));
  const crStatusIdx = nodes.findIndex((n, i) => isStatusNode(n) && isCr(i));
  const gateName = (process.env.ENVOY_CI_GATE_CHECK || 'ci-gate').toLowerCase();
  const gateChecks = [];
  let onlyGateFailing = true;
  nodes.forEach((n, i) => {
    const c = checks[i];
    const s = (c.state || '').toUpperCase();
    const isGateFailure = !isStatusNode(n) && c.name.toLowerCase() === gateName && /^(FAILURE|ERROR|TIMED_OUT)$/.test(s);
    const m = isGateFailure ? /\/job\/(\d+)/.exec(n.detailsUrl || n.details_url || '') : null;
    if (m) gateChecks.push({ name: c.name, state: c.state, checkRunId: m[1] });
    if (isStatusNode(n)) {
      if (s !== 'SUCCESS') onlyGateFailing = false;
    } else if (!m && !/^(SUCCESS|NEUTRAL|SKIPPED)$/.test(s)) {
      onlyGateFailing = false;
    }
  });
  return {
    ci: { state, checks },
    coderabbitCheckState: crCheckIdx >= 0 ? checks[crCheckIdx].state : null,
    coderabbitStatusState: crStatusIdx >= 0 ? checks[crStatusIdx].state : null,
    onlyGateFailing,
    gateChecks,
  };
}

/**
 * Merge API check runs and a combined commit status into the node shape
 * summarizeChecks understands. Statuses are tagged StatusContext so they are
 * never confused with check runs of the same name.
 * @param {object[]} checkRuns - check_runs from commits/<sha>/check-runs?filter=latest
 * @param {{statuses?: object[]}} combined - Response of commits/<sha>/status
 * @returns {object[]}
 */
function normalizePinnedNodes(checkRuns, combined) {
  const runs = (checkRuns || []).map((r) => ({ ...r, __typename: 'CheckRun' }));
  const statuses = ((combined && combined.statuses) || []).map((st) => ({
    __typename: 'StatusContext',
    context: st.context,
    state: st.state,
    created_at: st.updated_at || st.created_at,
  }));
  return [...runs, ...statuses];
}

/**
 * Read the checks and commit statuses of one head SHA (and only that SHA):
 * latest check run per name plus the combined status (latest per context).
 * Throws on an invalid SHA or any fetch error — callers must fail closed.
 * @param {{owner: string, repo: string}} repo
 * @param {string} sha - 40-hex head commit SHA
 * @param {{fetchCheckRuns?: Function, fetchStatus?: Function}} [fetchers] - Injectable (repo, sha) readers
 * @returns {object[]} Nodes for summarizeChecks
 */
function readPinnedChecks(repo, sha, fetchers = {}) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`invalid head SHA: ${JSON.stringify(sha)}`);
  }
  const fetchCheckRuns = fetchers.fetchCheckRuns || fetchCheckRunsForSha;
  const fetchStatus = fetchers.fetchStatus || fetchCombinedStatus;
  const checkRuns = fetchCheckRuns(repo, sha);
  const combined = fetchStatus(repo, sha);
  const listed = combined && Array.isArray(combined.statuses) ? combined.statuses.length : 0;
  if (!combined || !Number.isFinite(combined.total_count)) {
    throw new Error('combined status missing total_count; cannot rule out truncation');
  }
  if (combined.total_count !== listed) {
    throw new Error(`combined status truncated: total_count ${combined.total_count} != ${listed} statuses returned`);
  }
  return normalizePinnedNodes(checkRuns, combined);
}

/**
 * Assemble the ci block: raw marker detection plus the derived fullSuiteOwed.
 * fullSuiteOwed = fullSuiteSkipped && only ci-gate failures remain && no non-success
 * commit status && the read was SHA-pinned (pinned !== false; fail closed otherwise).
 * @param {{ci: {state: string, checks: object[]}, gateChecks: object[], onlyGateFailing: boolean}} summary - From summarizeChecks
 * @param {(checkRunId: string) => object[]} fetchAnnotations - Injectable annotation fetcher
 * @param {{pinned?: boolean}} [opts] - pinned:false marks a fallback read (not SHA-pinned)
 * @returns {{state: string, checks: object[], fullSuiteSkipped: boolean, fullSuiteOwed: boolean, pinned: boolean}}
 */
function deriveCi(summary, fetchAnnotations, opts = {}) {
  const pinned = opts.pinned !== false;
  const fullSuiteSkipped = detectFullSuiteSkipped(summary.gateChecks, fetchAnnotations);
  return {
    ...summary.ci,
    fullSuiteSkipped,
    fullSuiteOwed: pinned && fullSuiteSkipped && summary.onlyGateFailing === true,
    pinned,
  };
}

/**
 * True iff any failed gate check carries a FULL SUITE NOT RUN annotation
 * (in message or title). Never throws: a fetch error for a gate counts as no match.
 * @param {{checkRunId: string}[]} gateChecks - From summarizeChecks
 * @param {(checkRunId: string) => {message?: string, title?: string}[]} fetchAnnotations - Injectable annotation fetcher
 * @returns {boolean}
 */
function detectFullSuiteSkipped(gateChecks, fetchAnnotations) {
  for (const g of gateChecks || []) {
    try {
      const anns = fetchAnnotations(g.checkRunId) || [];
      if (anns.some((a) => a && /FULL SUITE NOT RUN/i.test(`${a.message || ''}\n${a.title || ''}`))) return true;
    } catch (_) {
      // gh failure: treat as no marker
    }
  }
  return false;
}

/**
 * Build the default annotation fetcher for a repo, using gh api (arg-array, no shell).
 * @param {{owner: string, repo: string}} repo
 * @returns {(checkRunId: string) => object[]}
 */
function makeGhAnnotationFetcher(repo) {
  return (checkRunId) => {
    const out = execFileSync(
      'gh',
      ['api', `repos/${repo.owner}/${repo.repo}/check-runs/${checkRunId}/annotations`, '--paginate', '--jq', '.[]'],
      { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
    );
    return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  };
}

// ═══════════════════════════════════════════════════════════════════
// Thin gh/GraphQL wrappers (NOT unit-tested — live network)
// ═══════════════════════════════════════════════════════════════════

/**
 * Run gh and return parsed JSON stdout.
 * @param {string[]} args - Arguments passed to gh
 * @returns {any} Parsed JSON
 */
function ghJson(args) {
  const out = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  return JSON.parse(out);
}

/**
 * Resolve the current repository's owner and name via gh.
 * @returns {{owner: string, repo: string}}
 */
function currentRepo() {
  const data = ghJson(['repo', 'view', '--json', 'owner,name']);
  return { owner: data.owner.login, repo: data.name };
}

/**
 * Fetch the latest check run per name for a head SHA (filter=latest), paginated.
 * @param {{owner: string, repo: string}} repo
 * @param {string} sha - Validated 40-hex SHA
 * @returns {object[]} check_runs
 */
function fetchCheckRunsForSha(repo, sha) {
  const out = execFileSync(
    'gh',
    ['api', `repos/${repo.owner}/${repo.repo}/commits/${sha}/check-runs?filter=latest&per_page=100`, '--paginate', '--jq', '.check_runs[]'],
    { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
  );
  return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/**
 * Fetch the combined commit status for a head SHA (latest status per context).
 * @param {{owner: string, repo: string}} repo
 * @param {string} sha - Validated 40-hex SHA
 * @returns {{state: string, statuses: object[]}}
 */
function fetchCombinedStatus(repo, sha) {
  return ghJson(['api', `repos/${repo.owner}/${repo.repo}/commits/${sha}/status?per_page=100`]);
}

/**
 * Fetch CI rollup, reviewers, and last-activity timestamp for a PR.
 * @param {number} prNumber
 * @returns {object}
 */
const PR_VIEW_FIELDS = 'number,headRefOid,statusCheckRollup,reviews,updatedAt,latestReviews,reviewRequests';

function fetchPrView(prNumber) {
  return ghJson(['pr', 'view', String(prNumber), '--json', PR_VIEW_FIELDS]);
}

/**
 * Fetch a single page of reviewThreads via GraphQL — the authoritative source
 * for unresolved review threads (REST misses inline CodeRabbit threads, #25).
 * @param {{owner: string, repo: string}} repo
 * @param {number} prNumber
 * @param {string|null} after - endCursor of the previous page, or null for the first page
 * @returns {{nodes: object[], pageInfo: {hasNextPage: boolean, endCursor: string|null}}}
 */
function fetchReviewThreadsPage(repo, prNumber, after) {
  const query = [
    'query($owner:String!,$repo:String!,$pr:Int!,$after:String){',
    '  repository(owner:$owner,name:$repo){',
    '    pullRequest(number:$pr){',
    '      reviewThreads(first:100,after:$after){',
    '        pageInfo{ hasNextPage endCursor }',
    '        nodes{ isResolved comments(first:1){ nodes{ author{ login } } } }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const args = [
    'api', 'graphql',
    '-f', `query=${query}`,
    '-F', `owner=${repo.owner}`,
    '-F', `repo=${repo.repo}`,
    '-F', `pr=${prNumber}`,
  ];
  if (after) args.push('-F', `after=${after}`);
  const data = ghJson(args);
  return data.data.repository.pullRequest.reviewThreads;
}

/**
 * Fetch all reviewThreads for a PR, paginating past the 100-thread page limit
 * by looping on `pageInfo.hasNextPage` and accumulating nodes across pages.
 * The page-fetcher is injectable so pagination can be unit-tested without network.
 * @param {{owner: string, repo: string}} repo
 * @param {number} prNumber
 * @param {(repo: object, prNumber: number, after: string|null) => object} [fetchPage]
 * @returns {{nodes: object[]}}
 */
function fetchReviewThreads(repo, prNumber, fetchPage = fetchReviewThreadsPage) {
  const nodes = [];
  let after = null;
  let hasNextPage = true;
  while (hasNextPage) {
    const page = fetchPage(repo, prNumber, after);
    if (page && Array.isArray(page.nodes)) nodes.push(...page.nodes);
    const pageInfo = (page && page.pageInfo) || {};
    hasNextPage = Boolean(pageInfo.hasNextPage);
    const nextAfter = pageInfo.endCursor || null;
    // Abort rather than hang: if there's another page but the cursor didn't
    // advance, following it would loop forever on the same page.
    if (hasNextPage && (nextAfter === null || nextAfter === after)) {
      throw new Error('reviewThreads pagination did not advance (hasNextPage=true but endCursor missing/unchanged)');
    }
    after = nextAfter;
  }
  return { nodes };
}

/** Run gh and return its stdout as text. */
function ghText(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
}

/**
 * Fetch the latest CodeRabbit rate-limit comment, if any, with its last edit
 * time. REST is used because `gh pr view --json comments` carries only
 * createdAt, and CodeRabbit edits its summary comment in place.
 * @param {{owner: string, repo: string}} repo
 * @param {number} prNumber
 * @param {(args: string[]) => string} [run] - gh runner (injectable for tests)
 * @returns {{body: string, at: string|null}|null}
 */
function fetchRateLimitComment(repo, prNumber, run = ghText) {
  const out = run([
    'api', `repos/${repo.owner}/${repo.repo}/issues/${prNumber}/comments?per_page=100`,
    '--paginate', '--jq', '.[] | {user: {login: .user.login}, body, created_at, updated_at}',
  ]);
  let found = null;
  for (const line of String(out || '').split('\n')) {
    if (!line.trim()) continue;
    const c = JSON.parse(line);
    const login = (c.user && c.user.login) || '';
    if (login.toLowerCase().includes('coderabbit') && /rate limit exceeded/i.test(c.body || '')) {
      found = { body: c.body, at: c.updated_at || c.created_at || null };
    }
  }
  return found;
}

/**
 * Fetch all raw inputs for a PR and assemble the snapshot.
 * @param {number} prNumber
 * @returns {object} Snapshot
 */
/**
 * Prefer the SHA-pinned read (latest check run per name + combined status). On any
 * read failure fall back to the unpinned rollup but fail closed: fullSuiteOwed stays false.
 * @returns {{summary: object, pinned: boolean}}
 */
function readChecksSummary(repo, view) {
  try {
    return { summary: summarizeChecks(readPinnedChecks(repo, view.headRefOid)), pinned: true };
  } catch (err) {
    process.stderr.write(`pr-status: pinned check read failed, falling back to unpinned rollup (fullSuiteOwed=false): ${err && err.message}\n`);
    return { summary: summarizeChecks(view.statusCheckRollup), pinned: false };
  }
}

/**
 * Checks-only snapshot for the CI wait (lib/pr-poll.js --target ci): the PR
 * view plus the check read, without review threads, comments or annotations.
 * @param {number} prNumber
 * @returns {{pr: number, ci: {state: string, checks: object[]}}}
 */
function getChecksSnapshot(prNumber) {
  const repo = currentRepo();
  const view = fetchPrView(prNumber);
  const { summary } = readChecksSummary(repo, view);
  return { pr: view.number || prNumber, ci: summary.ci };
}

function getSnapshot(prNumber) {
  const repo = currentRepo();
  const view = fetchPrView(prNumber);
  const { summary, pinned } = readChecksSummary(repo, view);
  const { coderabbitCheckState, coderabbitStatusState } = summary;
  const ci = deriveCi(summary, makeGhAnnotationFetcher(repo), { pinned });
  const reviewThreads = fetchReviewThreads(repo, prNumber);
  const rateLimitComment = fetchRateLimitComment(repo, prNumber);
  const reviewers = (view.latestReviews || view.reviews || []).map((r) => ({
    login: r.author ? r.author.login : null,
    state: r.state,
  }));

  return buildSnapshot({
    pr: view.number || prNumber,
    ci,
    coderabbitCheckState,
    coderabbitStatusState,
    reviewThreads,
    rateLimitCommentBody: rateLimitComment ? rateLimitComment.body : null,
    rateLimitCommentAt: rateLimitComment ? rateLimitComment.at : null,
    coderabbitReviewedHead: coderabbitReviewedCommit(view.reviews, view.headRefOid),
    copilot: copilotReviewState(view),
    reviewers,
    lastActivityAt: view.updatedAt || null,
  });
}

// ═══════════════════════════════════════════════════════════════════
// CLI entrypoint
// ═══════════════════════════════════════════════════════════════════

function main() {
  const prNumber = parseInt(process.argv[2], 10);
  if (!prNumber) {
    process.stderr.write('Usage: node lib/pr-status.js <pr-number>\n');
    process.exit(1);
  }
  const snapshot = getSnapshot(prNumber);
  process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
}

if (require.main === module) {
  main();
}

module.exports = {
  parseRateLimit,
  parseResetTime,
  countUnresolvedThreads,
  countUnresolvedTotal,
  countUnresolvedCopilotThreads,
  copilotReviewState,
  PR_VIEW_FIELDS,
  idleMinutesSince,
  buildSnapshot,
  coderabbitReviewedCommit,
  coderabbitRunState,
  isCoderabbitName,
  fetchRateLimitComment,
  summarizeChecks,
  PENDING_CHECK_STATES,
  FAILED_CHECK_STATES,
  detectFullSuiteSkipped,
  normalizePinnedNodes,
  readPinnedChecks,
  deriveCi,
  fetchReviewThreads,
  getSnapshot,
  getChecksSnapshot,
};
