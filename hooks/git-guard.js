// ABOUTME: PreToolUse[Bash] guard that blocks destructive git commands (reset --hard, whole-tree checkout, switch -f, push --force, ...).
// ABOUTME: Blocks in observe mode too; ENVOY_OVERRIDE (env or inline prefix) allows one and logs an override record.
'use strict';

/**
 * Blocked (exit 2, stderr names the command and its safe form):
 *  - git reset --hard
 *  - git checkout with a whole-tree pathspec (`.`, `./`, `./*`, `:/`, `*`),
 *    or with -f/--force (also in a short cluster such as -fq)
 *  - git switch with -f/--force (also in a short cluster) or --discard-changes
 *  - git restore with a whole-tree pathspec, unless --staged/-S is given
 *    without --worktree/-W
 *  - git clean with -f/--force and no pathspec (a whole-tree pathspec counts
 *    as none); `-fn` is blocked too (conservative: run `git clean -n`)
 *  - git push --force / -f (also inside a short-flag cluster such as -uf)
 *  - git branch -D, or --delete/-d with --force/-f
 *  - git stash drop / git stash clear
 *  - git worktree remove --force / -f
 *
 * Git global options before the subcommand (-C dir, -c k=v, --git-dir,
 * --work-tree, --namespace, --no-pager, ...) are skipped. The value of a
 * subcommand option that takes one as the next word (`checkout -b <name>`,
 * `switch -c <name>`,
 * `push -o <opt>`, `clean -e <pattern>`, ...; see SUB_ARG_OPTS) is skipped
 * before flags are read, so `git checkout -b -f` (a branch named -f) is
 * allowed. An attached value (`-bf`) still reads as a flag cluster. Flags
 * are read only before the first `--`: after it every word is a pathspec, so
 * `git checkout -- src/f -f` is allowed; whole-tree pathspecs (`git checkout
 * -- .`) are still checked on the full word list.
 *
 * Abbreviated long options: git accepts any unique prefix of a long option
 * (`--har` for --hard). A guarded long option (--hard, --force, --delete,
 * --discard-changes, restore's --worktree) also matches when the word before
 * `=` is a prefix of it of at least `--` plus 3 characters. A prefix shared
 * with another option (`--forc` for push --force / --force-with-lease, or
 * switch --force / --force-create) is ambiguous and git refuses it, so it is
 * blocked too. `--force-` and longer never match --force, so
 * --force-with-lease, --force-if-includes and their prefixes are allowed.
 * restore's --staged (an exemption) matches only when spelled out. Shorter
 * prefixes (`--ha`, `--fo`) are not matched (a known false negative).
 *
 * Parsing is shared with config-protection.js (tokenize / parsePrefix): a
 * chain (`&&`, `;`, `||`, `|`, newline, subshell) is split into segments and
 * each is judged on its own. Quoted text is one word, so `echo "git reset
 * --hard"` is not a git command. Known limits (false negatives): command
 * substitution `$(...)`, `sh -c "..."`, `xargs`/`nice` wrappers (not
 * unwrapped), aliases, `+refspec` force pushes, and remote branch deletion
 * via `git push --delete` or a `:ref` refspec.
 *
 * Override: ENVOY_OVERRIDE in the hook environment, or as an inline
 * assignment on the matching segment (`ENVOY_OVERRIDE=1 git reset --hard`),
 * with a value other than empty, `0` or `false`. Each overridden match
 * appends `{kind: 'override', gate: 'git-guard', ...}` to
 * .envoy/observe-log.jsonl (payload cwd, else hook cwd).
 *
 * FAIL-OPEN: malformed events and internal errors allow (exit 0).
 */

const { tokenize, parsePrefix } = require('./config-protection');

const WHOLE_TREE = new Set(['.', './', './*', ':/', '*']);

// Git global options that consume the next word when not written as --opt=val.
const GIT_GLOBAL_ARG_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

// Per guarded subcommand: options that consume the next word as their value
// (from `git <sub> -h`). Options whose value is optional (branch --contains,
// --merged) are left out, so a following -f still counts as a flag.
const SUB_ARG_OPTS = new Map(Object.entries({
  checkout: new Set(['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file', '-U', '--unified', '--inter-hunk-context']),
  switch: new Set(['-c', '-C', '--create', '--force-create', '--orphan', '--conflict']),
  restore: new Set(['-s', '--source', '--conflict', '--pathspec-from-file', '-U', '--unified', '--inter-hunk-context']),
  clean: new Set(['-e', '--exclude']),
  push: new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']),
  branch: new Set(['-u', '--set-upstream-to', '--sort', '--format', '--points-at']),
  stash: new Set(['-m', '--message', '--pathspec-from-file']),
  worktree: new Set(),
}));

