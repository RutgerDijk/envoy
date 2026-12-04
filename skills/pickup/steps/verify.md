# Pickup — Per-task affected check (Step 13) and Step 14: Spec compliance check

### Per-task affected check — run before marking each task done

Claude Code's `TaskCompleted` hook never fires for pickup: pickup tracks
tasks in `.envoy-tasks/<n>.json`, not in the Claude Code task list. So
Step 13 runs this check itself, after item 7 (Commit) and before item 8
(mark the task done in session state).

- **Command source:** `lib/test-commands.js` — the project-wide
  `resolveTestCommands(cwd).affected` (the `affected:` line of the
  `## Test Command` section in CLAUDE.md or the stack profile), built with
  `buildAffectedCommand(affected, files)`. It runs once, not once per stack.
- **Changed-file source:** the task's diff — `git diff --name-only
  <task-base-sha>..HEAD`, deleted files excluded.
- **`<task-base-sha>`:** the sha that `git rev-parse HEAD` printed
  before you dispatched the task's implementer (Step 13 item 2). Keep
  the value for this task.
- **Parallel strategy:** `<task-base-sha>..HEAD` can include commits of
  sibling tasks that landed during this task. The check then runs a
  superset of the affected tests. That is safe (never fewer tests), but a
  sibling's failing test can block this task until it is fixed.

Run one command from the worktree root. Do not build the shell command
yourself. Call Bash with `timeout: 600000`: the default Bash timeout
(120 s) would kill preflight before its own timeout, skip its cleanup and
leave test workers running. For a suite that needs longer than 9 minutes,
raise `ENVOY_AFFECTED_TIMEOUT_MS` and use `run_in_background: true`:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
node "$ENVOY_ROOT/skills/pickup/preflight.js" --verify-affected <task-base-sha>
```

Act on the first line:

| Status | Meaning | Do |
|--------|---------|----|
| `## STATUS: ok` + `Affected check passed.` | The affected tests pass | Go to item 8: mark the task done |
| `## STATUS: ok` + `Affected check skipped: …` | No `affected:` command, or no changed files | Go to item 8, as today |
| `## STATUS: fatal` | The command failed or timed out | Do NOT run `session-state.js task <id> done`. Send the command and its output tail to the implementer as a fix round, commit the fix, then run this check again with the same `<task-base-sha>`. These rounds count toward item 5's limit of three; after the third failure, stop and surface the failure to the user |
| `## STATUS: degraded` | An `affected:` command exists, but Envoy could not run the check (no git, bad base sha) | This is NOT a pass. Surface the reason to the user before you mark the task done |

The command runs in its own process group. On timeout, and when the
command exits, Envoy kills the whole group, so test workers do not keep
running as orphans (POSIX; on Windows only the shell is stopped). Output
over 64 MB fails closed (`fatal`), never a pass on truncated output.
The default timeout is 9 minutes, so with Envoy's 15 s backstop it stays
under the 600 s Bash maximum. Set `ENVOY_AFFECTED_TIMEOUT_MS` to change it
(above 9 minutes, run in the background as above).

A project with no `affected:` line always gets `skipped`, so its tasks
complete as before. A `WARNING:` line means `lib/test-commands.js`
rejected an unsafe template; report it to the user. Exit code: 0 for ok,
1 for fatal or degraded, 2 for a usage error (no session state changes).

---


### Step 14: Spec Compliance Check (after ALL tasks)

Before calling envoy:review, verify all tasks were implemented:
- Count tasks in issue body.
- Check git log for commits corresponding to each task.
- If any task has no commits: STOP. Surface discrepancy. Do not proceed to review.

### Write the review handoff

Once spec compliance is verified, write `.envoy/pickup/handoff-to-review.json`
conforming to `lib/schemas/handoff-pickup-to-review.json`:

```bash
BASE_SHA=$(git rev-list --all --first-parent main..HEAD | tail -1 | xargs -I{} git rev-parse {}^ 2>/dev/null || git merge-base main HEAD)
HEAD_SHA=$(git rev-parse HEAD)
```

```javascript
const handoff = {
  $schemaVersion: '1',
  issueNumber: Number(issueNumber),
  branch: currentBranch,
  baseSha: BASE_SHA,
  headSha: HEAD_SHA,
  tasksCompleted: tasks.map(t => ({
    id: t.id,
    title: t.title,
    commitSha: t.commitSha,
    filesChanged: t.filesChanged || [],
  })),
  stackProfiles: detectedStacks,
  producedAt: new Date().toISOString(),
};

fs.mkdirSync('.envoy/pickup', { recursive: true });
fs.writeFileSync('.envoy/pickup/handoff-to-review.json', JSON.stringify(handoff, null, 2));

require('<plugin root from SKILL.md>/lib/ledger').appendEvent(process.cwd(), { type: 'handoff-written', from: 'pickup', to: 'review' });
```

Review preflight will read this file and fail fatal if it's missing, so skipping this write blocks the pipeline.

---

## Report Completion

When all tasks complete:

```
**Execution complete for issue #<number>: <title>**

| Metric | Value |
|--------|-------|
| Tasks completed | N/N |
| Spec compliance | ✓ all tasks verified |
| Commits | M |
| Tests | All passing |
| Build | Success |
| Strategy | parallel/batch/sequential |

Next steps:
1. `/envoy:review` — Run comprehensive review (invoked above)
2. `/envoy:finalize` — Prepare PR
```

Update session state (`.envoy/pickup/session.json`, schema-validated on save) with next steps:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
node "$ENVOY_ROOT/lib/session-state.js" next-steps "Run envoy:review" "Run envoy:finalize"
```

The file is removed by `/envoy:cleanup` (`git clean -fdx -- .envoy`) when the worktree is torn down; finalize does not touch it.
