#!/usr/bin/env node
/**
 * PostToolUse hook: Edit accumulator for batched processing
 *
 * Appends edited file paths to a temp file so stop-batch-lint.js
 * can run lint/format once across all files instead of per-edit.
 *
 * Also appends EVERY Edit/Write path (any extension — the project's
 * affected: command decides what matters) to a pending file owned by
 * stop-verify.js: <project root>/.envoy/stop-verify/pending.txt.
 * stop-batch-lint deletes its own temp file on every Stop, and Claude
 * Code may run Stop hooks in parallel, so stop-verify keeps its own record.
 */

const fs = require('fs');
const path = require('path');

const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.cs', '.csx',
  '.css', '.scss', '.less',
  '.json', '.jsonc',
  '.html', '.htm',
  '.vue', '.svelte',
]);

function getAccumulatorPath() {
  const sessionId = process.env.CLAUDE_SESSION_ID || 'default';
  return path.join(require('os').tmpdir(), `envoy-edited-${sessionId}.txt`);
}

/**
 * Project root for the pending file: the nearest ancestor of `cwd` that
 * holds a `.git` entry (a directory, or a file in a worktree), else `cwd`.
 * No subprocess, so it is cheap on every edit. stop-verify uses the same
 * function, so both hooks agree on the location.
 * @param {string} cwd
 * @returns {string}
 */
function getProjectRoot(cwd) {
  const start = path.resolve(cwd || process.cwd());
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/**
 * @param {string} root project root from getProjectRoot()
 * @returns {string} stop-verify's pending file
 */
function getPendingPath(root) {
  return path.join(root, '.envoy', 'stop-verify', 'pending.txt');
}

function appendPending(cwd, filePath) {
  try {
    // Nothing would ever clear the file while stop-verify is off.
    if (!require('./hook-runner').shouldRun('stop-verify')) return;
    const root = getProjectRoot(cwd);
    const pendingPath = getPendingPath(root);
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.appendFileSync(pendingPath, path.resolve(cwd || process.cwd(), filePath) + '\n', 'utf8');
  } catch (err) {
    // Non-blocking — never fail the tool call
  }
}

function run(rawInput) {
  try {
    const input = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
    const toolName = input.tool_name || '';
    const filePath = input.tool_input?.file_path || '';

    if (!filePath) return;
    if (!['Edit', 'Write'].includes(toolName)) return;

    appendPending(input.cwd || process.cwd(), filePath);

    const ext = path.extname(filePath).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) return;

    const accPath = getAccumulatorPath();
    fs.appendFileSync(accPath, filePath + '\n', 'utf8');
  } catch (err) {
    // Non-blocking — never fail the tool call
  }
}

// CLI mode: read from stdin
if (require.main === module) {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { data += chunk; });
  process.stdin.on('end', () => {
    run(data);
    process.exit(0);
  });
}

module.exports = { run, getAccumulatorPath, getProjectRoot, getPendingPath };
