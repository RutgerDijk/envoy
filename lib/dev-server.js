'use strict';

/**
 * Dev-server detection/start/stop logic for skills/visual-review.
 *
 * Envoy is a generic plugin (per CLAUDE.md) — it must not hardcode a
 * dotnet/React layout. This module detects how to start whatever dev
 * server a consumer repo has (via package.json scripts, or an explicit
 * `.envoy/visual.json` override for monorepos/custom setups), waits for it
 * to come up, and provides thin process-management wrappers so
 * visual-review can start a server it doesn't have and stop only the one
 * it started.
 *
 * Design: detectStartCommand is pure w.r.t. the fixture directory contents
 * (fs reads only, no process spawning) and unit-testable without spawning
 * anything. waitForReady/startServer/stopServer are the impure edges —
 * network polling and child-process management — kept thin so the actual
 * decision (which command to run) stays in the pure function.
 *
 * `.envoy/visual.json` override shape:
 *   {
 *     "command": "npm run custom-dev",   // shell command to start the server
 *     "url": "http://localhost:3000",    // URL to poll for readiness; resolveUrl
 *                                        // returns it even without a command
 *                                        // (http:// or https:// only)
 *     "cwd": "frontend"                  // optional, relative to repo root;
 *                                        // defaults to repo root (monorepo support);
 *                                        // a cwd outside the repo root is ignored
 *   }
 *
 * CLI: `node lib/dev-server.js url [--allow-default]` prints
 * resolveUrl(process.cwd()), or an empty line when no URL is found.
 * `--allow-default` sets allowUnprobedDefault (visual-review, which starts
 * the server itself).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, execFileSync } = require('child_process');

/**
 * Real path of p, or of its nearest existing ancestor joined with the rest
 * when p does not exist yet.
 * @param {string} p - absolute path
 * @returns {string}
 */
function realish(p) {
  try {
    return fs.realpathSync(p);
  } catch (_err) {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realish(parent), path.basename(p));
  }
}

/**
 * The `.envoy/visual.json` `cwd` as an absolute directory, or the repo root
 * when it is unset or resolves outside the root (`../x`, an absolute path,
 * a symlink out of the repo). Never throws.
 * @param {string} cwd - repo root
 * @param {unknown} rel - override cwd
 * @returns {string}
 */
function overrideDir(cwd, rel) {
  if (typeof rel !== 'string' || !rel) return cwd;
  const target = path.resolve(cwd, rel);
  const fromRoot = path.relative(realish(path.resolve(cwd)), realish(target));
  const inside = fromRoot === '' || (fromRoot !== '..' && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot));
  return inside ? target : cwd;
}

/**
 * Detect the command to start a dev server for the given repo root.
 *
 * Precedence: `.envoy/visual.json` override, then package.json `scripts.dev`
 * (preferred — "dev" is the conventional script name for local development
 * servers in the Vite/Next/CRA ecosystem, whereas "start" often means
 * "run the production build"), then `scripts.start` as a fallback.
 *
 * @param {string} cwd - repo root to inspect
 * @returns {{command: string, cwd: string, url: string|null}|null}
 */
function detectStartCommand(cwd) {
  const overridePath = path.join(cwd, '.envoy', 'visual.json');
  if (fs.existsSync(overridePath)) {
    let override;
    try {
      override = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
    } catch (_err) {
      override = null;
    }
    if (override && override.command) {
      return {
        command: override.command,
        cwd: overrideDir(cwd, override.cwd),
        url: override.url || null,
      };
    }
  }

  const pkgPath = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (_err) {
    return null;
  }

  const scripts = pkg.scripts || {};
  if (scripts.dev) {
    return { command: 'npm run dev', cwd, url: null };
  }
  if (scripts.start) {
    return { command: 'npm run start', cwd, url: null };
  }
  return null;
}

/**
 * Poll a URL until it responds or the timeout elapses.
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<boolean>} true once responding, false on timeout
 */
function waitForReady(url, timeoutMs = 90000) {
  const pollIntervalMs = 500;
  const client = url.startsWith('https:') ? https : http;
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve) => {
    function attempt() {
      const req = client.get(url, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() >= deadline) {
          resolve(false);
        } else {
          setTimeout(attempt, pollIntervalMs);
        }
      });
      req.setTimeout(pollIntervalMs, () => {
        req.destroy();
      });
    }
    attempt();
  });
}

/**
 * Start a dev server as a detached child process.
 * @param {string} command - shell command to run
 * @param {string} cwd - working directory
 * @returns {import('child_process').ChildProcess}
 */
