#!/usr/bin/env node
'use strict';

/**
 * Pickup preflight.
 *
 * Reads .envoy-tasks/<issue>.json, validates it against the tasks schema,
 * writes .envoy/pickup/session.json (seeded from the tasks list) and
 * .envoy/active-skill.json, then prints a briefing.
 *
 * Emits `## STATUS: ok|degraded|fatal` as the first content line so the
 * eval harness (and Claude reading the inline `!` substitution) can parse
 * the outcome.
 *
 * `--verify-affected <rev>` (#101 task-4) is the per-task affected check
 * that Step 13 runs before it marks a task done; see verifyAffected().
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const CWD = process.cwd();
const REPO_ROOT = process.env.ENVOY_REPO_ROOT || path.resolve(__dirname, '..', '..');
const { validate, validateFile } = require(path.join(REPO_ROOT, 'lib', 'validate-schema'));
const { extractEmbeddedBlock, ensureTasksDirIgnored } = require(path.join(REPO_ROOT, 'lib', 'tasks-embed'));
const { writeActiveSkill } = require(path.join(REPO_ROOT, 'lib', 'active-skill'));
const { appendEvent } = require(path.join(REPO_ROOT, 'lib', 'ledger'));
const { resolveTestCommands, buildAffectedCommand } = require(path.join(REPO_ROOT, 'lib', 'test-commands'));
const { load: loadSession, save: saveSession, reconcileTasks, describeReconcile } = require(path.join(REPO_ROOT, 'lib', 'session-state'));
const { detectStacksCached } = require(path.join(REPO_ROOT, 'lib', 'stack-loader'));
const { orderByDependencies, readyTasks } = require(path.join(REPO_ROOT, 'lib', 'task-payload'));

// Best-effort fetch of an issue body via gh. Returns the body string, or null
// when gh is unavailable or the call fails — callers must tolerate null.
// ENVOY_ISSUE_BODY_FILE overrides the source (test seam): read that file
// instead of calling gh; unreadable ⇒ null.
function fetchIssueBody(issueNumber) {
  const override = process.env.ENVOY_ISSUE_BODY_FILE;
  if (override) {
    try {
      return fs.readFileSync(override, 'utf8');
    } catch (_err) {
      return null;
    }
  }
  try {
    return execFileSync('gh', ['issue', 'view', String(issueNumber), '--json', 'body', '-q', '.body'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (_err) {
    return null;
  }
}

// Recover the tasks payload embedded in the issue body, or null.
function payloadFromIssue(issueNumber) {
  const body = fetchIssueBody(issueNumber);
  return body ? extractEmbeddedBlock(body) : null;
}

function say(line) { process.stdout.write(`${line}\n`); }
function banner(tier) { say(`## STATUS: ${tier}`); }

function writeJson(rel, data) {
  const full = path.join(CWD, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, JSON.stringify(data, null, 2));
}

function nowIso() { return new Date().toISOString(); }

// The issue number arrives as the first non-flag skill argument, e.g.
// `2497` or `#2497`. The Briefing line forwards "$ARGUMENTS" quoted (an
// unquoted `#2497` would be a shell comment), so split it into tokens here.
// ENVOY_ISSUE_NUMBER remains as a fallback.
function resolveIssueNumber(argv) {
  const tokens = argv.flatMap((a) => a.split(/\s+/)).filter(Boolean);
  const arg = tokens.find((a) => !a.startsWith('--'));
  return arg !== undefined ? arg.replace(/^#/, '') : process.env.ENVOY_ISSUE_NUMBER;
}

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

// ### Complexity — per-task tier from lib/context-budget.js classifyComplexity,
// with signals (files count, behavior count, backend/frontend crossing)
// derived by signalsFromTask. The model tier is advisory text for the
// orchestrator; it never selects the Agent model automatically. Fail-soft:
// the module is required inside the try so a load or classification error
// prints a note and never touches the STATUS banner.
function printComplexity(taskList) {
  say('### Complexity');
  say('');
  try {
    const budget = require(path.join(REPO_ROOT, 'lib', 'context-budget'));
    const rows = taskList.map((t) => {
      const tier = budget.classifyComplexity(budget.signalsFromTask(t));
      return `| ${t.id} | ${tier.label} | ${tier.modelTier} |`;
    });
    say('| Task | Tier | Model tier |');
    say('|------|------|------------|');
    for (const r of rows) say(r);
    say('');
    say('Model tier is advisory. Pass each task\'s tier as --tier to `lib/context-budget.js build` when assembling its implementer prompt (see prompts.md).');
  } catch (err) {
    say(`Tasks could not be classified (${err && err.message ? err.message : 'unknown error'}) — build implementer prompts with --tier standard.`);
  }
}

// ### Scratchpad — when Step 12 chooses parallel, several implementers write
// at once. Step 13 creates .envoy-scratchpad.json (lib/agent-scratchpad.js)
// with one agent per parallel task scoped to that task's files.
// registerAgent does not detect overlaps, so pad creation checks each task's
// files against the agents registered before it and posts a 'conflict'
// message per overlap — that is what getConflicts reports. A scope matches a
// file exactly, or as a directory containing it (never by bare name prefix:
// a.js ≠ a.jsx). Comparison is on normalized, case-folded posix paths.
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const POST_CATEGORIES = ['discovery', 'conflict', 'dependency', 'question', 'decision'];
const BATCH_NOTE = ' — run these tasks as batch, not parallel';

function normPath(p) {
  let n = path.posix.normalize(String(p).replace(/\\/g, '/'));
  while (n.length > 1 && n.endsWith('/')) n = n.slice(0, -1);
  if (n.startsWith('./')) n = n.slice(2);
  return n.toLowerCase();
}

function scopesOverlap(a, b) {
  const x = normPath(a);
  const y = normPath(b);
  // `.` (or `./`) is the repo root: it contains every path.
  if (x === '.' || y === '.') return true;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

// Persist a pad for the post/done modes; a failed write (e.g. a concurrent
// writer or an unwritable worktree) is a one-line message + exit 1, never a
// stack trace.
function trySave(sp, pad) {
  try {
    sp.save(pad, CWD);
    return true;
  } catch (err) {
    process.stderr.write(`Could not save ${sp.SCRATCHPAD_FILE}: ${err && err.code ? err.code : (err && err.message) || 'unknown error'} — retry shortly.\n`);
    return false;
  }
}

function buildScratchpad(taskList) {
  const sp = require(path.join(REPO_ROOT, 'lib', 'agent-scratchpad'));
  const pad = sp.createEmpty();
  for (const t of taskList) {
    const files = Array.isArray(t.files) ? t.files.map(String) : [];
    for (const [otherId, info] of Object.entries(pad.agents)) {
      for (const f of files) {
        const hit = info.scope.find((s) => scopesOverlap(f, s));
        if (hit === undefined) continue;
        const via = normPath(hit) === normPath(f) ? '' : ` (via ${hit})`;
        sp.post(pad, t.id, 'conflict', `${otherId} and ${t.id} both touch ${f}${via}${BATCH_NOTE}`, [f]);
      }
    }
    sp.registerAgent(pad, t.id, t.title, files);
  }
  return { sp, pad };
}

// Briefing-time view: computed in memory for every multi-task plan (the
// strategy is chosen at Step 12, not here), never written to disk.
function printScratchpad(tasks) {
  const list = tasks.tasks || [];
  if (list.length < 2) return;
  say('### Scratchpad');
  say('');
  try {
    const { sp, pad } = buildScratchpad(list);
    const conflicts = sp.getConflicts(pad);
    // Claude Code does not substitute variables in preflight output: print the absolute path.
    say(`Needed only if Step 12 chooses parallel: Step 13 then creates .envoy-scratchpad.json first (\`node "${path.join(__dirname, 'preflight.js')}" --init-scratchpad [--exclude <batched ids>]\`), one agent per parallel task scoped to its files.`);
    if (conflicts.length === 0) {
      say('No file overlaps between tasks — all can run in parallel.');
    } else {
      say('Conflicts (tasks sharing a file — if parallel is chosen, Step 12 must run these tasks as batch and --exclude them from the pad):');
      for (const c of conflicts) say(`- ${c.message.endsWith(BATCH_NOTE) ? c.message.slice(0, -BATCH_NOTE.length) : c.message}`);
    }
  } catch (err) {
    say(`Scratchpad conflicts could not be computed (${err && err.message ? err.message : 'unknown error'}) — treat file boundaries as uncertain and prefer batch.`);
  }
  say('');
}

// Issue number for the scratchpad CLI modes: later Bash calls in Step 13 do
// not carry ENVOY_ISSUE_NUMBER, so the session seeded by the briefing run
// (.envoy/pickup/session.json in the worktree) wins, then the env var.
function resolveSessionIssueNumber() {
  try {
    const session = JSON.parse(fs.readFileSync(path.join(CWD, '.envoy', 'pickup', 'session.json'), 'utf8'));
    if (session && Number.isInteger(session.issueNumber) && session.issueNumber > 0) return String(session.issueNumber);
  } catch { /* fall through */ }
  const env = process.env.ENVOY_ISSUE_NUMBER;
  return env && /^\d+$/.test(env) ? env : null;
}

