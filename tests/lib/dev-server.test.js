#!/usr/bin/env node
/**
 * dev-server — Test Suite.
 *
 * Run: node tests/lib/dev-server.test.js
 *
 * Backs skills/visual-review's Step 1 auto-start logic: detect how to start
 * a target repo's dev server (package.json scripts, with an
 * .envoy/visual.json override), wait for it to become ready, and manage the
 * spawned process's lifecycle.
 *
 * detectStartCommand is pure (fs reads only, fixture dirs, no process
 * spawning). waitForReady is tested against a real scratch HTTP server
 * (more reliable than mocking the http module — matches how this repo
 * favors real-but-scoped integration over deep mocking, see
 * repo-hygiene.test.js's scratch-git-repo pattern). startServer/stopServer
 * are thin process-management wrappers, exercised against a real short-lived
 * child process.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

let passed = 0;
let failed = 0;
const asyncTests = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  \x1b[32m✓\x1b[0m ${name}\n`);
  } catch (err) {
    failed++;
    process.stdout.write(`  \x1b[31m✗\x1b[0m ${name}\n    ${err.message}\n`);
  }
}

function testAsync(name, fn) {
  asyncTests.push(async () => {
    try {
      await fn();
      passed++;
      process.stdout.write(`  \x1b[32m✓\x1b[0m ${name}\n`);
    } catch (err) {
      failed++;
      process.stdout.write(`  \x1b[31m✗\x1b[0m ${name}\n    ${err.message}\n`);
    }
  });
}

const LIB = path.join(__dirname, '..', '..', 'lib');
const {
  detectStartCommand,
  waitForReady,
  startServer,
  stopServer,
  resolveUrl,
} = require(path.join(LIB, 'dev-server'));
const { spawnSync, execFile } = require('child_process');

const tmpRoots = [];
function makeTmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-server-'));
  tmpRoots.push(d);
  return d;
}

// ---------------------------------------------------------------------------
// detectStartCommand — pure, fixture-based
// ---------------------------------------------------------------------------

test('detectStartCommand: prefers "dev" script over "start" when both exist', () => {
  const dir = makeTmpDir();
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ scripts: { dev: 'vite', start: 'node server.js' } }),
  );
  const result = detectStartCommand(dir);
  assert.deepStrictEqual(result, { command: 'npm run dev', cwd: dir, url: null });
});

test('detectStartCommand: falls back to "start" script when no "dev" script', () => {
  const dir = makeTmpDir();
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ scripts: { start: 'node server.js' } }),
  );
  const result = detectStartCommand(dir);
  assert.deepStrictEqual(result, { command: 'npm run start', cwd: dir, url: null });
});

test('detectStartCommand: returns null when no package.json and no override', () => {
  const dir = makeTmpDir();
  const result = detectStartCommand(dir);
  assert.strictEqual(result, null);
});

test('detectStartCommand: returns null when package.json has no dev/start scripts', () => {
  const dir = makeTmpDir();
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ scripts: { test: 'jest' } }),
  );
  const result = detectStartCommand(dir);
  assert.strictEqual(result, null);
});

test('detectStartCommand: .envoy/visual.json override wins over package.json', () => {
  const dir = makeTmpDir();
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ scripts: { dev: 'vite' } }),
  );
  fs.mkdirSync(path.join(dir, '.envoy'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.envoy', 'visual.json'),
    JSON.stringify({ command: 'npm run custom-dev', url: 'http://localhost:3000', cwd: 'frontend' }),
  );
  const result = detectStartCommand(dir);
  assert.deepStrictEqual(result, {
    command: 'npm run custom-dev',
    cwd: path.join(dir, 'frontend'),
    url: 'http://localhost:3000',
  });
});

test('detectStartCommand: override without cwd defaults cwd to the given dir', () => {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, '.envoy'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.envoy', 'visual.json'),
    JSON.stringify({ command: 'npm run custom-dev', url: 'http://localhost:3000' }),
  );
  const result = detectStartCommand(dir);
  assert.deepStrictEqual(result, {
    command: 'npm run custom-dev',
    cwd: dir,
    url: 'http://localhost:3000',
  });
});

// ---------------------------------------------------------------------------
// resolveUrl — override url, then a port from the script or the vite/next
// config, then the first common port that answers a GET, else null (#100 task-24)
// ---------------------------------------------------------------------------

const NO_PROBE = { probe: () => false };

function writeJson(dir, rel, obj) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), JSON.stringify(obj));
}

test('resolveUrl: the .envoy/visual.json url wins, even without a command', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite --port 4000' } });
  writeJson(dir, '.envoy/visual.json', { url: 'http://localhost:9999/app' });
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:9999/app');
});

for (const [script, port] of [
  ['vite --port 3001', 3001],
  ['vite --port=3002', 3002],
  ['next dev -p 3003', 3003],
  ['PORT=3004 react-scripts start', 3004],
]) {
  test(`resolveUrl: reads the port from the dev script \`${script}\``, () => {
    const dir = makeTmpDir();
    writeJson(dir, 'package.json', { scripts: { dev: script } });
    assert.strictEqual(resolveUrl(dir, NO_PROBE), `http://localhost:${port}`);
  });
}

test('resolveUrl: reads the port from the start script when there is no dev script', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { start: 'serve -p 4321' } });
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:4321');
});

test('resolveUrl: reads server.port from vite.config.ts', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite' } });
  fs.writeFileSync(path.join(dir, 'vite.config.ts'),
    "import { defineConfig } from 'vite';\nexport default defineConfig({\n  server: {\n    host: true,\n    port: 4173,\n  },\n});\n");
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:4173');
});

test('resolveUrl: vite server.port skips a nested hmr.port and a proxy block before it', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite' } });
  fs.writeFileSync(path.join(dir, 'vite.config.js'),
    "export default {\n  server: {\n    hmr: { port: 24678 },\n    proxy: { '/api': { target: 'http://localhost:8080' } },\n    port: 4400,\n  },\n};\n");
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:4400');
});

// A framework default port (Vite 5173, Next 3000) is a guess, so it is
// probed like a common port; an explicit script/vite port is not (#100 review-fix).
function probeOnly(...answering) {
  const asked = [];
  const probe = (u) => { asked.push(u); return answering.includes(u); };
  return { probe, asked };
}

test('resolveUrl: a vite dev script without a port means Vite default 5173 when it answers', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite' } });
  const p = probeOnly('http://localhost:5173');
  assert.strictEqual(resolveUrl(dir, { probe: p.probe, ports: [1111] }), 'http://localhost:5173');
  assert.deepStrictEqual(p.asked, ['http://localhost:5173']);
});

test('resolveUrl: a vite.config without server.port means Vite default 5173 when it answers', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'run-p dev:*' } });
  fs.writeFileSync(path.join(dir, 'vite.config.ts'), 'export default { plugins: [] };\n');
  assert.strictEqual(resolveUrl(dir, probeOnly('http://localhost:5173')), 'http://localhost:5173');
});

test('resolveUrl: a next dev script without a port flag means Next default 3000 when it answers', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'next dev' } });
  fs.writeFileSync(path.join(dir, 'next.config.js'), 'module.exports = {};\n');
  assert.strictEqual(resolveUrl(dir, probeOnly('http://localhost:3000')), 'http://localhost:3000');
});

test('resolveUrl: a Vite default port that does not answer falls through to the common ports', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite' } });
  const p = probeOnly('http://localhost:2222');
  assert.strictEqual(resolveUrl(dir, { probe: p.probe, ports: [5173, 1111, 2222] }), 'http://localhost:2222');
  assert.deepStrictEqual(p.asked, ['http://localhost:5173', 'http://localhost:1111', 'http://localhost:2222'],
    'the failed default is not probed a second time');
});

test('resolveUrl: a Next default port that does not answer, and no common port answering, gives null', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'next dev' } });
  assert.strictEqual(resolveUrl(dir, { probe: () => false, ports: [1111] }), null);
});

test('resolveUrl: an explicit script port or vite server.port is returned without a probe', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite --port 3001' } });
  const p = probeOnly();
  assert.strictEqual(resolveUrl(dir, p), 'http://localhost:3001');
  const dir2 = makeTmpDir();
  writeJson(dir2, 'package.json', { scripts: { dev: 'vite' } });
  fs.writeFileSync(path.join(dir2, 'vite.config.js'), 'export default { server: { port: 4401 } };\n');
  assert.strictEqual(resolveUrl(dir2, p), 'http://localhost:4401');
  assert.deepStrictEqual(p.asked, []);
});

test('resolveUrl: searches the override cwd subdirectory (monorepo)', () => {
  const dir = makeTmpDir();
  writeJson(dir, '.envoy/visual.json', { command: 'npm run dev', cwd: 'frontend' });
  writeJson(dir, 'frontend/package.json', { scripts: { dev: 'vite --port 5555' } });
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:5555');
});

// An override cwd outside the repo root is ignored, with no throw (#100 review-fix).
for (const outside of ['../outside', '/']) {
  test(`resolveUrl: an override cwd ${JSON.stringify(outside)} outside the repo root is ignored`, () => {
    const parent = makeTmpDir();
    const dir = path.join(parent, 'repo');
    writeJson(parent, 'outside/package.json', { scripts: { dev: 'vite --port 6001' } });
    writeJson(dir, '.envoy/visual.json', { command: 'npm run dev', cwd: outside });
    writeJson(dir, 'package.json', { scripts: { dev: 'vite --port 6002' } });
    assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:6002');
  });

  test(`detectStartCommand: an override cwd ${JSON.stringify(outside)} outside the repo root falls back to the root`, () => {
    const parent = makeTmpDir();
    const dir = path.join(parent, 'repo');
    fs.mkdirSync(path.join(parent, 'outside'), { recursive: true });
    writeJson(dir, '.envoy/visual.json', { command: 'npm run dev', cwd: outside });
    assert.deepStrictEqual(detectStartCommand(dir), { command: 'npm run dev', cwd: dir, url: null });
  });
}

test('resolveUrl: an override cwd that is a symlink to outside the repo root is ignored', () => {
  const parent = makeTmpDir();
  const dir = path.join(parent, 'repo');
  writeJson(parent, 'outside/package.json', { scripts: { dev: 'vite --port 6003' } });
  writeJson(dir, 'package.json', { scripts: { dev: 'vite --port 6004' } });
  fs.symlinkSync(path.join(parent, 'outside'), path.join(dir, 'link'));
  writeJson(dir, '.envoy/visual.json', { command: 'npm run dev', cwd: 'link' });
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:6004');
  assert.strictEqual(detectStartCommand(dir).cwd, dir);
});

test('resolveUrl: an override cwd inside the repo root that does not exist yet is kept', () => {
  const dir = makeTmpDir();
  writeJson(dir, '.envoy/visual.json', { command: 'npm run dev', cwd: 'apps/./web' });
  assert.strictEqual(detectStartCommand(dir).cwd, path.join(dir, 'apps', 'web'));
});

for (const bad of ['-K/x', 'file:///etc/passwd', 'localhost:3000', 'javascript:alert(1)']) {
  test(`resolveUrl: ignores a non-http(s) override url ${JSON.stringify(bad)} and continues the order`, () => {
    const dir = makeTmpDir();
    writeJson(dir, '.envoy/visual.json', { url: bad });
    writeJson(dir, 'package.json', { scripts: { dev: 'vite --port 3010' } });
    assert.strictEqual(resolveUrl(dir, NO_PROBE), 'http://localhost:3010');
  });
}

test('resolveUrl: accepts an https override url, any case', () => {
  const dir = makeTmpDir();
  writeJson(dir, '.envoy/visual.json', { url: 'HTTPS://app.local:8443/' });
  assert.strictEqual(resolveUrl(dir, NO_PROBE), 'HTTPS://app.local:8443/');
});

test('lib source: both curl calls pass -- before the url, use os.devNull, and isAlreadyRunning has --max-time 3', () => {
  const src = fs.readFileSync(path.join(LIB, 'dev-server.js'), 'utf8');
  const calls = src.match(/execFileSync\('curl',\s*\[[^\]]*\]/g) || [];
  assert.strictEqual(calls.length, 2, `two curl calls: ${calls.join(' | ')}`);
  for (const c of calls) {
    assert.ok(/'--',\s*url\s*\]$/.test(c), `-- before url: ${c}`);
    assert.ok(/os\.devNull/.test(c) && !/\/dev\/null/.test(c), `os.devNull: ${c}`);
  }
  const already = src.slice(src.indexOf('function isAlreadyRunning'));
  assert.ok(/execFileSync\('curl',\s*\[[^\]]*'--max-time',\s*'3'/.test(already), 'isAlreadyRunning passes --max-time 3');
  assert.ok(!/^\s{4,}\/\/ returns it even without a command/m.test(src), 'header comment wrap keeps the " * " prefix');
});

test('resolveUrl: falls back to the first common port the probe says answers', () => {
  const dir = makeTmpDir();
  const asked = [];
  const url = resolveUrl(dir, { ports: [1111, 2222, 3333], probe: (u) => { asked.push(u); return u.endsWith(':2222'); } });
  assert.strictEqual(url, 'http://localhost:2222');
  assert.deepStrictEqual(asked, ['http://localhost:1111', 'http://localhost:2222']);
});

test('resolveUrl: returns null when nothing is configured and no port answers', () => {
  const dir = makeTmpDir();
  assert.strictEqual(resolveUrl(dir, NO_PROBE), null);
});

testAsync('resolveUrl: the default probe finds a real throwaway server', async () => {
  const dir = makeTmpDir();
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    // The default probe is sync; run it in an async child so this
    // process's event loop stays free to answer.
    const out = await new Promise((resolve) => execFile(process.execPath, ['-e',
      `console.log(require(${JSON.stringify(path.join(LIB, 'dev-server'))}).resolveUrl(process.argv[1], { ports: [1, ${port}] }))`, dir],
    (err, stdout, stderr) => resolve({ stdout: String(stdout), stderr: String(stderr) })));
    assert.strictEqual(out.stdout.trim(), `http://localhost:${port}`, out.stderr);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI: `node lib/dev-server.js url` prints the resolved url and exits 0', () => {
  const dir = makeTmpDir();
  writeJson(dir, '.envoy/visual.json', { url: 'http://localhost:7777' });
  const res = spawnSync(process.execPath, [path.join(LIB, 'dev-server.js'), 'url'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'http://localhost:7777');
});

test('CLI: any other usage exits 2', () => {
  const res = spawnSync(process.execPath, [path.join(LIB, 'dev-server.js'), 'bogus'], { encoding: 'utf8' });
  assert.strictEqual(res.status, 2);
});

// visual-review starts the server itself, so it asks for the framework
// default even when nothing answers there yet (#100 review-fix).
test('resolveUrl: allowUnprobedDefault returns the Vite or Next default port that does not answer', () => {
  const vite = makeTmpDir();
  writeJson(vite, 'package.json', { scripts: { dev: 'vite' } });
  assert.strictEqual(resolveUrl(vite, { probe: () => false, ports: [1111], allowUnprobedDefault: true }), 'http://localhost:5173');
  const next = makeTmpDir();
  writeJson(next, 'package.json', { scripts: { dev: 'next dev' } });
  assert.strictEqual(resolveUrl(next, { probe: () => false, ports: [1111], allowUnprobedDefault: true }), 'http://localhost:3000');
  const plain = makeTmpDir();
  assert.strictEqual(resolveUrl(plain, { probe: () => false, ports: [1111], allowUnprobedDefault: true }), null,
    'no framework default, no answering port: still null');
});

test('CLI: `url --allow-default` prints the Vite default port with no server running', () => {
  const dir = makeTmpDir();
  writeJson(dir, 'package.json', { scripts: { dev: 'vite' } });
  const res = spawnSync(process.execPath, [path.join(LIB, 'dev-server.js'), 'url', '--allow-default'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'http://localhost:5173');
});

for (const extra of [['url', '--bogus'], ['url', '--allow-default', 'x'], ['--allow-default'], ['url', 'url']]) {
  test(`CLI: ${JSON.stringify(extra)} exits 2`, () => {
    const res = spawnSync(process.execPath, [path.join(LIB, 'dev-server.js'), ...extra], { cwd: makeTmpDir(), encoding: 'utf8' });
    assert.strictEqual(res.status, 2, res.stdout);
  });
}

// ---------------------------------------------------------------------------
// waitForReady — integration-style, real scratch HTTP server
// ---------------------------------------------------------------------------

testAsync('waitForReady: resolves true once the server starts responding', async () => {
  const port = 34567;
  let server;
  const delayMs = 300;
  setTimeout(() => {
    server = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
    server.listen(port);
  }, delayMs);

  const ready = await waitForReady(`http://localhost:${port}`, 5000);
  assert.strictEqual(ready, true);
  if (server) await new Promise((resolve) => server.close(resolve));
});

testAsync('waitForReady: resolves false when timeout elapses with nothing listening', async () => {
  const ready = await waitForReady('http://localhost:34568', 300);
  assert.strictEqual(ready, false);
});

// ---------------------------------------------------------------------------
// startServer / stopServer — thin process-management wrappers
// ---------------------------------------------------------------------------

testAsync('startServer: spawns a detached process and returns its pid', async () => {
  const dir = makeTmpDir();
  const child = startServer('sleep 5', dir);
  assert.ok(child.pid > 0);
  stopServer(child.pid);
});

testAsync('stopServer: killing an already-dead pid does not throw', async () => {
  const dir = makeTmpDir();
  const child = startServer('true', dir);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.doesNotThrow(() => stopServer(child.pid));
});

async function main() {
  for (const t of asyncTests) await t();

  for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }

  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