function startServer(command, cwd) {
  const child = spawn(command, {
    cwd,
    shell: true,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return child;
}

/**
 * Stop a server previously started by startServer. Never throws — killing
 * an already-dead or nonexistent pid is a no-op.
 * @param {number} pid
 */
function stopServer(pid) {
  if (!pid) return;
  try {
    // Negative pid targets the process group (we spawned detached).
    process.kill(-pid, 'SIGTERM');
  } catch (_err) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (_err2) {
      // already dead — nothing to do
    }
  }
}

/**
 * Write the "we started this" marker so cleanup only ever kills a server
 * this skill itself spawned, never a pre-existing one the user had running.
 * @param {string} cwd - repo root (marker lives at <cwd>/.envoy/visual-review/server.pid)
 * @param {number} pid
 */
function writePidFile(cwd, pid) {
  const dir = path.join(cwd, '.envoy', 'visual-review');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.pid'), String(pid));
}

/**
 * Read back the "we started this" marker, if present.
 * @param {string} cwd
 * @returns {number|null}
 */
function readPidFile(cwd) {
  const pidPath = path.join(cwd, '.envoy', 'visual-review', 'server.pid');
  if (!fs.existsSync(pidPath)) return null;
  const raw = fs.readFileSync(pidPath, 'utf8').trim();
  const pid = parseInt(raw, 10);
  return Number.isNaN(pid) ? null : pid;
}

/**
 * Remove the "we started this" marker after a successful stop.
 * @param {string} cwd
 */
function clearPidFile(cwd) {
  const pidPath = path.join(cwd, '.envoy', 'visual-review', 'server.pid');
  try {
    fs.unlinkSync(pidPath);
  } catch (_err) {
    // already gone — fine
  }
}

/**
 * Check whether a URL is already responding (synchronous, single attempt).
 * Used to decide whether we need to start anything at all.
 * @param {string} url
 * @returns {boolean}
 */
function isAlreadyRunning(url) {
  try {
    // Args array, no shell: the url is never interpolated into a command.
    // `--` ends curl's options, so a url starting with `-` is never a flag.
    execFileSync('curl', ['-sf', '-o', os.devNull, '--max-time', '3', '--', url], { stdio: 'ignore' });
    return true;
  } catch (_err) {
    return false;
  }
}

const HTTP_URL = /^https?:\/\//i;

/** Common dev-server ports, probed in this order when nothing is configured. */
const COMMON_PORTS = [5173, 3000, 8080, 4200, 8000];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_err) {
    return null;
  }
}

/**
 * Read a port from a package.json script: `--port 3000`, `--port=3000`,
 * `-p 3000` or a leading `PORT=3000`.
 * @param {string} script
 * @returns {number|null}
 */
function portFromScript(script) {
  if (typeof script !== 'string') return null;
  const m = script.match(/(?:--port[=\s]+|(?:^|\s)-p\s+|(?:^|\s)PORT=)(\d{2,5})\b/);
  return m ? Number(m[1]) : null;
}

const VITE_CONFIGS = ['vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'];
const NEXT_DEFAULT_PORT = 3000;
const VITE_DEFAULT_PORT = 5173;
const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs'];

/**
 * Read a dev-server port from one directory: the dev (then start) script's
 * port flag, then vite.config.* `server: { port: N }` (both explicit: the
 * user configured them), then Next's default 3000 when the dev/start script
 * runs `next` or a next.config.* exists (Next has no port setting in its
 * config; it takes `-p` on the CLI, which the script check above already
 * reads), then Vite's default 5173 when the script runs `vite` or a
 * vite.config.* exists (both defaults: a guess, so resolveUrl probes them).
 * @param {string} dir
 * @returns {{port: number, explicit: boolean}|null}
 */
function configuredPort(dir) {
  const pkg = readJson(path.join(dir, 'package.json'));
  const scripts = (pkg && pkg.scripts) || {};
  const devScripts = [scripts.dev, scripts.start].filter((x) => typeof x === 'string');
  for (const script of devScripts) {
    const port = portFromScript(script);
    if (port) return { port, explicit: true };
  }
  let hasViteConfig = false;
  for (const name of VITE_CONFIGS) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    hasViteConfig = true;
    const port = viteServerPort(fs.readFileSync(file, 'utf8'));
    if (port) return { port, explicit: true };
  }
  const runsNext = devScripts.some((s) => /(?:^|[\s;&|])next(?:\s|$)/.test(s));
  if (runsNext || NEXT_CONFIGS.some((n) => fs.existsSync(path.join(dir, n)))) return { port: NEXT_DEFAULT_PORT, explicit: false };
  const runsVite = devScripts.some((s) => /(?:^|[\s;&|])vite(?:\s|$)/.test(s));
  if (runsVite || hasViteConfig) return { port: VITE_DEFAULT_PORT, explicit: false };
  return null;
}