const SAFE = {
  reset: 'save the work instead: `git stash push -u -m "<tag>"` (restore with `git stash apply <sha>`) or a WIP commit',
  checkoutForce: 'commit or `git stash push -u -m "<tag>"` first, then a plain `git checkout <branch>` or `git switch <branch>` (no -f/--force/--discard-changes)',
  checkout: 'name the paths to discard: `git checkout -- <path>...` (check `git status` first)',
  restore: 'name the paths to discard: `git restore <path>...`, or unstage only with `git restore --staged <path>`',
  clean: 'run `git clean -n` first to see what would go, then `git clean -f <pathspec>`',
  push: 'use `git push --force-with-lease` so a remote update you have not seen is not overwritten',
  branch: 'use `git branch -d <branch>` (deletes only once merged)',
  stash: 'run `git stash list`, find the entry by its message and confirm it with the user; the confirmed drop (`git stash drop stash@{n}`) needs ENVOY_OVERRIDE=1',
  worktree: 'list uncommitted and ignored files first with the plugin\'s `lib/worktree-state.js changes <path>` (what /envoy:cleanup runs), ask, then `git worktree remove <path>`',
};

function overrideValueOn(v) {
  const ov = String(v == null ? '' : v).trim().toLowerCase();
  return ov !== '' && ov !== '0' && ov !== 'false';
}

function isShortCluster(a) {
  return /^-[A-Za-z]+$/.test(a);
}

function hasShort(args, letter) {
  return args.some((a) => isShortCluster(a) && a.includes(letter));
}

// Shortest abbreviation of a guarded long option that is matched: `--` + 3.
const MIN_ABBREV = 5;

/**
 * True when `arg` names the long option `name`: the part before `=` equals
 * it, or is an abbreviation of it (a prefix of at least MIN_ABBREV chars).
 * Git accepts any unique prefix. A prefix that also starts another option
 * (`--forc` for push --force / --force-with-lease) is ambiguous and git
 * refuses it, so matching it blocks nothing that would run. `--force-` and
 * longer are not prefixes of `--force`, so --force-with-lease,
 * --force-if-includes, --force-create and their prefixes never match.
 */
function longMatches(arg, name) {
  const n = arg.split('=')[0];
  if (n === name) return true;
  return n.length >= MIN_ABBREV && n.startsWith('--') && name.startsWith(n);
}

function hasLong(args, ...names) {
  return args.some((a) => names.some((n) => longMatches(a, n)));
}

/** Exact match only: for an option that exempts a command (fails closed). */
function hasLongExact(args, ...names) {
  return args.some((a) => names.includes(a));
}

/** Words after `git` with global options skipped: { sub, args } or null. */
function gitSubcommand(cmdWords) {
  if (!cmdWords.length) return null;
  const first = cmdWords[0];
  if (first !== 'git' && !/\/git$/.test(first)) return null;
  let k = 1;
  while (k < cmdWords.length && cmdWords[k].startsWith('-')) {
    const o = cmdWords[k];
    k += GIT_GLOBAL_ARG_OPTS.has(o) ? 2 : 1;
  }
  if (k >= cmdWords.length) return null;
  return { sub: cmdWords[k], args: cmdWords.slice(k + 1) };
}

/**
 * Positional (non-option) words; words after `--` are always positional.
 * Option values are already dropped by dropOptionValues().
 */
function positionals(args) {
  const out = [];
  let afterDashDash = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (afterDashDash) { out.push(a); continue; }
    if (a === '--') { afterDashDash = true; continue; }
    if (a.startsWith('-') && a !== '-') continue;
    out.push(a);
  }
  return out;
}

/** args without the values of argOpts options (before `--` only). */
function dropOptionValues(args, argOpts) {
  const out = [];
  let afterDashDash = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    out.push(a);
    if (afterDashDash) continue;
    if (a === '--') { afterDashDash = true; continue; }
    if (argOpts.has(a)) k++;
  }
  return out;
}

function hasWholeTree(args) {
  return args.some((a) => WHOLE_TREE.has(a));
}

