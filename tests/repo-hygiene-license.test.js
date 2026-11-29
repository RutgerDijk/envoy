#!/usr/bin/env node
// ABOUTME: Asserts the repo ships its MIT licence with the upstream notice and a README provenance line.
// ABOUTME: Asserts no .DS_Store is tracked and .gitignore lists .DS_Store (#100 task-1).
/**
 * Run: node tests/repo-hygiene-license.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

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

function read(rel) {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

const PERMISSION_START = 'Permission is hereby granted, free of charge, to any person obtaining a copy';
const WARRANTY_START = 'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR';

test('LICENSE exists', () => {
  assert.ok(read('LICENSE') !== null, 'LICENSE must exist at the repo root');
});

test('LICENSE has exactly two "Copyright (c)" lines', () => {
  const text = read('LICENSE') || '';
  const count = text.split('\n').filter((l) => l.includes('Copyright (c)')).length;
  assert.strictEqual(count, 2, `expected 2 "Copyright (c)" lines, got ${count}`);
});

test('LICENSE carries our copyright before the upstream section', () => {
  const text = read('LICENSE') || '';
  const ours = text.indexOf('Copyright (c) 2026 Rutger Dijkstra');
  const heading = text.indexOf('Portions derived from the upstream project');
  const upstream = text.indexOf('Copyright (c) 2025 Jesse Vincent');
  assert.ok(ours >= 0, 'missing our copyright line');
  assert.ok(heading > ours, 'upstream section heading must follow our copyright');
  assert.ok(upstream > heading, 'upstream notice must sit under the upstream heading');
});

test('LICENSE carries the MIT permission text in both sections', () => {
  const text = read('LICENSE') || '';
  const heading = text.indexOf('Portions derived from the upstream project');
  assert.ok(heading >= 0, 'missing upstream heading');
  for (const [label, part] of [['ours', text.slice(0, heading)], ['upstream', text.slice(heading)]]) {
    assert.ok(part.includes('MIT License'), `${label} section must say MIT License`);
    assert.ok(part.includes(PERMISSION_START), `${label} section must carry the permission text`);
    assert.ok(part.includes(WARRANTY_START), `${label} section must carry the warranty disclaimer`);
  }
});

test('README has a provenance sentence naming the upstream fork and LICENSE', () => {
  const text = read('README.md') || '';
  const line = text.split('\n').find((l) => /fork/i.test(l) && l.includes('github.com/obra/superpowers'));
  assert.ok(line, 'README must say Envoy began as a fork of github.com/obra/superpowers');
  assert.ok(/LICENSE/.test(line), 'the provenance sentence must point at LICENSE');
});

test('.gitignore contains a .DS_Store line', () => {
  const lines = (read('.gitignore') || '').split('\n').filter((l) => l === '.DS_Store');
  assert.strictEqual(lines.length, 1, '.gitignore must contain exactly one ".DS_Store" line');
});

test('git ls-files lists no .DS_Store', () => {
  const out = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
  const hits = out.split('\n').filter((p) => path.basename(p) === '.DS_Store');
  assert.deepStrictEqual(hits, [], `tracked .DS_Store paths: ${hits.join(', ')}`);
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
