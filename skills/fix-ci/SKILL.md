---
name: fix-ci
description: Fix-CI expert. ALWAYS invoke when the /envoy:fix-ci command fires or when a PR has failing CI checks. Classifies failures, fixes root cause, pushes, re-polls — max 3 cycles. Do not push ad-hoc CI fixes without invoking the skill.
when_to_use:
  - When the user types /envoy:fix-ci [PR]
  - When GitHub Actions reports a failing check on the current PR
  - When /envoy:finalize Step 8 detects a failed CI check
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
  - Skill
  - WebFetch
---

## Briefing

!`node ${CLAUDE_SKILL_DIR}/preflight.js`

# Fix CI/CD Failures

## Overview

Auto-diagnose and fix CI/CD failures from GitHub Actions. Polls for failed runs, parses logs, classifies failures, applies targeted fixes, verifies locally, and pushes. Max 3 fix cycles before escalation. Usable standalone or called from finalize.

**Announce at start:** "I'm using envoy:fix-ci to diagnose and fix CI failures."

## Arguments

| Flag | Effect |
|------|--------|
| `<pr-number>` | PR to check (default: detect from `.envoy/finalize/state.json` or current branch) |

## Process

### Step 1: Identify PR and Failed Runs

PR detection order:
1. **Argument:** `/envoy:fix-ci <pr-number>` — explicit PR number passed
2. **File:** `.envoy/finalize/state.json` — written by `envoy:finalize` preflight + Step 2 (retired path: `/tmp/envoy-active-pr.txt`)
3. **Git:** `gh pr view` — current branch's associated PR
4. **FAIL:** "Cannot find PR. Specify: `/envoy:fix-ci <pr-number>`"

```bash
# Detect PR number. Claude Code renders the slash-command argument text
# (empty when none) into the heredoc below before the shell runs. The quoted
# heredoc tag means nothing in the argument is expanded or executed. Keep the
# first token, strip a leading "#", and accept digits only; anything else
# falls through to the next source.
PR_ARG=$(cat <<'ENVOY_ARG'
$ARGUMENTS
ENVOY_ARG
)
PR_ARG="${PR_ARG%% *}"
PR_ARG="${PR_ARG#\#}"
case "$PR_ARG" in ''|*[!0-9]*) PR_ARG="" ;; esac

PR_NUMBER="$PR_ARG"
if [ -z "$PR_NUMBER" ] && [ -f .envoy/finalize/state.json ]; then
  PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
fi
if [ -z "$PR_NUMBER" ]; then
  PR_NUMBER=$(gh pr view --json number -q '.number' 2>/dev/null)
fi

if [ -z "$PR_NUMBER" ]; then
  echo "Cannot find PR. Specify: /envoy:fix-ci <pr-number>"
  exit 1
fi

OWNER=$(gh repo view --json owner -q '.owner.login')
REPO=$(gh repo view --json name -q '.name')
BRANCH=$(git branch --show-current)

# Get latest check runs. `gh pr checks` has no `conclusion` field: use `bucket`
# (pass|fail|pending|skipping|cancel). It exits non-zero (8 pending, 1 failing) yet still
# prints valid JSON, so keep stdout whenever it is a JSON array; only missing/malformed
# output is "unknown", not "no failures".
CHECKS=$(gh pr checks "$PR_NUMBER" --json name,state,bucket 2>/dev/null || true)
echo "$CHECKS" | jq -e 'type == "array"' >/dev/null 2>&1 || CHECKS=""
[ -n "$CHECKS" ] || echo "Cannot read CI checks (gh pr checks failed) - result unknown, not green"
```

### Step 2: Poll for Check Completion

Checks may still be running. Poll with exponential backoff:

```
intervals = [30s, 60s, 120s, 240s]
timeout = 15 minutes

For each interval:
  - Query: gh pr checks $PR_NUMBER --json name,state,bucket   (non-zero exit with valid JSON array = still usable; missing/malformed output = unknown, not green)
  - Failed = bucket "fail" or "cancel" (a cancelled check is not green); pending = bucket "pending"
  - If no check is pending: break
  - If still running: report progress, sleep, continue
  - If timeout: report which checks are still pending
```