// Tasks for the scratchpad CLI modes: cwd .envoy-tasks/<N>.json, else the
// issue's embedded block (the same source main() materializes from). Throws
// with a human-readable reason; never writes session state or tasks files.
function loadTasksOrThrow() {
  const issueNumber = resolveSessionIssueNumber();
  if (!issueNumber) throw new Error('no issue number (no .envoy/pickup/session.json issueNumber and no ENVOY_ISSUE_NUMBER)');
  const tasksFile = path.join(CWD, '.envoy-tasks', `${issueNumber}.json`);
  let tasks;
  if (fs.existsSync(tasksFile)) {
    tasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
  } else {
    tasks = payloadFromIssue(issueNumber);
    if (!tasks) throw new Error(`tasks file not found at .envoy-tasks/${issueNumber}.json and the issue has no embedded task block`);
    tasks.issueNumber = Number(issueNumber);
  }
  const result = validate('tasks', tasks);
  if (!result.valid) throw new Error(`tasks schema validation failed: ${result.errors.join('; ')}`);
  tasks.tasks = orderByDependencies(tasks.tasks || []);
  return tasks;
}

function loadPadOrFail(sp) {
  if (!fs.existsSync(path.join(CWD, sp.SCRATCHPAD_FILE))) {
    process.stderr.write(`No scratchpad at ${sp.SCRATCHPAD_FILE} — run --init-scratchpad first (parallel strategy only).\n`);
    return null;
  }
  return sp.load(CWD);
}

