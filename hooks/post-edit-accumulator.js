#!/usr/bin/env node
/**
 * PostToolUse hook: Edit accumulator for batched processing
 *
 * Appends edited file paths to a temp file so stop-batch-lint.js
 * can run lint/format once across all files instead of per-edit.
 *
 * Also appends EVERY Edit/Write path (any extension — the project's
 * affected: command decides what matters) to a pending file owned by
 * stop-verify.js: <root>/.envoy/stop-verify/pending.txt, where <root> is
 * the repo (or worktree) that holds the edited file. Each line is one
 * JSON-encoded absolute path, so a path containing a newline survives.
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
 * Nearest ancestor of `dir` (inclusive) that holds a `.git` entry — a
 * directory, or the `.git` file of a worktree. No subprocess, so it is
 * cheap on every edit.
 * @param {string} dir
 * @returns {string|null} null when no ancestor is a git root
 */
function findGitRoot(dir) {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Project root of a working directory: its git root, else `cwd` itself.
 * stop-verify reads the pending file under this root.
 * @param {string} cwd
 * @returns {string}
 */
function getProjectRoot(cwd) {
  const start = path.resolve(cwd || process.cwd());
  return findGitRoot(start) || start;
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
    const abs = path.resolve(cwd || process.cwd(), filePath);
    // The pending entry belongs to the repo or worktree holding the file
    // (so a worktree edit made from the main checkout is checked in the
    // worktree). A file outside any repo falls back to the cwd's root.
    const root = findGitRoot(path.dirname(abs)) || getProjectRoot(cwd);
    const pendingPath = getPendingPath(root);
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.appendFileSync(pendingPath, JSON.stringify(abs) + '\n', 'utf8');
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

module.exports = { run, getAccumulatorPath, findGitRoot, getProjectRoot, getPendingPath };
