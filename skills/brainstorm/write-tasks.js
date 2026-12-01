#!/usr/bin/env node
'use strict';

/**
 * Brainstorm → Pickup handoff helper.
 *
 * Usage:
 *   node write-tasks.js <issueNumber> <tasksJsonPath>
 *   node write-tasks.js --check <tasksJsonPath>
 *
 * Reads the JSON file at <tasksJsonPath> (the payload brainstorm drafted
 * for the issue body), validates it against lib/schemas/tasks.json, and
 * writes the local (gitignored) .envoy-tasks/<issueNumber>.json. The issue's
 * embedded block is the durable copy; pickup rematerializes the file from it.
 *
 * Both forms also run lib/task-payload.js orderByDependencies (the check
 * pickup preflight runs): duplicate task ids, a dependsOn naming an unknown
 * id, or a dependsOn cycle exit 1 with its message.
 *
 * --check runs the same schema, spec-field and dependency checks before the issue exists
 * (a placeholder issue number stands in when the payload has none) and writes
 * nothing.
 *
 * Exits 0 on success, 1 on validation failure or I/O error.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = process.env.ENVOY_REPO_ROOT || path.resolve(__dirname, '..', '..');
const { validate } = require(path.join(REPO_ROOT, 'lib', 'validate-schema'));
const {
  enforceSpecFields,
  renderTasksSection,
  renderEmbeddedBlock,
  ensureTasksDirIgnored,
} = require(path.join(REPO_ROOT, 'lib', 'tasks-embed'));
const { orderByDependencies } = require(path.join(REPO_ROOT, 'lib', 'task-payload'));

function fail(msg) {
  process.stderr.write(`write-tasks: ${msg}\n`);
  process.exit(1);
}

function readPayload(tasksJsonPath) {
  if (!fs.existsSync(tasksJsonPath)) {
    fail(`tasks JSON not found: ${tasksJsonPath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(tasksJsonPath, 'utf8'));
  } catch (err) {
    fail(`invalid JSON in ${tasksJsonPath}: ${err.message}`);
  }
}

// Schema validation, spec-field enforcement, then the dependency order check.
// Exits 1 on the first that fails.
function checkPayload(payload) {
  const result = validate('tasks', payload);
  if (!result.valid) {
    process.stderr.write('write-tasks: schema validation failed:\n');
    for (const e of result.errors) process.stderr.write(`  - ${e}\n`);
    process.exit(1);
  }

  // New task lists must be spec-driven: intent + behavior + acceptance per task.
  // (The schema keeps these optional so historical task files stay valid.)
  const spec = enforceSpecFields(payload);
  if (!spec.ok) {
    process.stderr.write('write-tasks: spec-field enforcement failed:\n');
    for (const e of spec.errors) process.stderr.write(`  - ${e}\n`);
    process.exit(1);
  }

  // The same dependency check pickup preflight runs: duplicate ids, unknown
  // dependsOn ids and cycles are rejected here, before the issue is written.
  try {
    orderByDependencies(payload.tasks);
  } catch (err) {
    fail(`dependency check failed: ${err.message}`);
  }
}

function check(tasksJsonPath) {
  if (!tasksJsonPath) fail('Usage: write-tasks.js --check <tasksJsonPath>');
  const payload = readPayload(tasksJsonPath);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail(`payload in ${tasksJsonPath} is not a JSON object`);
  }
  // The issue does not exist yet; a placeholder number satisfies the schema.
  if (payload.issueNumber === undefined) payload.issueNumber = 1;
  payload.$schemaVersion = payload.$schemaVersion || '1';
  checkPayload(payload);
  process.stderr.write(`write-tasks: ${tasksJsonPath} is valid (${(payload.tasks || []).length} tasks)\n`);
}

function main() {
  const [, , issueArg, tasksJsonPath] = process.argv;
  if (issueArg === '--check') return check(tasksJsonPath);
  if (!issueArg || !tasksJsonPath) {
    fail('Usage: write-tasks.js <issueNumber> <tasksJsonPath>');
  }

  const issueNumber = Number(issueArg);
  if (!Number.isFinite(issueNumber) || issueNumber <= 0) {
    fail(`invalid issueNumber: ${issueArg}`);
  }

  const payload = readPayload(tasksJsonPath);

  // Ensure the issueNumber is embedded in the payload.
  if (payload.issueNumber && payload.issueNumber !== issueNumber) {
    fail(`issueNumber mismatch: CLI ${issueNumber}, payload ${payload.issueNumber}`);
  }
  payload.issueNumber = issueNumber;
  payload.$schemaVersion = payload.$schemaVersion || '1';

  checkPayload(payload);

  const outDir = path.join(process.cwd(), '.envoy-tasks');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${issueNumber}.json`);
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n');
  ensureTasksDirIgnored(process.cwd());

  // stdout carries the issue-ready markdown (human section + recoverable block)
  // so brainstorm splices it into the issue body from this single source;
  // status goes to stderr to keep stdout clean for capture.
  process.stdout.write(renderTasksSection(payload));
  process.stdout.write('\n');
  process.stdout.write(renderEmbeddedBlock(payload));
  process.stdout.write('\n');
  process.stderr.write(`wrote ${path.relative(process.cwd(), outPath)} (${(payload.tasks || []).length} tasks)\n`);
}

if (require.main === module) main();

module.exports = { main };