/**
 * Read `server: { port: N }` from a vite config's text. Only the top level
 * of the server block counts, so `hmr: { port }` or a `proxy: {...}` block
 * is skipped. A text scan, not a parser: a port held in a variable is missed.
 * @param {string} text
 * @returns {number|null}
 */
function viteServerPort(text) {
  const start = text.search(/\bserver\s*:\s*\{/);
  if (start === -1) return null;
  let i = text.indexOf('{', start) + 1;
  let depth = 1;
  let top = '';
  for (; i < text.length && depth > 0; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (depth === 1) top += ch;
  }
  const m = top.match(/(?:^|[\s,])port\s*:\s*(\d{2,5})\b/);
  return m ? Number(m[1]) : null;
}

/**
 * Default probe: does the url answer a GET with any HTTP response? Sync,
 * ~1s timeout, curl through an args array (no shell).
 * @param {string} url
 * @returns {boolean}
 */
function probeUrl(url) {
  try {
    execFileSync('curl', ['-s', '-o', os.devNull, '--max-time', '1', '--', url], { stdio: 'ignore' });
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * Resolve the URL of the consumer repo's dev server. Synchronous.
 *
 * Order: the `.envoy/visual.json` `url` (with or without a `command`); then
 * `http://localhost:<port>` with the port read from the override `cwd`
 * subdirectory (ignored when outside the repo root), then the repo root
 * (see configuredPort); then the first of the common ports that answers a
 * GET; else null. A port read explicitly from a script or a vite
 * `server.port` is returned unprobed (the user configured it). A Vite
 * (5173) or Next (3000) framework default is a guess: it is returned only
 * when the probe says it answers, else the order continues (a default
 * that did not answer is not probed again among the common ports). With
 * `allowUnprobedDefault`, a framework default is returned without a probe,
 * for a caller that starts the server itself when it is down.
 *
 * @param {string} cwd - repo root
 * @param {{probe?: (url: string) => boolean, ports?: number[], allowUnprobedDefault?: boolean}} [opts] -
 *   injectable probe and port list (tests); allowUnprobedDefault returns a
 *   Vite/Next default port even when nothing answers there
 * @returns {string|null}
 */
function resolveUrl(cwd, opts = {}) {
  const probe = opts.probe || probeUrl;
  const ports = opts.ports || COMMON_PORTS;
  const override = readJson(path.join(cwd, '.envoy', 'visual.json'));
  // Only an http(s) url is taken; anything else (a `-K` flag, file://, a
  // bare host) is ignored and the order continues.
  if (override && typeof override.url === 'string' && HTTP_URL.test(override.url)) return override.url;

  const dirs = [];
  const sub = overrideDir(cwd, override && override.cwd);
  if (sub !== cwd) dirs.push(sub);
  dirs.push(cwd);
  const probed = new Set();
  for (const dir of dirs) {
    const found = configuredPort(dir);
    if (!found) continue;
    const url = `http://localhost:${found.port}`;
    if (found.explicit || opts.allowUnprobedDefault) return url;
    if (probed.has(url)) continue;
    probed.add(url);
    if (probe(url)) return url;
  }

  for (const port of ports) {
    const url = `http://localhost:${port}`;
    if (probed.has(url)) continue;
    if (probe(url)) return url;
  }
  return null;
}

module.exports = {
  detectStartCommand,
  waitForReady,
  startServer,
  stopServer,
  writePidFile,
  readPidFile,
  clearPidFile,
  isAlreadyRunning,
  resolveUrl,
  COMMON_PORTS,
};

// CLI: `node lib/dev-server.js url [--allow-default]` prints the resolved url
// (an empty line on null) and exits 0. Any other usage exits 2.
if (require.main === module) {
  const args = process.argv.slice(2);
  const allowDefault = args.length === 2 && args[1] === '--allow-default';
  if (args[0] === 'url' && (args.length === 1 || allowDefault)) {
    process.stdout.write(`${resolveUrl(process.cwd(), { allowUnprobedDefault: allowDefault }) || ''}\n`);
    process.exit(0);
  }
  process.stderr.write('usage: node lib/dev-server.js url [--allow-default]\n');
  process.exit(2);
}