**`FULL SUITE NOT RUN` gate (check BEFORE classifying failures):**
`node ${CLAUDE_SKILL_DIR}/../../lib/pr-status.js "$PR_NUMBER" | jq -r '.ci.fullSuiteOwed, .ci.fullSuiteSkipped'`.
- `fullSuiteOwed` is `true`: the CI gate failed with a `FULL SUITE NOT RUN` annotation and nothing else is red or pending (CI is RED because the full suite was not run, not a code failure). Do not log-dive or classify the gate. Report "fast run green, full run owed" and hand back to `envoy:finalize` or `envoy:babysit`, which own the last-step decision. fix-ci never adds the `full-ci` label and never runs the full-suite helper. This is a terminal, non-failure outcome of this run (Step 8 `REPORT_OWED`).
- `fullSuiteSkipped` is `true` but `fullSuiteOwed` is `false`: the marker plus another real failure. Classify and fix the real failures as usual (Step 3 on); the marker alone must not mask them, and the gate failure itself is not diagnosed. If no other check is failing (e.g. `pinned` is `false` because the SHA-pinned read fell back to the unpinned rollup, so `fullSuiteOwed` was forced false), there is nothing real to fix: report "cannot confirm the owed state; re-poll" and hand back without diagnosing the gate.

### Step 3: Classify Failures

For each failed check, download the log and classify:

```bash
# Get failed run IDs
FAILED_RUNS=$(gh run list --branch $BRANCH --status failure --json databaseId,name -q '.[] | .databaseId')

# For each failed run, get the failed log
gh run view $RUN_ID --log-failed 2>&1
```

Classify each failure:

| Type | Signal | Action |
|------|--------|--------|
| `test-failure` | Failed test names, assertion errors, `FAIL`, `Expected X but got Y` | Read test + source, fix, verify locally |
| `build-error` | `error CS`, `error TS`, `Cannot find module`, compilation errors with file:line | Fix compilation at error location |
| `lint-violation` | ESLint/Prettier errors, `warning`/`error` with rule name + file:line | Auto-fix (`--fix`) or manual fix |
| `infra-issue` | Runner unavailable, permissions, timeouts, Docker pull failures, OOM | **Escalate immediately** — don't try to fix |

**Scope note:** Step 1 uses `gh pr checks` to detect all failures — this includes
both GitHub Actions workflow runs and external status checks (e.g., Vercel, Netlify).
However, log download via `gh run list` / `gh run view --log-failed` only works for
GitHub Actions runs. If a failed check has no corresponding workflow run, classify it
as `infra-issue` with the note: "External status check — check the service directly."

### Step 4: Handle Infrastructure Failures

If ANY failure is classified as `infra-issue`, escalate immediately:

```
**CI Infrastructure Failure — Cannot Auto-Fix**

| Workflow | Error | Type |
|----------|-------|------|
| <name> | <error excerpt> | infra-issue |

This is not a code issue. Possible causes:
- GitHub Actions runner unavailable
- Docker image pull failure
- Permission/secret configuration issue
- Resource limit (OOM, disk space)
- Network timeout

Please investigate the CI infrastructure.
```

**Do not attempt to fix infrastructure issues.** Stop here for these.

### Step 5: Diagnose and Fix Code Failures

For each non-infra failure, in order of severity:

**Test failures:**
1. Parse test name and assertion error from log
2. Read the failing test file
3. Read the source file the test exercises
4. Understand what changed (check recent commits)
5. Fix the source code (not the test, unless the test is wrong)
6. Run the test locally to verify

**Build errors:**
1. Parse file path and line number from error
2. Read the file at that location
3. Fix the compilation error
4. Run build locally to verify

**Lint violations:**
1. Try auto-fix first: `npm run lint -- --fix` or `dotnet format`
2. If auto-fix doesn't resolve: read the file and fix manually
3. Run lint locally to verify

