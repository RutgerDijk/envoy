#!/usr/bin/env node
'use strict';

/**
 * Envoy eval harness.
 *
 * Runs scenario files (tests/evals/<skill>/scenarios.json) against
 * the skill's preflight.js inside a sandboxed temp directory.
 *
 * Exit codes:
 *   0  all scenarios passed (or all pending)
 *   1  at least one scenario failed
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..', '..');

function loadScenarios(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`scenarios file not found: ${file}`);
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`failed to parse JSON in ${file}: ${err.message}`);
  }
}

function writeFiles(sandbox, files) {
  for (const [relPath, content] of Object.entries(files || {})) {
    if (content === null || content === undefined) continue;
    const full = path.join(sandbox, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const str = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    fs.writeFileSync(full, str);
  }
}

// Git in the sandbox, isolated from the user's identity and signing config.
function sandboxGit(sandbox, args) {
  const r = spawnSync('git', [
    '-c', 'user.name=envoy-eval', '-c', 'user.email=envoy-eval@example.invalid',
    '-c', 'commit.gpgsign=false', ...args,
  ], {
    cwd: sandbox,
    encoding: 'utf8',
    // Ignore the user's global and system git config (hooks, templates, signing).
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.error}`);
}

// setup.files are written first. With setup.git true, they are committed as
// the base commit and setup.changes are committed on top, so a scenario can
// pass HEAD~1 as "the base before the task" (#101 task-4).
function applySetup(sandbox, setup) {
  if (!setup) return;
  writeFiles(sandbox, setup.files);
  if (!setup.git) return;
  sandboxGit(sandbox, ['init', '-q']);
  sandboxGit(sandbox, ['add', '-A']);
  sandboxGit(sandbox, ['commit', '-q', '--allow-empty', '-m', 'eval base']);
  writeFiles(sandbox, setup.changes);
  sandboxGit(sandbox, ['add', '-A']);
  sandboxGit(sandbox, ['commit', '-q', '--allow-empty', '-m', 'eval changes']);
}

function parseStatus(stdout) {
  const m = stdout.match(/^##\s*STATUS:\s*(ok|degraded|fatal)\b/mi);
  return m ? m[1].toLowerCase() : null;
}

function runPreflight(skill, sandbox, env, args = [], repoRoot = REPO_ROOT) {
  const preflight = path.join(repoRoot, 'skills', skill, 'preflight.js');
  if (!fs.existsSync(preflight)) {
    return { missing: true, preflightPath: preflight };
  }
  const r = spawnSync('node', [preflight, ...args], {
    cwd: sandbox,
    env: { ...process.env, ...env, ENVOY_REPO_ROOT: REPO_ROOT },
    encoding: 'utf8',
  });
  return {
    missing: false,
    exitCode: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
  };
}

function assertExpected(actual, expected, sandbox) {
  const errors = [];

  if (expected.status && actual.status !== expected.status) {
    errors.push(`status: expected ${expected.status}, got ${actual.status || 'null'}`);
  }

  if (expected.stdout_matches) {
    const re = new RegExp(expected.stdout_matches);
    if (!re.test(actual.stdout || '')) {
      errors.push(`stdout did not match /${expected.stdout_matches}/`);
    }
  }

  if (Array.isArray(expected.artifacts_created)) {
    for (const rel of expected.artifacts_created) {
      const p = path.join(sandbox, rel);
      if (!fs.existsSync(p)) {
        errors.push(`expected artifact not created: ${rel}`);
      }
    }
  }

  if (Array.isArray(expected.artifacts_missing)) {
    for (const rel of expected.artifacts_missing) {
      const p = path.join(sandbox, rel);
      if (fs.existsSync(p)) {
        errors.push(`unexpected artifact present: ${rel}`);
      }
    }
  }

  if (typeof expected.exit_code === 'number' && actual.exitCode !== expected.exit_code) {
    errors.push(`exit_code: expected ${expected.exit_code}, got ${actual.exitCode}`);
  }

  return { passed: errors.length === 0, errors };
}

function runScenario({ skill, scenario, repoRoot }) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `eval-${skill}-`));
  try {
    applySetup(sandbox, scenario.setup);
    const r = runPreflight(skill, sandbox, scenario.env || {}, scenario.args || []);
    if (r.missing) {
      return {
        status: 'pending',
        message: `preflight.js not found at ${r.preflightPath} (scenario pending implementation)`,
      };
    }
    const actual = {
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: r.exitCode,
      status: parseStatus(r.stdout),
      artifacts_created: [],
    };
    const verdict = assertExpected(actual, scenario.expected || {}, sandbox);
    return {
      status: verdict.passed ? 'passed' : 'failed',
      errors: verdict.errors,
      stdout: r.stdout,
      stderr: r.stderr,
    };
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

function runAllForSkill(skill) {
  const file = path.join(__dirname, skill, 'scenarios.json');
  const data = loadScenarios(file);
  const results = [];
  for (const scenario of data.scenarios) {
    const r = runScenario({ skill, scenario, repoRoot: REPO_ROOT });
    results.push({ name: scenario.name, ...r });
  }
  return results;
}

function printResults(skill, results) {
  process.stdout.write(`\n== ${skill} ==\n`);
  let pass = 0, fail = 0, pend = 0;
  for (const r of results) {
    if (r.status === 'passed') { pass++; process.stdout.write(`  \x1b[32m✓\x1b[0m ${r.name}\n`); }
    else if (r.status === 'pending') { pend++; process.stdout.write(`  \x1b[33m⋯\x1b[0m ${r.name} (pending: ${r.message})\n`); }
    else { fail++; process.stdout.write(`  \x1b[31m✗\x1b[0m ${r.name}\n`); r.errors.forEach(e => process.stdout.write(`      - ${e}\n`)); }
  }
  return { pass, fail, pend };
}

// Every folder under tests/evals/ that holds a scenarios.json.
function defaultSkills() {
  return fs.readdirSync(__dirname)
    .filter((d) => fs.existsSync(path.join(__dirname, d, 'scenarios.json')))
    .sort();
}

function main(argv) {
  const args = argv.slice(2);
  const skillFlagIdx = args.indexOf('--skill');
  const skills = skillFlagIdx >= 0
    ? [args[skillFlagIdx + 1]]
    : defaultSkills();

  let totalFail = 0;
  for (const skill of skills) {
    try {
      const results = runAllForSkill(skill);
      const { fail } = printResults(skill, results);
      totalFail += fail;
    } catch (err) {
      process.stderr.write(`error running ${skill}: ${err.message}\n`);
      totalFail += 1;
    }
  }
  return totalFail === 0 ? 0 : 1;
}

module.exports = {
  defaultSkills,
  loadScenarios,
  applySetup,
  parseStatus,
  runPreflight,
  runScenario,
  runAllForSkill,
  assertExpected,
};

if (require.main === module) {
  process.exit(main(process.argv));
}
