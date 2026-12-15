# Finalize — Steps 3–8: Batch remediation cycle (collect, fix, ONE commit, ONE push, reply/resolve, re-poll)

CodeRabbit findings and CI failures are remediated together in a single
**remediation cycle**, not as two independently-looping processes. A 9-finding
CodeRabbit review does not produce 9 commits, and a CI failure does not trigger
a second, separate push loop via `/envoy:fix-ci`. Every fix — whether it comes
from a CodeRabbit thread or a failing CI check — lands in the SAME ONE commit
and ONE push for this cycle.

Helper module: `lib/remediation-cycle.js` provides `buildCommitMessage(findings)`
(enumerates every finding with its thread URL, used in Step 5 below) and
`shouldEscalate(cycleCount, remaining)` (the cycle-cap check used in Step 6).

Helper module: `lib/coderabbit-retrigger.js` provides `shouldReTrigger(rateLimit, now, opts)`
and `formatHandoffMessage(resetsAt)` — the SAME shared helper `envoy:babysit` uses for
its own rate-limit re-trigger decision (Task 8). This is the ONE place the
wait/retrigger/handoff decision lives; do not re-derive it in prose here or in babysit.

Helper module: `lib/pr-poll.js` is the ONE backgrounded wait for both CodeRabbit (Step 3a)
and CI (`steps/ci.md`). It owns the backoff table, calls `shouldReTrigger` itself, and
exits 0 settled / 1 deadline / 2 handoff / 3 probe unavailable. Every wait in finalize
is a single Bash call to it with `run_in_background: true`. There are no foreground wait loops.

### Step 3: Collect — Poll CodeRabbit AND Diagnose CI (Combined Fix List)

Announce: `Running Step 3: Collect CodeRabbit findings and diagnose CI failures...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

**3a. Wait for CodeRabbit in the background (`lib/pr-poll.js`):**

The GitHub CodeRabbit App reviews the PR asynchronously. Do NOT wait in the
foreground. Run this as ONE Bash call with `run_in_background: true`. The
session stays free, and Claude is re-invoked when the poller exits:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
# Run with run_in_background: true. Claude is re-invoked when it exits.
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
RETRIGGER_COUNT=$(jq -r '.retriggerCount // 0' .envoy/finalize/state.json 2>/dev/null || echo 0)
node "$ENVOY_ROOT/lib/pr-poll.js" "$PR_NUMBER" --target coderabbit --retrigger-count "$RETRIGGER_COUNT"
```