// Registered-agent check for a CLI-supplied id: shell-safe charset, then a
// key lookup — a file-sourced value never reaches anything else.
function checkAgentId(pad, agentId) {
  if (!agentId || !SAFE_ID.test(agentId)) return `Invalid task id: ${JSON.stringify(agentId || '')} — ids must match ${SAFE_ID}.`;
  if (!pad.agents || !Object.prototype.hasOwnProperty.call(pad.agents, agentId)) return `Unknown scratchpad agent id: ${agentId} — pass a registered task id.`;
  return null;
}

// `--init-scratchpad [--exclude <id,...>]` — Step 13 once parallel is chosen:
// write the pad in the cwd (worktree root) with every task except the
// excluded (batched) ones. Unconditional: the orchestrator only calls it
// after choosing parallel.
function initScratchpad(exclude) {
  let tasks;
  try {
    tasks = loadTasksOrThrow();
  } catch (err) {
    say(`Scratchpad not created: ${err.message}.`);
    return 1;
  }
  const list = tasks.tasks || [];
  const ids = new Set(list.map((t) => t.id));
  const badIds = list.map((t) => t.id).filter((id) => !SAFE_ID.test(id));
  if (badIds.length > 0) {
    say(`Scratchpad not created: task ids must match ${SAFE_ID} for shell use — offending: ${badIds.map((i) => JSON.stringify(i)).join(', ')}.`);
    return 1;
  }
  const unknown = exclude.filter((id) => !ids.has(id));
  if (unknown.length > 0) {
    say(`Scratchpad not created: --exclude names unknown task id(s): ${unknown.map((i) => JSON.stringify(i)).join(', ')}.`);
    return 1;
  }
  try {
    const { sp, pad } = buildScratchpad(list.filter((t) => !exclude.includes(t.id)));
    sp.save(pad, CWD);
    const conflicts = sp.getConflicts(pad);
    say(`Scratchpad created: ${sp.SCRATCHPAD_FILE} (${Object.keys(pad.agents).length} agents, ${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'}${exclude.length ? `; excluded: ${exclude.join(', ')}` : ''}).`);
    for (const c of conflicts) say(`- ${c.message}`);
    return 0;
  } catch (err) {
    say(`Scratchpad not created: ${err && err.message ? err.message : 'unknown error'}.`);
    return 1;
  }
}

