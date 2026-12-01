/**
 * Worktree State
 *
 * Fixes the #1560 worktree-state race: when a feature worktree is created,
 * Envoy runtime state (.envoy/) must live inside that worktree, not in the
 * main checkout where a concurrent session could read or clobber it.
 *
 * Provides migrateEnvoyState (relocate .envoy/ main -> worktree) and
 * assertInWorktree (guard that the process is running in the expected,
 * git-registered worktree), plus uncommittedChanges / assertRemovable and a
 * small CLI so skills list what `git worktree remove --force` would destroy
 * before they ask the user (#100 task-7). Zero dependencies — node builtins
 * only.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * Move the `.envoy/` directory from `mainDir` into `worktreeDir`.
 *
 * - If `mainDir/.envoy` exists, it is relocated so that `worktreeDir/.envoy`
 *   holds its contents and `mainDir/.envoy` no longer exists.
 * - Pre-existing-target policy: **replace**. If `worktreeDir/.envoy` already
 *   exists it is removed first, then the source directory takes its place.
 *   This is the simplest correct behavior — the worktree's freshly-migrated
 *   state is authoritative for that worktree; a stale target would otherwise
 *   reintroduce exactly the cross-checkout leakage this function prevents.
 * - If `mainDir/.envoy` does not exist, this is a no-op and does not throw.
 * - Uses `fs.renameSync`; on a cross-device error (EXDEV) it falls back to a
 *   recursive copy followed by `fs.rmSync` of the source.
 *
 * @param {string} mainDir - Path to the main checkout.
 * @param {string} worktreeDir - Path to the target worktree.
 * @returns {void}
 */
