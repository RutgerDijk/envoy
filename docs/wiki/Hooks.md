# Hooks

Envoy uses Claude Code's native hook system for automation without polluting the context window.

## How Hooks Work

Claude Code fires events at specific lifecycle points. Hooks are scripts that run in response:

```
User types prompt
  → PreToolUse fires (can BLOCK the tool call)
    → Tool executes
      → PostToolUse fires
        → Claude finishes responding
          → Stop fires
```

Hooks receive JSON on stdin describing the event. They control behavior via exit code:
- **Exit 0** — Allow (stdout text gets injected into Claude's context)
- **Exit 2** — Block the tool call (stderr explains why)

## Envoy's Hooks

| Hook | Event | Purpose |
|------|-------|---------|
| `session-start.sh` | SessionStart | Loads Envoy skills, detects tech stacks, restores session state |
| `config-protection.js` | PreToolUse (Edit/Write/Bash) | Blocks linter/formatter config modifications |
| `bash-guard-combined.js` | PreToolUse (Bash) | Runs issue-create-guard, config-protection's Bash check (writes via `>`, `tee`, `sed -i`, `cp`/`mv`/`install`) and git-guard in one spawn. The first two use the payload `cwd` (brainstorm state, relative targets); config-protection follows `cd`, `pushd`/`popd` and `cd -` |
| `git-guard.js` | PreToolUse (Bash), inside `bash-guard-combined.js` | Blocks destructive git commands (see [Git Guard](#git-guard)) |
| `post-edit-accumulator.js` | PostToolUse (Edit/Write) | Tracks edited files for batched processing |
| `post-pr-poll.js` | PostToolUse (Bash) | Triggers CodeRabbit polling after `gh pr create` |
| `stop-batch-lint.js` | Stop | Runs lint once across all session edits |
| `stop-verify.js` | Stop | Runs the project's `affected:` test command on files edited since the last passing check. Observe-only by default: a failure is logged as a would-block record in `.envoy/observe-log.jsonl`; `ENVOY_HOOK_PROFILE=strict` exits 2. Skips when `stop_hook_active` is set or the newest commit is a TDD RED step (it only adds or modifies test files, and every pending file is in that commit or is a test file). Timeout: `ENVOY_STOP_VERIFY_TIMEOUT_MS` (default 60 s, capped at 65 s so the 90 s hooks.json limit never kills the hook before its cleanup) |
| `learning-extractor.js` | Stop (async) | Saves recurring review patterns to memory |

## Config Protection

The most impactful hook. When Claude is in an autonomous review-fix loop, it might try to weaken linter rules instead of fixing code. The config-protection hook blocks this:

**Blocked files:** `.eslintrc*`, `eslint.config.*`, `.prettierrc*`, `prettier.config.*`, `biome.json`, `.editorconfig`

**Warned files (not blocked):** `tsconfig.json`

When Claude tries to edit `.eslintrc.js`, it sees: "BLOCKED: Fix source code instead of weakening linter config." and adjusts its approach.

Setting `ENVOY_OVERRIDE=1` in the environment (not in the command text; only the git guard below also accepts an inline prefix) unblocks config-protection on both the Edit/Write and the Bash path. `ENVOY_DISABLED_HOOKS=config-protection` turns off both the Bash and the Edit/Write check. On the Bash path, "inside the project" is judged against `CLAUDE_PROJECT_DIR`; a `cd` that may not run (inside `if`/`case`/loops, after `&&`/`||`, in a pipeline) keeps the original directory as a possibility; a target rooted at a variable (`$HOME/...`) is not judged.

## Git Guard

A whole-tree checkout, a forced checkout or switch, a hard reset or a forced push throws away work in one command. `hooks/git-guard.js` blocks these with exit 2 and prints the matched command and its safe form. It blocks in observe mode too: this is the one approved exception to observe-first.

| Blocked command | Safe form |
|-----------------|-----------|
| `git reset --hard` | `git stash push -u -m "<tag>"` (restore with `git stash apply <sha>`) or a WIP commit |
| `git checkout` with pathspec `.`, `./`, `./*`, `:/` or `*` | Name the paths: `git checkout -- <path>...` |
| `git checkout -f` / `--force` (with or without a branch, also `-fq`) | Commit or `git stash push -u -m "<tag>"` first, then a plain `git checkout <branch>` |
| `git switch -f` / `--force` (also in a cluster such as `-fq`) / `--discard-changes` | Commit or `git stash push -u -m "<tag>"` first, then a plain `git switch <branch>` |
| `git restore` with pathspec `.`, `./`, `./*`, `:/` or `*` (allowed when `--staged` is given without `--worktree`) | Name the paths: `git restore <path>...`; unstage with `git restore --staged <path>` |
| `git clean -f` / `--force` with no pathspec or a whole-tree one (`-fn` too: the guard is conservative) | `git clean -n` first, then `git clean -f <pathspec>` |
| `git push --force` / `-f` | `git push --force-with-lease` |
| `git branch -D` (or `-d --force`) | `git branch -d <branch>` (after merge) |
| `git stash drop` / `git stash clear` | `git stash list`, find the entry by its message and confirm it; the confirmed `git stash drop stash@{n}` needs `ENVOY_OVERRIDE=1` |
| `git worktree remove --force` / `-f` | List uncommitted and ignored files (`node lib/worktree-state.js changes <path>`, the plugin CLI that `/envoy:cleanup` runs), ask, then `git worktree remove <path>` |

Allowed examples: `git checkout -- src/file.cs`, `git checkout -b topic`, `git switch main`, `git switch -c topic`, `git restore --staged .`, `git clean -fd build/`, `git clean -n`, `git push --force-with-lease`, `git branch -d old`, `git stash pop`.

How it reads a command:
- A chain joined with `&&`, `;`, `||`, `|` or a newline is split into segments (the config-protection tokenizer); the guard blocks when any segment matches.
- Prefixes the shell strips (`VAR=val`, `sudo`, `env`, `if`/`then`) and git global options (`-C <dir>`, `-c <k=v>`, `--git-dir`, `--work-tree`, `--no-pager`) are skipped.
- Quoted text is one word, so `echo "git reset --hard"` and `git commit -m "reset --hard"` are not blocked.
- Flags are read only before the first `--`; after it every word is a pathspec, so `git checkout -- src/f -f` is allowed (`git checkout -- .` is still blocked).
- Abbreviated long options count: git accepts a unique prefix, so `--har` is `--hard`. A guarded long option matches any prefix of it of at least `--` plus 3 characters (`--forc`, `--del`, `--disc`). A prefix that also starts another option (`--forc` for push `--force` / `--force-with-lease`) is ambiguous and git refuses it, so blocking it costs nothing. `--force-` and longer never match `--force`, so `--force-with-lease`, `--force-if-includes` and their prefixes are allowed. Restore's `--staged` exemption counts only when spelled out. Shorter prefixes (`--ha`, `--fo`) are not matched.
- Known limits (not blocked): commands inside `$(...)` or `sh -c "..."`; `xargs` and `nice` wrappers (not unwrapped); git aliases; `+refspec` force pushes; remote branch deletion with `git push --delete` or a `:ref` refspec.

**Override:** set `ENVOY_OVERRIDE` in the hook environment, or write it as an inline prefix on the matching segment (`ENVOY_OVERRIDE=1 git reset --hard`), to a value other than empty, `0` or `false`. The command then runs and the guard appends `{"kind": "override", "gate": "git-guard", "command": ...}` to `.envoy/observe-log.jsonl`. An inline prefix on another segment of the chain does not count. `ENVOY_DISABLED_HOOKS=git-guard` turns the guard off; it runs in every profile.

## Batch Lint

Without hooks: Claude runs `npm run lint` after every edit → N lint outputs in context.

With hooks:
1. `post-edit-accumulator` silently tracks each edited file to a temp file
2. `stop-batch-lint` reads the accumulated list, deduplicates, runs lint once
3. One lint output instead of N → significant context savings

## Stop Verify

`stop-verify` runs the project's `affected:` test command (from the `## Test Command` section) on the files edited since the last passing check. It is observe-only by default; see the table above.

- **No `affected:` line, no check:** add one to the project's CLAUDE.md `## Test Command` unless a detected stack profile supplies it. A timeout counts as a failure, so keep the command well inside 60 s (for example, run only each edited file's own test file). When a project resolves `full:` or `filtered:` but no `affected:`, session start, pickup's briefing and `/envoy:doctor` each print "Envoy affected check inactive". When the CLAUDE.md section is rejected as unsafe, the note says so instead, because the rejection drops its `affected:` line too.
- **Trust boundary:** an `affected:` line in a project's CLAUDE.md now runs automatically on Stop after edits. Treat it like any other script the repo runs.
- **It runs synchronously.** Claude's reply waits for the check, up to the timeout (default 60 s), on every Stop that has pending edits, in observe mode too. A slow `affected:` command delays every reply; keep it fast or lower `ENVOY_STOP_VERIFY_TIMEOUT_MS`.
- **A crashed run's pending copy is recovered:** a `pending.<pid>.txt` left by a dead process, or older than 5 minutes (pid reused), is merged back on the next Stop.
- **Edits through Bash are not tracked.** Only Edit/Write tool calls are recorded (`post-edit-accumulator`).
- **Parallel with `stop-batch-lint`:** Stop hooks may run at the same time, so a formatter can rewrite files during the check.
- **A known failure is not re-run:** the same files, sizes and mtimes with the same command skip the run and the log line until a file changes.
- **Same repo only:** entries are checked only by a Stop whose cwd is in the same repo or worktree as the edited file.
- **A fix outside the pending files** (a Bash edit, a fixture or env change) does not lift the known-failure skip until a pending file changes.
- **`.envoy/` must be gitignored.** The pending list lives in `.envoy/stop-verify/`. `/envoy:doctor` checks the ignore entry.

## Hook Profiles

All hooks route through `hook-runner.js` which checks `ENVOY_HOOK_PROFILE`:

| Profile | Hooks | Use Case |
|---------|-------|----------|
| `minimal` | session-start, config-protection, git-guard | Lowest overhead |
| `standard` | All hooks (default) | Full automation |
| `strict` | All hooks + future verification gates | Maximum safety |

Set profile: `export ENVOY_HOOK_PROFILE=minimal`

Override individual hooks: `export ENVOY_DISABLED_HOOKS=learning-extractor`

## Session State Restoration

When `session-start.sh` runs, it checks for `.envoy/pickup/session.json` (pickup's session state, schema `lib/schemas/session.json`) in the working directory. If found, it surfaces task progress, recent decisions (`decisions[].note`), and next steps — enabling seamless continuation across context compactions and session restarts. See [[Context Efficiency]] for details.

## Cost Tracking

Use `/envoy:costs` to view token usage and estimated costs. The command reads Claude Code's native session JSONL files directly and breaks down costs by:
- **Activity** (which skill/agent consumed tokens)
- **Model** (opus vs sonnet vs haiku)
- **Branch** (cost per feature)

See [[Context Efficiency#Cost Reporter]] for details.

## Learning Loop

The learning-extractor hook creates a feedback loop:

1. After review sessions, it extracts findings
2. Patterns seen 2+ times become "known patterns" in `memory/review-learnings.md`
3. Next review loads known patterns first (cheap local check before AI review)
4. Patterns not seen in 5+ reviews get archived (the team learned)

## Adding Custom Hooks

Add to `.claude/settings.json` or the plugin's `hooks/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node my-hook.js"
          }
        ]
      }
    ]
  }
}
```