// `--scratchpad-briefing <task-id>` — prints formatBriefing(pad, taskId) for
// the implementer prompt's scratchpad section.
function scratchpadBriefing(agentId) {
  const sp = require(path.join(REPO_ROOT, 'lib', 'agent-scratchpad'));
  const pad = loadPadOrFail(sp);
  if (!pad) return 1;
  const bad = checkAgentId(pad, agentId);
  if (bad) { process.stderr.write(`${bad}\n`); return 1; }
  const brief = sp.formatBriefing(pad, agentId);
  if (brief) say(brief);
  return 0;
}

// `--scratchpad-post <task-id> <category> <message> [files...]` — an
// implementer records a discovery/decision that affects other agents.
function scratchpadPost(agentId, category, message, files) {
  const sp = require(path.join(REPO_ROOT, 'lib', 'agent-scratchpad'));
  const pad = loadPadOrFail(sp);
  if (!pad) return 1;
  const bad = checkAgentId(pad, agentId);
  if (bad) { process.stderr.write(`${bad}\n`); return 1; }
  if (!POST_CATEGORIES.includes(category)) {
    process.stderr.write(`Invalid category: ${JSON.stringify(category || '')} — one of ${POST_CATEGORIES.join(', ')}.\n`);
    return 1;
  }
  if (!message || !String(message).trim()) {
    process.stderr.write('Missing message: --scratchpad-post <task-id> <category> <message> [files...]\n');
    return 1;
  }
  sp.post(pad, agentId, category, String(message), files);
  if (!trySave(sp, pad)) return 1;
  say(`Posted [${category}] for ${agentId}.`);
  return 0;
}

// `--scratchpad-done <task-id>` — deregisterAgent when the implementer ends.
function scratchpadDone(agentId) {
  const sp = require(path.join(REPO_ROOT, 'lib', 'agent-scratchpad'));
  const pad = loadPadOrFail(sp);
  if (!pad) return 1;
  const bad = checkAgentId(pad, agentId);
  if (bad) { process.stderr.write(`${bad}\n`); return 1; }
  sp.deregisterAgent(pad, agentId);
  if (!trySave(sp, pad)) return 1;
  say(`Marked ${agentId} done.`);
  return 0;
}

// `--ready` — Step 13 before each wave: print the ids of the tasks whose
// dependsOn are all done (lib/task-payload.js readyTasks), one per line, in
// dependency order. Done ids come from .envoy/pickup/session.json (status
// "done"); a missing session means nothing is done. Read-only. Empty output
// means every task is done — in a validated, acyclic plan some unfinished task
// is always ready. Exit 1 on an unreadable session or tasks file.
function printReady() {
  let tasks;
  let session;
  try {
    tasks = loadTasksOrThrow();
    session = loadSession(CWD);
  } catch (err) {
    process.stderr.write(`Ready set not computed: ${err && err.message ? err.message : 'unknown error'}.\n`);
    return 1;
  }
  const doneIds = (session.tasks || []).filter((t) => t.status === 'done').map((t) => t.id);
  for (const t of readyTasks(tasks.tasks || [], doneIds)) say(t.id);
  return 0;
}

// `--verify-affected <rev>` — Step 13, before a task is marked done. Pickup
// tracks tasks in .envoy-tasks/<n>.json, so Claude Code's TaskCompleted hook
// never fires for it; this mode is pickup's own check. Command source:
// resolveTestCommands(cwd).affected (lib/test-commands.js), run ONCE (it is
// project-wide). Changed files: the task's diff, `git diff <rev>..HEAD`,
// deleted files excluded. Only the string from buildAffectedCommand (already
// template-checked and quoted) is executed. Exit: 0 ok, 1 fatal/degraded.
// Never reads or writes session state.
const AFFECTED_TAIL_LINES = 40;
// 9 min: plus the 15 s spawnSync backstop it stays under the Bash tool's
// 600 s maximum, so preflight is never SIGKILLed (which would skip the
// runner's group cleanup).
const DEFAULT_AFFECTED_TIMEOUT_MS = 9 * 60 * 1000;