function migrateEnvoyState(mainDir, worktreeDir) {
  const source = path.join(mainDir, '.envoy');
  const target = path.join(worktreeDir, '.envoy');

  if (!fs.existsSync(source)) return;

  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });

  try {
    fs.renameSync(source, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.cpSync(source, target, { recursive: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
}

/**
 * List absolute paths of all git-registered worktrees.
 * Parses `git worktree list --porcelain` from the given directory.
 * @param {string} cwd - Directory to run git from.
 * @returns {string[]} Worktree root paths (as reported by git).
 */
function gitWorktreePaths(cwd) {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd,
    encoding: 'utf8',
  });
  return out
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
}

/**
 * Resolve a path to its absolute, symlink-free real path when it exists,
 * falling back to a plain absolute resolution when it does not.
 * @param {string} p
 * @returns {string}
 */
function realAbs(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch (_err) {
    return abs;
  }
}

/**
 * Assert that the current process is running inside `expectedWorktree`.
 *
 * Contract: returns normally on a match; throws an Error on any mismatch.
 * Callers that want a hard stop can wrap the call and `process.exit(1)` in the
 * catch — this function never exits the process itself, which keeps it unit
 * testable.
 *
 * Two conditions must both hold:
 *   1. `cwd` resolves to the same real path as `expectedWorktree`.
 *   2. `expectedWorktree` is a git-registered worktree per `listWorktrees()`.
 *
 * Paths are compared after resolving to absolute real paths so symlinked
 * temp/worktree roots compare equal.
 *
 * @param {string} expectedWorktree - Path the process is expected to run in.
 * @param {object} [options]
 * @param {string} [options.cwd=process.cwd()] - Current directory to check.
 * @param {() => string[]} [options.listWorktrees] - Returns registered
 *   worktree paths. Defaults to parsing `git worktree list --porcelain`.
 *   Injectable so tests need not touch the real repo.
 * @returns {void}
 * @throws {Error} When cwd is not the expected worktree, or the expected
 *   worktree is not registered.
 */
function assertInWorktree(expectedWorktree, options = {}) {
  const cwd = options.cwd || process.cwd();
  const listWorktrees = options.listWorktrees || (() => gitWorktreePaths(cwd));

  const expected = realAbs(expectedWorktree);
  const actual = realAbs(cwd);

  if (actual !== expected) {
    throw new Error(
      `Not in expected worktree: cwd is ${actual}, expected ${expected}`
    );
  }

  const registered = listWorktrees().map(realAbs);
  if (!registered.includes(expected)) {
    throw new Error(
      `${expected} is not a registered git worktree`
    );
  }
}

/**
 * List the uncommitted paths in a worktree: modified, staged and untracked.
 *
 * Parses `git status --porcelain -z` (no shell). For a rename or copy entry
 * the new path is reported and the original path record is skipped.
 *
 * @param {string} worktreeDir - The worktree to inspect.
 * @returns {string[]} Paths relative to the worktree root; empty when clean.
 * @throws {Error} When git fails (for example, not a git worktree).
 */
function uncommittedChanges(worktreeDir) {
  const out = execFileSync(
    'git',
    ['-C', worktreeDir, 'status', '--porcelain', '-z', '--untracked-files=all'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const records = out.split('\0');
  const paths = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    paths.push(rec.slice(3));
    // Rename/copy (index or worktree column): the next NUL-separated record
    // is the original path.
    if (/[RC]/.test(xy)) i++;
  }
  return paths;
}

/**
 * Ignored entries that are local, re-creatable tool state. They are not
 * listed as files that removal would lose. Top-level names match the first
 * path segment only; `node_modules` matches at any depth.
 */
const RECREATABLE_TOP = new Set(['.envoy-tasks', '.envoy-scratchpad.json']);
const RECREATABLE_ANY = new Set(['node_modules']);

/**
 * Ignored directories whose files are listed one by one. `.envoy/` is moved
 * into the worktree (never copied), so every file in it is listed. `.claude/`
 * is copied in from the main checkout (`cp -r .claude`), so a file there is
 * skipped when it is byte-identical to the same path in the main checkout;
 * a file that exists only in the worktree or was changed after the copy
 * (such as `.claude/settings.local.json`) is listed.
 */
const LISTED_TOP = new Set(['.claude', '.envoy']);
const COPIED_TOP = new Set(['.claude']);

function isRecreatable(p) {
  const segs = p.replace(/\/+$/, '').split('/');
  return RECREATABLE_TOP.has(segs[0]) || segs.some((s) => RECREATABLE_ANY.has(s));
}

/** Files (and symlinks) under `rel` in `root`, as sorted relative paths. */
function walkFiles(root, rel) {
  const abs = path.join(root, rel);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (_err) {
    return [];
  }
  if (!st.isDirectory()) return [rel];
  const out = [];
  for (const name of fs.readdirSync(abs).sort()) {
    out.push(...walkFiles(root, rel ? `${rel}/${name}` : name));
  }
  return out;
}

/** True when `a` and `b` are both regular files with the same bytes, or both symlinks to the same target. */
function sameEntry(a, b) {
  try {
    const sa = fs.lstatSync(a);
    const sb = fs.lstatSync(b);
    if (sa.isSymbolicLink() && sb.isSymbolicLink()) return fs.readlinkSync(a) === fs.readlinkSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch (_err) {
    return false;
  }
}

/** The main checkout of the repository, or null when it is `worktreeDir` itself or cannot be read. */
function mainCheckout(worktreeDir) {
  try {
    const main = realAbs(gitWorktreePaths(worktreeDir)[0]);
    return main && main !== realAbs(worktreeDir) ? main : null;
  } catch (_err) {
    return null;
  }
}

/**
 * List the git-ignored entries in a worktree. Plain `git worktree remove`
 * (without `--force`) deletes these too, so the user must see them.
 *
 * Uses `git status --porcelain -z --ignored=matching` so a directory is
 * reported by the path that matched the ignore rule (for example
 * `sub/node_modules/`). Re-creatable tool state (`.envoy-tasks/`,
 * `.envoy-scratchpad.json`, `node_modules/`) is left out. Files under
 * `.envoy/` and `.claude/` are listed one by one, except a `.claude/` file
 * that is byte-identical to the main checkout's copy (see LISTED_TOP).
 *
 * @param {string} worktreeDir - The worktree to inspect.
 * @returns {string[]} Ignored paths relative to the worktree root (a
 *   directory ends with `/`); empty when there are none.
 * @throws {Error} When git fails (for example, not a git worktree).
 */
function ignoredFiles(worktreeDir) {
  const out = execFileSync(
    'git',
    ['-C', worktreeDir, 'status', '--porcelain', '-z', '--ignored=matching'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const paths = [];
  let main;
  const records = out.split('\0');
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    if (/[RC]/.test(xy)) { i++; continue; }
    if (xy !== '!!') continue;
    const p = rec.slice(3);
    if (isRecreatable(p)) continue;
    const top = p.split('/')[0];
    if (!LISTED_TOP.has(top)) {
      paths.push(p);
      continue;
    }
    if (COPIED_TOP.has(top) && main === undefined) main = mainCheckout(worktreeDir);
    for (const f of walkFiles(worktreeDir, p.replace(/\/+$/, ''))) {
      if (isRecreatable(f)) continue;
      if (COPIED_TOP.has(top) && main && sameEntry(path.join(main, f), path.join(worktreeDir, f))) continue;
      paths.push(f);
    }
  }
  return paths;
}

/**
 * Assert that `worktreeDir` is a worktree Envoy may remove: a registered git
 * worktree that sits strictly inside `<repoRoot>/.worktrees/`.
 *
 * Paths are resolved to real paths (so `/tmp` vs `/private/tmp` symlinks
 * compare equal) and `..` escapes are rejected by the containment check.
 *
 * @param {string} repoRoot - The main repository root.
 * @param {string} worktreeDir - The worktree to remove.
 * @returns {void}
 * @throws {Error} When the path is outside `.worktrees/` or not registered.
 */
function assertRemovable(repoRoot, worktreeDir) {
  const base = realAbs(path.join(realAbs(repoRoot), '.worktrees'));
  const target = realAbs(worktreeDir);
  const rel = path.relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`${target} is not inside ${base}${path.sep} (only .worktrees/ entries may be removed)`);
  }

  const registered = gitWorktreePaths(realAbs(repoRoot)).map(realAbs);
  if (!registered.includes(target)) {
    throw new Error(`${target} is not a registered git worktree`);
  }
}

module.exports = {
  migrateEnvoyState,
  assertInWorktree,
  uncommittedChanges,
  ignoredFiles,
  assertRemovable,
};

const USAGE = [
  'usage: node lib/worktree-state.js changes <worktreePath>',
  '       node lib/worktree-state.js removable <repoRoot> <worktreePath>',
].join('\n');

/**
 * CLI entry. `changes` prints uncommitted paths one per line, then ignored
 * entries as `ignored: <path>` (nothing when clean), and exits 0.
 * `removable` exits 0, or 1 with the reason on stderr.
 * Bad usage or a git failure exits 2.
 * @param {string[]} argv - Arguments after the script path.
 * @returns {number} Exit code.
 */
function main(argv) {
  const [cmd, a, b] = argv;
  try {
    if (cmd === 'changes' && a) {
      const lines = uncommittedChanges(a).concat(ignoredFiles(a).map((p) => `ignored: ${p}`));
      for (const line of lines) process.stdout.write(line + '\n');
      return 0;
    }
    if (cmd === 'removable' && a && b) {
      try {
        assertRemovable(a, b);
        return 0;
      } catch (err) {
        process.stderr.write(`not removable: ${err.message}\n`);
        return 1;
      }
    }
  } catch (err) {
    process.stderr.write(`worktree-state: ${err.message}\n`);
    return 2;
  }
  process.stderr.write(USAGE + '\n');
  return 2;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}
