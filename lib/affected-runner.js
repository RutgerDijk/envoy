'use strict';

/**
 * ABOUTME: Runs an affected-test command in its own process group with a timeout.
 * ABOUTME: Shared by pickup's --verify-affected check and the stop-verify Stop hook.
 */

const { spawnSync } = require('child_process');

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

// Runs the built affected command. Returns {output, failure|null, status,
// timedOut}: `failure` is null only on exit 0; `status` is the exit code
// (null when killed by a signal, timed out, or the runner gave no result).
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
  const status = result && Number.isInteger(result.status) ? result.status : null;
  const timedOut = Boolean(result && result.timedOut);
  return { output, failure, status, timedOut };
}

function tailLines(text, n) {
  const lines = String(text || '').replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

module.exports = { runAffectedCommand, tailLines, RESULT_MARKER, AFFECTED_RUNNER };