function affectedTimeoutMs() {
  const n = Number(process.env.ENVOY_AFFECTED_TIMEOUT_MS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_AFFECTED_TIMEOUT_MS;
}

function gitText(args) {
  return execFileSync('git', args, { cwd: CWD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Runner for the affected command, executed as `node -e AFFECTED_RUNNER --
// <cmd> <timeoutMs>` (`--` so node never reads <cmd> as its own option) under spawnSync so the check stays synchronous.
// spawnSync cannot start a process group, so the runner does it: the
// command runs detached (its own process group), and the WHOLE group is
// killed on timeout, when the runner is told to stop, and once the command
// exits (leftover workers would otherwise hold the output pipes open and
// keep running as orphans). The outcome is the last stderr line, a
// RESULT_MARKER line with JSON. POSIX only: on Windows the group kill is a
// no-op and only the shell is stopped.
const RESULT_MARKER = '<<ENVOY_AFFECTED_RESULT ';
const AFFECTED_RUNNER = `
const { spawn } = require('child_process');
const [cmd, ms] = process.argv.slice(1);
const child = spawn(cmd, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
let timedOut = false, result = null, done = false, hardKill = null;
const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch (_) {} };
const finish = () => {
  if (done) return; done = true;
  process.stderr.write('\\n${RESULT_MARKER}' + JSON.stringify({ timedOut, ...result }) + '>>\\n', () => process.exit(0));
};
const timer = setTimeout(() => { timedOut = true; killGroup('SIGTERM'); hardKill = setTimeout(() => killGroup('SIGKILL'), 1000); hardKill.unref(); }, Number(ms));
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { killGroup('SIGKILL'); process.exit(143); });
child.on('error', (err) => { result = { error: err.message }; clearTimeout(timer); finish(); });
child.on('exit', (status, signal) => {
  clearTimeout(timer);
  clearTimeout(hardKill);
  result = { status, signal };
  killGroup('SIGKILL');
  child.on('close', finish);
  setTimeout(finish, 2000).unref();
});
`;

// Runs the built affected command. Returns {output, failure|null}.
function runAffectedCommand(cmd, cwd, timeoutMs) {
  // maxBuffer: output over 64 MB fails closed on purpose — spawnSync stops
  // with ENOBUFS (the runner then kills the group) and the check is fatal,
  // never a pass on truncated output. The outer timeout is a backstop only.
  const r = spawnSync(process.execPath, ['-e', AFFECTED_RUNNER, '--', cmd, String(timeoutMs)], {
    cwd, encoding: 'utf8', timeout: timeoutMs + 15000, maxBuffer: 64 * 1024 * 1024,
  });
  let stderr = r.stderr || '';
  let result = null;
  const at = stderr.lastIndexOf(`\n${RESULT_MARKER}`);
  if (at !== -1) {
    try { result = JSON.parse(stderr.slice(at + RESULT_MARKER.length + 1).replace(/>>\s*$/, '')); } catch { result = null; }
    stderr = stderr.slice(0, at);
  }
  const output = `${r.stdout || ''}${stderr}`;
  let failure = null;
  if (r.error) failure = `could not complete (${r.error.code || r.error.message})`;
  else if (!result) failure = 'could not complete (no result from the runner)';
  else if (result.timedOut) failure = `timed out after ${timeoutMs} ms`;
  else if (result.error) failure = `could not start (${result.error})`;
  else if (result.status !== 0) failure = `exited ${result.status === null ? `on signal ${result.signal}` : result.status}`;
  return { output, failure };
}

function tailLines(text, n) {
  const lines = String(text || '').replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

function verifyAffected(rev) {
  const degraded = (reason) => {
    banner('degraded');
    say(`Affected check could not run: ${reason}.`);
    say('This is NOT a pass. Surface it to the user before marking the task done.');
    return 1;
  };
  // Resolve the command BEFORE any git work: a project with no affected:
  // line must behave as today, even when git or the base sha is unusable.
  // CLAUDE.md lives at the repo root, so prefer the git toplevel.
  let top = CWD;
  try { top = gitText(['rev-parse', '--show-toplevel']).trim() || CWD; } catch { /* not a repo: resolve from cwd */ }
  const testCommands = resolveTestCommands(top);
  const warnings = testCommands.warnings || [];
  if (!testCommands.affected) {
    banner('ok');
    for (const w of warnings) say(`WARNING: ${w}`);
    say('Affected check skipped: no affected: command (lib/test-commands.js resolved none). Mark the task done as today.');
    return 0;
  }

  if (rev.startsWith('-')) return degraded(`base revision ${JSON.stringify(rev)} looks like an option`);
  let files;
  try {
    gitText(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
    files = gitText(['diff', '--name-only', '-z', '--diff-filter=d', `${rev}..HEAD`, '--']).split('\0').filter(Boolean);
  } catch (err) {
    const detail = err && err.stderr ? String(err.stderr).trim().split('\n')[0] : '';
    return degraded(`git could not resolve the task diff ${rev}..HEAD${detail ? ` (${detail})` : ''}`);
  }

  const cmd = buildAffectedCommand(testCommands.affected, files);
  if (!cmd) {
    banner('ok');
    for (const w of warnings) say(`WARNING: ${w}`);
    say(`Affected check skipped: no changed files in ${rev}..HEAD.`);
    return 0;
  }

  const timeoutMs = affectedTimeoutMs();
  const { output, failure } = runAffectedCommand(cmd, top, timeoutMs);

  banner(failure ? 'fatal' : 'ok');
  for (const w of warnings) say(`WARNING: ${w}`);
  say(failure ? `Affected check FAILED: command ${failure}.` : 'Affected check passed.');
  say(`Command: ${cmd}`);
  say(`Changed files (${files.length}, from ${rev}..HEAD): ${files.join(', ')}`);
  if (output.trim()) {
    say(`Output (last ${AFFECTED_TAIL_LINES} lines):`);
    say(tailLines(output, AFFECTED_TAIL_LINES));
  }
  if (failure) say('Do NOT mark the task done. Send this failure to the implementer as a fix round, then re-run this check.');
  return failure ? 1 : 0;
}

// CLI dispatch. The briefing run forwards "$ARGUMENTS" quoted, so no tokens
// or a leading positional (`2497`, `#2497`) goes to main(). Any unrecognized
// `--` flag exits 2 — a typo must never fall through to main(), which would
// reset session.json mid-Step 13.
function usageError(msg) {
  process.stderr.write(`${msg}\nUsage: preflight.js [--ready | --verify-affected <task-base-sha> | --init-scratchpad [--exclude <id,...>] | --scratchpad-briefing <task-id> | --scratchpad-post <task-id> <category> <message> [files...] | --scratchpad-done <task-id>]\n`);
  return 2;
}

function cli(argv) {
  const tokens = argv.flatMap((a) => a.split(/\s+/)).filter(Boolean);
  if (tokens.length === 0 || !tokens[0].startsWith('--')) { main(); return 0; }
  const [mode, ...rest] = argv;
  switch (mode) {
    case '--ready':
      if (rest.length !== 0) return usageError('Unknown argument: --ready takes no arguments');
      return printReady();
    case '--init-scratchpad': {
      let exclude = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--exclude' && i + 1 < rest.length) {
          exclude = exclude.concat(rest[++i].split(',').map((x) => x.trim()).filter(Boolean));
        } else {
          return usageError(`Unknown argument: ${rest[i]}`);
        }
      }
      return initScratchpad(exclude);
    }
    case '--verify-affected':
      if (rest.length !== 1) return usageError('Unknown argument: --verify-affected takes exactly one <task-base-sha>');
      return verifyAffected(rest[0]);
    case '--scratchpad-briefing':
      if (rest.length !== 1) return usageError('Unknown argument: --scratchpad-briefing takes exactly one <task-id>');
      return scratchpadBriefing(rest[0]);
    case '--scratchpad-post':
      return scratchpadPost(rest[0], rest[1], rest[2], rest.slice(3));
    case '--scratchpad-done':
      if (rest.length !== 1) return usageError('Unknown argument: --scratchpad-done takes exactly one <task-id>');
      return scratchpadDone(rest[0]);
    default:
      return usageError(`Unknown argument: ${mode}`);
  }
}

function main() {
  const issueNumber = resolveIssueNumber(process.argv.slice(2));

  if (!issueNumber) {
    banner('fatal');
    say('No issue number given.');
    say('Usage: /envoy:pickup <issue-number> (or set ENVOY_ISSUE_NUMBER).');
    return;
  }

  if (!/^[1-9]\d*$/.test(issueNumber)) {
    banner('fatal');
    say(`"${issueNumber}" is not a valid issue number.`);
    say('Usage: /envoy:pickup <issue-number>');
    return;
  }

  const tasksFile = path.join(CWD, '.envoy-tasks', `${issueNumber}.json`);
  let materialized = false;

  if (!fs.existsSync(tasksFile)) {
    // The issue's embedded machine block is the durable task source —
    // materialize the local file from it.
    const recovered = payloadFromIssue(issueNumber);
    if (recovered) {
      // Check the order before writing: a payload that cannot run in any
      // order must leave no local task file behind.
      try {
        orderByDependencies(Array.isArray(recovered.tasks) ? recovered.tasks : []);
      } catch (err) {
        banner('fatal');
        say(`the issue's embedded task block has an invalid dependency order (nothing written to .envoy-tasks/${issueNumber}.json)`);
        say(`  - ${err.message}`);
        say('');
        say('Fix dependsOn in the issue\'s task block (or regenerate via /envoy:brainstorm).');
        return;
      }
      recovered.issueNumber = Number(issueNumber);
      writeJson(path.join('.envoy-tasks', `${issueNumber}.json`), recovered);
      ensureTasksDirIgnored(CWD);
      materialized = true;
    } else {
      banner('fatal');
      say(`tasks file not found at .envoy-tasks/${issueNumber}.json`);
      say('');
      say('Remediation:');
      say(`  1. Run /envoy:brainstorm for issue #${issueNumber} to produce the task list, OR`);
      say(`  2. Write .envoy-tasks/${issueNumber}.json manually conforming to lib/schemas/tasks.json`);
      return;
    }
  }

  const result = validateFile('tasks', tasksFile);
  if (!result.valid) {
    banner('fatal');
    say(`tasks file schema validation failed: ${tasksFile}`);
    for (const e of result.errors) say(`  - ${e}`);
    say('');
    say('Regenerate via /envoy:brainstorm or fix the file to match lib/schemas/tasks.json.');
    return;
  }

  const tasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));

  // Run tasks in dependsOn order. A cycle or an unknown id cannot be
  // executed in any order, so it is fatal and names the ids. The file's
  // own order is kept for the drift check against the issue block.
  const fileTasks = tasks.tasks || [];
  try {
    tasks.tasks = orderByDependencies(tasks.tasks || []);
  } catch (err) {
    banner('fatal');
    say(`tasks file has an invalid dependency order: ${tasksFile}`);
    say(`  - ${err.message}`);
    say('');
    say('Fix dependsOn in the task list (regenerate via /envoy:brainstorm or edit the file).');
    return;
  }

  // Non-fatal drift check: if the local file and the issue's embedded block
  // disagree on the task set, the issue was likely edited after the file
  // was materialized.
  let driftWarning = null;
  if (!materialized) {
    const issuePayload = payloadFromIssue(issueNumber);
    if (issuePayload) {
      const key = (p) => JSON.stringify((p.tasks || []).map((t) => [t.id, t.title]));
      if (key(issuePayload) !== key({ tasks: fileTasks })) {
        driftWarning = 'local .envoy-tasks file differs from the issue\'s embedded task block (issue edited after it was materialized?)';
      }
    }
  }

  // Seed session.json — unless a valid session for this same issue already
  // exists (re-invoking pickup after a compaction must not erase completed
  // tasks, decisions or next steps). A resumed session is reconciled with the
  // current task list by id, since the issue may have been edited since.
  // A corrupt or schema-invalid file is fatal and left untouched:
  // overwriting it would lose that progress.
  let resumedSession = null;
  let existing;
  try {
    existing = loadSession(CWD); // missing file -> empty state (no issueNumber)
  } catch (err) {
    banner('fatal');
    say(err.message);
    say('');
    say('Remediation:');
    say('  1. Fix .envoy/pickup/session.json to match lib/schemas/session.json (keeps progress), OR');
    say('  2. Remove .envoy/pickup/session.json to start this issue with a fresh session.');
    return;
  }
  let reconcileNote = '';
  if (Number(existing.issueNumber) === Number(issueNumber)) {
    resumedSession = existing;
    const r = reconcileTasks(existing.tasks, tasks.tasks || []);
    if (r.changed) {
      resumedSession.tasks = r.tasks;
      reconcileNote = describeReconcile(r) || 'task order updated';
      saveSession(resumedSession, CWD);
    }
  }
  const session = resumedSession || {
    $schemaVersion: '1',
    branch: 'unknown',
    plan: `issue #${issueNumber}`,
    issueNumber: Number(issueNumber),
    startedAt: nowIso(),
    updatedAt: nowIso(),
    tasks: (tasks.tasks || []).map(t => ({
      id: t.id,
      name: t.title,
      status: 'pending',
    })),
    decisions: [],
    nextSteps: [],
  };
  if (!resumedSession) saveSession(session, CWD);
  writeActiveSkill(CWD, { skill: 'pickup', issueNumber: issueNumber ? Number(issueNumber) : undefined });
  appendEvent(CWD, { type: 'skill-started', skill: 'pickup', issue: Number(issueNumber) });

  banner('ok');
  say('');
  if (materialized) {
    say('Tasks materialized from the issue\'s embedded block.');
    say('');
  }
  if (driftWarning) {
    say(`WARNING: ${driftWarning}`);
    say('');
  }
  if (resumedSession) {
    const done = (resumedSession.tasks || []).filter((t) => t.status === 'done').length;
    say(`Resumed existing session (.envoy/pickup/session.json): ${done}/${(resumedSession.tasks || []).length} tasks done, ${(resumedSession.decisions || []).length} decision(s) kept.`);
    if (reconcileNote) say(`Task list reconciled with the issue: ${reconcileNote}.`);
    say('');
  }
  say(`Issue #${issueNumber} — ${tasks.tasks.length} task${tasks.tasks.length === 1 ? '' : 's'} loaded`);
  say(`Strategy: ${tasks.strategy || '(not specified — will be chosen during Step 12)'}`);
  say('');
  say('Tasks:');
  for (const t of tasks.tasks) say(`  - ${t.id}: ${t.title}`);
  say('');
  printComplexity(tasks.tasks);
  say('');
  printScratchpad(tasks);
  say('### Test Command');
  say('');
  const testCommands = resolveTestCommands(CWD);
  // A rejected template is a security event, not a detail: the command was
  // dropped because it carried shell metacharacters outside the {{test}}
  // placeholder, and it would otherwise be executed verbatim downstream.
  for (const w of testCommands.warnings || []) say(`WARNING: ${w}`);
  if (testCommands.filtered) {
    if (testCommands.commands.length > 1) {
      // .filtered/.full mirror commands[0] only — silently using that alone
      // would hand the implementer a picked-at-random stack's command on a
      // multi-stack repo with no indication another stack exists.
      say(`Multiple stacks resolved a Test Command — reporting all ${testCommands.commands.length}:`);
      for (const c of testCommands.commands) {
        say(`  - ${c.stack} (source: ${c.source}): ${c.filtered}${c.full ? ` (full: ${c.full})` : ''}`);
      }
      say(`Primary (source: ${testCommands.source}): ${testCommands.filtered}`);
    } else {
      say(`Resolved (source: ${testCommands.source}): ${testCommands.filtered}`);
      if (testCommands.full) say(`Full suite: ${testCommands.full}`);
    }
    say('Give the implementer agent this filtered command as ${RESOLVED_TEST_COMMAND} (see prompts.md).');
  } else {
    say('No test command could be resolved for this repo (no CLAUDE.md or stack profile Test Command section).');
    say('Do NOT default to a full-suite command. Instruct the implementer agent to determine and report the narrowest test command itself.');
  }
  if (testCommands.affected) say(`Affected: ${testCommands.affected} — Step 13 runs it per task via --verify-affected (see steps/verify.md).`);
  say('');
  // Stack filter for the patterns — best-effort: a detection error means
  // "no filter" (all confirmed patterns), never a failed preflight.
  let stacks = [];
  try { stacks = detectStacksCached(CWD); } catch { stacks = []; }
  printKnownPatterns(stacks);
  say('');
  say('Give the implementer agent this section verbatim as its **Known patterns (avoid these):** block (see prompts.md).');
  say('');
  say('Next: read skills/pickup/steps/worktree.md and proceed with Step 1.');
}

process.exitCode = cli(process.argv.slice(2));
