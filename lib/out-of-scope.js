#!/usr/bin/env node
// ABOUTME: Appends the ideas an issue left out to docs/out-of-scope.md, one line per item, no duplicates.
// ABOUTME: Pickup commits the file so a later brainstorm reads it and does not propose those ideas again.
'use strict';

/**
 * CLI:
 *   node lib/out-of-scope.js append <n> <tasks-json-path>
 *
 * Reads the top-level `outOfScope` ({ item, reason }[]) from the task file and
 * appends to docs/out-of-scope.md relative to cwd (the repo root). With no
 * list, or an empty one, it prints a note and exits 0 without creating the
 * file. Usage errors exit 2.
 */

const fs = require('fs');
const path = require('path');

const REL_PATH = path.join('docs', 'out-of-scope.md');
const HEADING = '# Out of scope — ideas left out of earlier issues';
const ISSUE_RE = /^[1-9]\d*$/;

/**
 * Collapse every whitespace run to one space and trim, so one entry stays one
 * line. Throws when the value is not a string or is empty after that.
 */
function clean(value, field) {
  if (typeof value !== 'string') throw new TypeError(`out-of-scope ${field} must be a string, got ${value === null ? 'null' : typeof value}`);
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw new TypeError(`out-of-scope ${field} must not be empty`);
  return text;
}

function formatLine(issueNumber, entry) {
  const e = entry || {};
  return `- #${issueNumber}: ${clean(e.item, 'item')} — ${clean(e.reason, 'reason')}`;
}

/**
 * Append one line per item to docs/out-of-scope.md under repoRoot. Creates
 * docs/ and the file (with a one-line heading) when missing. A line already
 * present (exact match) is not appended again. The file is re-read and
 * deduped right before the write, and the full new content goes to a temp
 * file in docs/ that is renamed over the target, so a reader never sees a
 * half-written ledger.
 * @param {string} repoRoot
 * @param {number|string} issueNumber
 * @param {{item: string, reason: string}[]} items
 * @returns {string[]} the lines that were added
 */
function append(repoRoot, issueNumber, items) {
  const file = path.join(repoRoot, REL_PATH);
  const lines = (items || []).map((entry) => formatLine(issueNumber, entry));
  let exists = true;
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    exists = false;
    content = '';
  }
  const present = new Set(content.split(/\r?\n/));
  const added = [];
  for (const line of lines) {
    if (present.has(line)) continue;
    present.add(line);
    added.push(line);
  }
  if (added.length === 0) return added;
  let prefix = '';
  if (!exists) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    prefix = `${HEADING}\n`;
  } else if (content !== '' && !content.endsWith('\n')) {
    prefix = '\n';
  }
  const tmp = path.join(path.dirname(file), `.out-of-scope.md.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, content + prefix + added.map((l) => `${l}\n`).join(''));
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* temp file may not exist */ }
    throw err;
  }
  return added;
}

function usage(msg) {
  if (msg) process.stderr.write(`out-of-scope: ${msg}\n`);
  process.stderr.write('Usage: out-of-scope.js append <issue-number> <tasks-json-path>\n');
  process.exit(2);
}

function main(argv) {
  const [mode, issue, tasksPath] = argv;
  if (mode !== 'append') usage(mode ? `unknown mode: ${mode}` : 'missing mode');
  if (!issue || !ISSUE_RE.test(issue)) usage(`issue number must match ${ISSUE_RE}`);
  if (!tasksPath) usage('missing tasks-json-path');
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  } catch (err) {
    usage(`cannot read ${tasksPath}: ${err.message}`);
  }
  const list = payload && payload.outOfScope;
  if (!Array.isArray(list) || list.length === 0) {
    process.stdout.write(`out-of-scope: #${issue} lists nothing out of scope; ${REL_PATH} not touched\n`);
    return;
  }
  let added;
  try {
    added = append(process.cwd(), issue, list);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    usage(err.message);
  }
  process.stdout.write(added.length
    ? `out-of-scope: appended ${added.length} line(s) to ${REL_PATH}\n${added.join('\n')}\n`
    : `out-of-scope: every line for #${issue} is already in ${REL_PATH}\n`);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { append, formatLine, REL_PATH, HEADING };