**Fix all failures from the current CI run before pushing.** Diagnose and fix each
failure in order of severity (test → build → lint), verify all fixes locally (Step 6),
then commit and push once. One push = one fix cycle.

```bash
# After ALL failures are fixed and verified
git add <changed-files>
git commit -m "fix: resolve CI failures — <brief summary of all fixes>"
```

### Step 6: Verify Locally

Before pushing, run the same checks CI uses:

```bash
# Run what CI runs (adjust for project)
dotnet test
dotnet build
npm test
npm run lint
npm run build
```

**All local checks must pass before pushing.** If they don't, go back to Step 5.

### Step 7: Push and Re-poll

```bash
git push
```

Poll for new CI run results with exponential backoff (same as Step 2).

### Step 8: Loop or Escalate (Max 3 Fix Cycles)

Uses a state machine with two counters:
- **FIX_CYCLE** — code fix pushes (max 3)
- **CONFIRM_COUNT** — consecutive passing confirmations (need 3 per `lib/loop-safeguards.js`)

```
state = POLL_CI
FIX_CYCLE = 0
CONFIRM_COUNT = 0

loop:
  case state:

    POLL_CI:
      Poll CI checks with backoff (Step 2)
      If .ci.fullSuiteOwed is true → state = REPORT_OWED
      If any check FAILED  → state = FIX
      If all checks PASSED → state = CONFIRM

    FIX:
      If FIX_CYCLE >= 3 → state = ESCALATE
      Classify + fix ALL failures (Steps 3-6)
      Verify locally (Step 6)
      Push (Step 7)
      FIX_CYCLE += 1
      CONFIRM_COUNT = 0
      → state = POLL_CI

    REPORT_OWED:
      Report "fast run green, full run owed" (Step 2 gate) — no label, no rerun, no push
      Do not increment FIX_CYCLE; not a failure and not an escalation
      Hand back to finalize/babysit → state = DONE

    CONFIRM:
      CONFIRM_COUNT += 1
      Output: ENVOY_LOOP_COMPLETE with evidence
      If CONFIRM_COUNT >= 3 → state = DONE
      → state = POLL_CI

    DONE:
      Proceed to Step 9 (Report Success)

    ESCALATE:
      Report failures + attempted fixes (see Escalation Format)
```

### Escalation Format

```
**Escalation: CI fix cycle limit reached**

After 3 fix-and-push cycles, these CI checks still fail:

| Workflow | Failure Type | Error | Attempted Fixes |
|----------|-------------|-------|-----------------|
| <name> | test-failure | <excerpt> | Fixed X, Y |
| <name> | build-error | <excerpt> | Fixed Z |

**What was tried:**
1. Cycle 1: Fixed <description>
2. Cycle 2: Fixed <description>
3. Cycle 3: Fixed <description>

**Possible root cause:** <diagnosis>

Please review and decide how to proceed.
```

### Step 9: Report Success

```
**CI Failures Fixed**

| Workflow | Status | Fix |
|----------|--------|-----|
| <name> | ✓ Passing | <what was fixed> |
| <name> | ✓ Passing | <what was fixed> |

Fix cycles used: <N>/3
Commits: <N> fix commits pushed
All CI checks passing.
```

## Error Handling

### No PR Found

```
**Cannot find PR for current branch.**

Specify PR number: /envoy:fix-ci <pr-number>
```

### No Failed Checks

```
**All CI checks are passing.** Nothing to fix.
```

### Checks Still Running

```
**CI checks still running after 15-minute timeout.**

Pending checks:
- <check name> (running for Xmin)

Wait for completion or check GitHub Actions directly:
gh pr checks <pr-number>
```

## Integration with Envoy

- Invoked by `envoy:finalize` as `/envoy:fix-ci $PR_NUMBER` after CodeRabbit resolution
- Uses `envoy:verification` principles (evidence before assertions)
- Uses `lib/loop-safeguards.js` completion signal protocol
- Standalone usage: `/envoy:fix-ci <pr-number>`