The poller owns the backoff table (probes at 2, 4, 8, 14 and 22 min; 1320s default
deadline). Each probe reads one `lib/pr-status.js` snapshot (GraphQL
`unresolvedThreads` plus `rateLimit`; a rate-limit comment is stale, and not
rate limited, once CodeRabbit has reviewed the head commit, and a relative cooldown
is measured from the comment's last edit), and the rate-limit decision comes from
`shouldReTrigger`. It prints one line per probe. When it exits, branch on the exit
code and the last line:

- **Exit 0 (settled).** The last line gives the reason:
  - `settled: unresolved=N`: CodeRabbit left N unresolved threads. Each one goes through the 3c check against the Envoy review findings before it can enter the combined fix list. Threads left over from an earlier review (for example a disputed thread you replied to) settle the wait only after CodeRabbit has reviewed, or finished its run on, the new head commit.
  - `settled: clean (...)`: the review finished with no unresolved threads. No CodeRabbit findings this cycle.
  - `settled: ended (...)`: CodeRabbit's run finished without success (for example CANCELLED) and left no unresolved threads. No findings to fix; say in the report that CodeRabbit did not complete a review.
  - `settled: retrigger`: the rate-limit reset has passed. Post the re-trigger, bump `retriggerCount`, then run the background wait above again (a fresh run resets the poll clock):
    ```bash
    PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
    : "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
    gh pr comment "$PR_NUMBER" --body "@coderabbitai review"
    jq '.retriggerCount = ((.retriggerCount // 0) + 1)' .envoy/finalize/state.json > .envoy/finalize/state.json.tmp \
      && mv .envoy/finalize/state.json.tmp .envoy/finalize/state.json
    ```
  - `settled: capped`: the 2 re-triggers for this run are used up. Do not re-trigger again. Proceed with whatever CodeRabbit state exists.
- **Exit 1 (deadline).** The deadline passed with the review still pending. Report this and proceed without CodeRabbit:
  ```
  CodeRabbit did not comment within 22 minutes. Proceeding without CodeRabbit.
  (CodeRabbit may not be installed, or the PR is clean.)
  ```
- **Exit 2 (handoff).** The rate limit resets more than 10 min out. Relay the line's `run /envoy:babysit after HH:MM` message verbatim and STOP finalize. Do not wait.
- **Exit 3 (persistently unavailable).** `pr-status.js` failed on 3 consecutive probes (the poller already tolerates 1-2 transient failures and retries them itself), or the poller crashed. Never treat this as a clean review. Do not re-run the wait. Report "CodeRabbit status unavailable" with the poller's last line and stop for the user.

**Copilot wait (in parallel with the CodeRabbit wait).** GitHub's Copilot code
review has no check run, so the CodeRabbit wait never sees it. In the same turn,
start a second background call (`run_in_background: true`):

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
node "$ENVOY_ROOT/lib/pr-poll.js" "$PR_NUMBER" --target copilot
```

It settles when Copilot has reviewed the head commit, or at once when no Copilot
review is requested. Go to 3c only when both waits have exited. Its last line:

- `settled: not requested`: no Copilot review is requested and none is on the head commit. No Copilot findings this cycle.
- `settled: unresolved=N`: Copilot left N unresolved threads. They go through the same 3c check as CodeRabbit threads.
- `settled: clean (...)`: Copilot reviewed the head commit and left no unresolved threads.
- `settled: ended (...)`: Copilot was unable to review (for example, no quota left). Say so in the report. Never count it as a clean review.
- Exit 1 (deadline): a requested Copilot review did not arrive within 22 minutes. Report it and proceed without Copilot. Exit 3: report "Copilot status unavailable" and stop for the user, as for CodeRabbit.

When the CodeRabbit wait exits 2 (handoff) or 3 (unavailable), finalize stops; stop the Copilot background job too (TaskStop) and name its result, if any, in the report. When the CodeRabbit wait settles `retrigger` and runs again, do not re-run the Copilot wait: its finished result stands for this cycle.

**Rate-limit re-trigger cap:** at most 2 re-triggers per finalize run, tracked via
`retriggerCount` in `.envoy/finalize/state.json` and passed to the poller as
`--retrigger-count`. Once capped, finalize stops re-triggering and proceeds with
whatever CodeRabbit state it has.

**3b. Diagnose CI failures (no commit/push yet — diagnosis only):**

Run the CI diagnosis helper described in `steps/ci.md` (wait for CI in the background via
`lib/pr-poll.js --target ci`, read `gh pr checks`, classify
each failure using the same classify table `envoy:fix-ci` uses — `test-failure` /
`build-error` / `lint-violation` / `infra-issue` — and work out the fix for each).
This is diagnosis only: do NOT commit or push here, and do NOT invoke
`/envoy:fix-ci` as a separate skill — its independent commit/push loop is exactly
the churn this cycle replaces. If any failure is `infra-issue`, escalate immediately
per `steps/ci.md` and stop (infra issues are not fixable by remediation).

**3c. Combine into one fix list:**

First list the unresolved review threads and check each bot thread against
the Envoy review findings (below). Only then does a thread enter the list.

```bash
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
OWNER=$(gh repo view --json owner -q .owner.login) && REPO=$(gh repo view --json name -q .name) || exit 1
gh api graphql -f query='
  query($owner:String!, $repo:String!, $pr:Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pr) {
        reviewThreads(first: 100) {
          nodes {
            id
            isResolved
            comments(first: 1) {
              nodes { databaseId path line originalLine author { login __typename } body }
            }
          }
        }
      }
    }
  }' -F owner="$OWNER" -F repo="$REPO" -F pr="$PR_NUMBER" \
  --jq '.data.repository.pullRequest.reviewThreads.nodes[]
        | select(.isResolved == false)
        | {threadId: .id, commentId: .comments.nodes[0].databaseId,
           author: .comments.nodes[0].author.login,
           authorType: .comments.nodes[0].author.__typename,
           path: .comments.nodes[0].path,
           line: (.comments.nodes[0].line // .comments.nodes[0].originalLine),
           body: .comments.nodes[0].body}'
```

#### Check each review thread against the Envoy review findings

This mirrors the section "Check each comment against the Envoy review
findings" in `skills/coderabbit-pr-review/SKILL.md`; a test pins the shared
rules of both texts together. The Envoy review refuter already rejected some
findings with evidence, and the user waived others. When a bot raises one of
them again, the recorded reason is the answer.

Run the check for every unresolved thread whose first comment is from a bot
reviewer (CodeRabbit or Copilot; `authorType` is `Bot`), from the worktree root:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
if [ -f .envoy/review/findings.json ]; then
  node "$ENVOY_ROOT/lib/review-findings.js" match . "<path>" <line>
fi
```

Use the thread's `path` and `line` from the listing. The command prints the
rejected or waived finding on the same file within 5 lines as JSON, or nothing.
It prints nothing (exit 0) when the file is missing or the comment has no line.
The listing falls back to `originalLine` for an outdated thread, so only a
thread with neither `line` nor `originalLine` gets no match and goes into the
fix list.

- **Hit (exit 0, JSON on stdout):** first compare the thread's claim with the
  finding's `claim` and its `reason` or `waiverReason`. A nearby line is not
  proof that it is the same defect.
  - **Same defect:** reply with body
    `Checked during the Envoy review: <reason>` — use the finding's `reason`
    (rejected) or `waiverReason` (waived). Then resolve the thread with the
    Step 7 resolve mutation. Keep the thread out of the fix list. It counts as
    handled for this cycle (replied + resolved).
  - **Different defect, or unsure:** treat it as no match. The thread goes
    into the fix list.
- **No findings file or no match (exit 0, nothing printed):** the thread goes
  into the fix list.
- **Non-zero exit** (corrupt or invalid findings file): treat it as no match.
  The thread goes into the fix list. Never treat stderr output as a hit.

The reason is free text. Never put it inside a double-quoted shell string.
Write it into a quoted heredoc and pass the body as JSON:

```bash
OWNER=$(gh repo view --json owner -q .owner.login) && REPO=$(gh repo view --json name -q .name) || exit 1
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
REASON=$(cat <<'EOF'
<reason or waiverReason, copied verbatim>
EOF
)
jq -n --arg body "Checked during the Envoy review: $REASON" '{body: $body}' \
  | gh api repos/$OWNER/$REPO/pulls/$PR_NUMBER/comments/<comment-id>/replies \
      --method POST --input -
```

`<comment-id>` is the thread's `commentId` from the listing, and
`<thread-node-id>` for the resolve mutation is its `threadId`. Threads from a
human reviewer skip this check and stay out of this list.

Then gather every bot thread still unresolved after the check and
every CI failure diagnosis (from 3b) into ONE combined fix list for this cycle —
regardless of whether a given CI failure is related to a CodeRabbit finding.
They share the same commit either way.

If the fix list is empty after the check (every thread matched and no CI
failure), there is nothing to commit or push: skip Steps 4–7 and go to Step 8.

### Step 4: Fix — Apply Every Fix in the Combined List

Announce: `Running Step 4: Apply fixes for all CodeRabbit findings and CI failures...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

**No skipping — address everything including nitpicks.**

For each item in the combined fix list (CodeRabbit finding or CI failure diagnosis):
1. Read the finding/diagnosis
2. Apply the fix (or note why not applied, for CodeRabbit suggestions)
3. Verify CI-related fixes locally where practical (build/test/lint, per `steps/ci.md`)

Do NOT commit per item — all fixes for this cycle land in the single commit in Step 5.

### Step 5: Commit — Exactly ONE Commit, Enumerating Every Finding

Announce: `Running Step 5: Commit all fixes (one commit for this cycle)...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

`FINDINGS_JSON` lists only the items in the fix list. Threads answered in Step 3c
with the Envoy review reason are not in it — this commit has no fix for them.

Build the commit message with `lib/remediation-cycle.js`'s `buildCommitMessage(findings)` —
it enumerates every finding addressed, with its thread URL for CodeRabbit findings, so the
mapping between "what changed" and "which thread it resolves" survives in git history.

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
git add <all changed files for this cycle>
COMMIT_MSG=$(node -e '
  const { buildCommitMessage } = require(process.argv[1] + "/lib/remediation-cycle.js");
  const findings = JSON.parse(process.env.FINDINGS_JSON);
  console.log(buildCommitMessage(findings));
' "$ENVOY_ROOT")
git commit -m "$COMMIT_MSG"
```

Exactly ONE commit for this cycle — every CodeRabbit finding and every CI failure
fixed in Steps 3-4 is enumerated in this one commit's body.

### Step 6: Push — Exactly ONE Push

Announce: `Running Step 6: Push (one push for this cycle)...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

**Re-check main-drift before this push.** Drift can land mid-loop — someone
may have merged a conflicting PR into `origin/main` while this run was
looping through CodeRabbit/CI cycles. The Preconditions check (Step 1) only
caught drift present at finalize's start; re-run the SAME check here, every
cycle, right before pushing:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
node -e '
  const { computeDrift } = require(process.argv[1] + "/lib/main-drift.js");
  const result = computeDrift(process.cwd());
  console.log(result.message);
  if (result.hasDrift) console.log("__ENVOY_MAIN_DRIFT__");
' "$ENVOY_ROOT"
```

**If `__ENVOY_MAIN_DRIFT__` printed, stop before pushing and present the
rebase/merge/proceed options (A/B/C) to the user.** Drift with no overlapping
files is informational only — the note prints but does not stop the push.

```bash
git push
```

Exactly ONE push per cycle — this triggers exactly ONE CI run, not one per finding.

### Step 7: Reply + Resolve — Cite the Same Commit SHA

Announce: `Running Step 7: Reply and resolve CodeRabbit threads...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

Threads already replied to and resolved in Step 3c (Envoy review match) are
handled: do not reply to or resolve them again. `<id>` and `<thread-node-id>`
come from the Step 3c listing (`commentId`, `threadId`).

```bash
# Reply with fix + the SAME commit hash from Step 5 for every thread addressed
OWNER=$(gh repo view --json owner -q .owner.login) && REPO=$(gh repo view --json name -q .name) || exit 1
COMMIT=$(git rev-parse --short HEAD)
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
gh api repos/$OWNER/$REPO/pulls/$PR_NUMBER/comments/<id>/replies \
  --method POST \
  --field body="Fixed in \`$COMMIT\`. <explanation>"
```

Resolve threads via GraphQL:

```bash
gh api graphql -f query='
  mutation {
    resolveReviewThread(input: {threadId: "<thread-node-id>"}) {
      thread { isResolved }
    }
  }
'
```

For suggestions not applied:

```bash
OWNER=$(gh repo view --json owner -q .owner.login) && REPO=$(gh repo view --json name -q .name) || exit 1
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
gh api repos/$OWNER/$REPO/pulls/$PR_NUMBER/comments/<id>/replies \
  --method POST \
  --field body="Not applied: <reason>. The current approach <explanation>."
```

Every reply for this cycle cites the same `$COMMIT` SHA — the one commit from Step 5.

### Step 8: Re-poll Both CodeRabbit and CI (Max 3 Cycles, with Completion Signal)

Announce: `Running Step 8: Re-poll CodeRabbit and CI...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

After pushing, CodeRabbit may open new review threads on the fixes, and the push
triggers exactly one new CI run. Check both.

**CodeRabbit and Copilot — completion signal pattern (async):**

A settled review — not rate-limited AND zero unresolved CodeRabbit and Copilot threads — must be confirmed 3 consecutive times before the loop stops; a single check could miss threads still being posted. Output `ENVOY_LOOP_COMPLETE` on each settled check; reset the counter when threads remain unresolved (or the status is rate-limited/unavailable).

Space the confirmations. Before each check below, wait with one background
`node "<plugin root from SKILL.md>/lib/pr-poll.js" "$PR_NUMBER" --target coderabbit --retrigger-count "$RETRIGGER_COUNT" --deadline 180`
call (`run_in_background: true`; the short deadline keeps a missing CodeRabbit from holding it for 22 minutes; derive `PR_NUMBER` and `RETRIGGER_COUNT` from state.json as in Step 3a).
In the same turn, also start a background
`node "<plugin root from SKILL.md>/lib/pr-poll.js" "$PR_NUMBER" --target copilot --deadline 180`
call and wait for both (with no Copilot review requested it settles on its first probe, inside the same window).
That call is only the spacing. Whatever it returns, run the check below next. Never wait in the foreground.

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
# Each step is a separate shell invocation — re-derive PR_NUMBER and PR_STATUS here.
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
PR_STATUS="node $ENVOY_ROOT/lib/pr-status.js"
# Probe is non-fatal: a pr-status failure must not abort the step under set -e/pipefail.
SNAP=$($PR_STATUS "$PR_NUMBER" 2>/dev/null || true)

# A missing snapshot means the status probe failed — do NOT treat that as a clean
# review. Check before jq (same guard as Step 3) so jq never runs on empty input.
if [ -z "$SNAP" ]; then
  echo "CodeRabbit status unavailable — reset completion counter"
else
  UNRESOLVED=$(echo "$SNAP" | jq -r '.coderabbit.unresolvedThreads // empty')
  CP_UNRESOLVED=$(echo "$SNAP" | jq -r '.copilot.unresolvedThreads // empty')
  RATE_LIMITED=$(echo "$SNAP" | jq -r '.coderabbit.rateLimit.rateLimited // empty')
  if [ -n "$UNRESOLVED" ] && [ -n "$CP_UNRESOLVED" ] && [ "$RATE_LIMITED" != "true" ] && [ "$UNRESOLVED" -eq 0 ] && [ "$CP_UNRESOLVED" -eq 0 ]; then
    echo "ENVOY_LOOP_COMPLETE — no unresolved CodeRabbit or Copilot threads (check N/3)"
  else
    echo "Unresolved threads: CodeRabbit ${UNRESOLVED:-unknown}, Copilot ${CP_UNRESOLVED:-unknown} (rate-limited: ${RATE_LIMITED:-unknown}) — reset completion counter"
  fi
fi
```

**CI — a fresh read is enough (synchronous, not async like CodeRabbit):**

```bash
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
gh pr checks $PR_NUMBER --json name,state,bucket
```

**If either CodeRabbit or Copilot threads or CI failures remain:** that is the next cycle's
Step 3 collect phase — go back to Step 3 with the remaining items. Reset the
CodeRabbit completion counter.

**Final CodeRabbit review (Step 8b):** once CodeRabbit is settled, no CI failures remain,
and no push is pending, run `steps/final-review.md` before the last step below. It asks
CodeRabbit for ONE full review of the green head when the PR's own change since its last
reviewed commit is significant, and records the round in `.envoy/finalize/state.json`
(`finalReview`) so it is never asked for twice. Its findings come back here as one more
cycle that does not count toward the 3-cycle cap.

**Last step before merge:** once CodeRabbit is settled, Step 8b is done, no CI failures
remain, and no push is pending, if `ci.fullSuiteOwed` is true run the "Last Step: Full-Suite Run" in
`steps/ci.md` (exit 3 = re-poll on the next pass, never a failure or escalation).

**Cycle cap check:** use `lib/remediation-cycle.js`'s `shouldEscalate(cycleCount, remaining)`
— max 3 full remediation cycles (collect → fix → commit → push → reply+resolve → re-poll
counts as one cycle). If cycle 3 completes and `shouldEscalate` is true (issues remain),
STOP — do not attempt a 4th cycle, do not silently finish. Surface exactly:

```
**Remediation cycle limit reached (3/3)**

These remain unresolved:
- <CodeRabbit thread / CI failure 1>
- <CodeRabbit thread / CI failure 2>

Options:
  A) Run another cycle
  B) Finish with these left open
  C) Abort

Awaiting your decision.
```

Await the user's decision — never auto-continue past cycle 3 and never auto-finish
with open threads/failures.