/** Rule name for a destructive git invocation, or null. */
/** args up to the first `--`: the words that can be flags. */
function flagWords(args) {
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

function classify(sub, rawArgs) {
  const argOpts = SUB_ARG_OPTS.get(sub) || new Set();
  const args = dropOptionValues(rawArgs, argOpts);
  // Flags are read only before `--` (after it every word is a pathspec);
  // pathspec and positional checks use the full list.
  const flags = flagWords(args);
  switch (sub) {
    case 'reset':
      return hasLong(flags, '--hard') ? 'reset' : null;
    case 'checkout':
      if (hasLong(flags, '--force') || hasShort(flags, 'f')) return 'checkoutForce';
      return hasWholeTree(args) ? 'checkout' : null;
    case 'switch':
      // Same loss as checkout -f: local modifications are thrown away.
      return hasLong(flags, '--force', '--discard-changes') || hasShort(flags, 'f') ? 'checkoutForce' : null;
    case 'restore': {
      if (!hasWholeTree(args)) return null;
      // --staged exempts the command, so only its exact spelling counts.
      const staged = hasLongExact(flags, '--staged') || hasShort(flags, 'S');
      const worktree = hasLong(flags, '--worktree') || hasShort(flags, 'W');
      return staged && !worktree ? null : 'restore';
    }
    case 'clean': {
      const force = hasLong(flags, '--force') || hasShort(flags, 'f');
      if (!force) return null;
      const paths = positionals(args);
      return paths.every((p) => WHOLE_TREE.has(p)) ? 'clean' : null;
    }
    case 'push':
      return hasLong(flags, '--force') || hasShort(flags, 'f') ? 'push' : null;
    case 'branch': {
      if (hasShort(flags, 'D')) return 'branch';
      const del = hasLong(flags, '--delete') || hasShort(flags, 'd');
      const force = hasLong(flags, '--force') || hasShort(flags, 'f');
      return del && force ? 'branch' : null;
    }
    case 'stash': {
      const action = positionals(args)[0];
      return action === 'drop' || action === 'clear' ? 'stash' : null;
    }
    case 'worktree': {
      if (positionals(args)[0] !== 'remove') return null;
      return hasLong(flags, '--force') || hasShort(flags, 'f') ? 'worktree' : null;
    }
    default:
      return null;
  }
}

/**
 * Every destructive git segment in `command`.
 * @param {string} command
 * @returns {Array<{segment: string, safe: string, rule: string, inlineOverride: boolean}>}
 */
function findAllDestructive(command) {
  if (typeof command !== 'string' || !command) return [];
  const matches = [];
  for (const seg of tokenize(command)) {
    const cmdWords = parsePrefix(seg.words, seg.quoted).words;
    const g = gitSubcommand(cmdWords);
    if (!g) continue;
    const rule = classify(g.sub, g.args);
    if (!rule) continue;
    const prefix = seg.words.slice(0, seg.words.length - cmdWords.length);
    let inline;
    for (const w of prefix) {
      if (w.startsWith('ENVOY_OVERRIDE=')) inline = w.slice('ENVOY_OVERRIDE='.length);
    }
    matches.push({
      segment: cmdWords.join(' '),
      safe: SAFE[rule],
      rule,
      inlineOverride: overrideValueOn(inline),
    });
  }
  return matches;
}

/**
 * First destructive git segment in `command`, or null. Never throws.
 * @param {string} command
 * @returns {{segment: string, safe: string, rule: string, inlineOverride: boolean} | null}
 */
function findDestructive(command) {
  try {
    return findAllDestructive(command)[0] || null;
  } catch {
    return null;
  }
}

/**
 * Hook entry. Returns 2 to block, 0 to allow. Never calls process.exit.
 * @param {string|object} rawInput
 * @returns {number}
 */
function run(rawInput) {
  try {
    const input = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 0;
    if ((input.tool_name || input.toolName) !== 'Bash') return 0;
    const toolInput = input.tool_input || input.toolInput || {};
    const command = toolInput.command;
    if (typeof command !== 'string' || !command) return 0;

    const matches = findAllDestructive(command);
    if (!matches.length) return 0;

    const envOverride = overrideValueOn(process.env.ENVOY_OVERRIDE);
    const blocked = matches.find((m) => !envOverride && !m.inlineOverride);
    if (blocked) {
      process.stderr.write(
        `Envoy git-guard blocked: \`${blocked.segment}\` throws away work.\n` +
        `Safe form: ${blocked.safe}.\n` +
        'If the user explicitly approves the destructive form, prefix it with ENVOY_OVERRIDE=1 (logged to .envoy/observe-log.jsonl).\n'
      );
      return 2;
    }

    try {
      const { appendObserveLog } = require('./observe-gate');
      const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
      for (const m of matches) {
        appendObserveLog(cwd, {
          ts: new Date().toISOString(),
          kind: 'override',
          gate: 'git-guard',
          command: m.segment,
          rule: m.rule,
          source: envOverride ? 'env' : 'inline',
        });
      }
    } catch {
      // logging must never block
    }
    return 0;
  } catch {
    return 0;
  }
}

if (require.main === module) {
  let input = '';
  try {
    input = require('fs').readFileSync(0, 'utf8');
  } catch {
    input = '';
  }
  let code = 0;
  try {
    code = run(input);
  } catch {
    code = 0;
  }
  process.exit(code === 2 ? 2 : 0);
}

module.exports = { run, findDestructive, findAllDestructive };
