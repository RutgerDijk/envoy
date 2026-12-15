# Finalize — Step 8b: Final CodeRabbit review (one round, on the green head)

A repo that sets CodeRabbit's `auto_incremental_review: false` gets one review
when the PR opens; every later push gets "Review skipped". Without this step
nothing looks at the fixes, or at anything else the PR changed after that
review. Asking `@coderabbitai review` after a main merge makes CodeRabbit
re-read main's merged files. So, once the PR is green, finalize asks for ONE
`@coderabbitai full review` (a full review reads the PR against its base, so
main's files are not in it), and only when the PR's own change since
CodeRabbit's last reviewed commit is significant. Small fix-ups get no review.

Helper module: `lib/coderabbit-final-review.js`.
- `check <pr>` finds the commit CodeRabbit last reviewed and compares the PR's
  patch against its base at that commit with its patch now, each from its own
  merge base, so a main merge adds nothing. It prints
  `{lastReviewedSha, headSha, ownChangedLines, changedFiles, newFiles, sensitiveHits, significant, reason, warnings}`.
  Significant means more own changed lines than the limit (default 150), a new
  file, or a changed file on a sensitive path (default: the detected stacks'
  `## Sensitive Paths`). The project sets these in its CLAUDE.md
  `## CodeRabbit Final Review` section (see the Workflow wiki page).
- `reviewed <pr> --since <iso> --retrigger-count N` says whether the requested
  full review landed on the head commit, and if not, what to do about it
  (`action`, from the shared `shouldReTrigger` decision).

Exit codes of both: 0 = the JSON is printed, 3 = unavailable (gh or git
failed; the reason is on stderr), 64 = usage error.

### When

Run this step from Step 8 (`steps/coderabbit.md`) once CodeRabbit is settled
(the completion signal), `FAILED` is 0 and no fix commit or push is pending,
and before the "Last step before merge" full-suite run, so the full suite runs
on the final code.

Announce: `Running Step 8b: Final CodeRabbit review check...`

### 8b.1 Read the recorded round

```bash
jq -c '.finalReview // empty' .envoy/finalize/state.json
```

- `status` is `requested`: the round was asked for (by this run, or a run that
  stopped). Never ask again; go to 8b.4 and wait for it.
- `status` is `reviewed` or `not-performed`: the round is over. Never ask for it
  again in this finalize run; go back to Step 8's full-suite step.
- `status` is `not-needed` and its `headSha` is the PR's head commit
  (`gh pr view --json headRefOid -q .headRefOid`): nothing changed since the
  check; go back to Step 8.
- Nothing recorded, a check with no `status` (it was significant but the
  request was never posted), or `not-needed` for an older head (a push came
  after the check): run 8b.2.

### 8b.2 Check the own change

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
CHECK=$(node "$ENVOY_ROOT/lib/coderabbit-final-review.js" check "$PR_NUMBER") || exit 3
echo "$CHECK" | jq -c '{lastReviewedSha, headSha, ownChangedLines, newFiles, sensitiveHits, significant, reason, warnings}'
jq --argjson c "$CHECK" \
  '.finalReview = ($c | del(.changedFiles) | (if .significant then . else .status = "not-needed" end) | .checkedAt = (now | todate))
   | .updatedAt = (now | todate)' \
  .envoy/finalize/state.json > .envoy/finalize/state.json.tmp \
  && mv .envoy/finalize/state.json.tmp .envoy/finalize/state.json
```

- **Exit 3:** report `final-review check unavailable: <stderr line>` and stop
  for the user. Do not post a review request on a check that did not run.
- **`significant` is false:** no request. Keep `reason` and `ownChangedLines`
  for the Step 11 report (`— Not needed: <reason>`), and print each `warnings`
  line there too. Go back to Step 8.
- **`significant` is true:** run 8b.3.

### 8b.3 Ask for the full review (once)

Post the request and take its time from GitHub's answer, not the local clock:

```bash
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
REQUESTED_AT=$(gh api "repos/{owner}/{repo}/issues/$PR_NUMBER/comments" -f body='@coderabbitai full review' --jq '.created_at') || exit 1
: "${REQUESTED_AT:?posting the full-review request returned no time}"
jq --arg at "$REQUESTED_AT" '.finalReview.status = "requested" | .finalReview.requestedAt = $at | .updatedAt = (now | todate)' \
  .envoy/finalize/state.json > .envoy/finalize/state.json.tmp \
  && mv .envoy/finalize/state.json.tmp .envoy/finalize/state.json
```

`requestedAt` is the first request. A re-trigger in 8b.5 posts the same
command again but keeps `requestedAt`, so a review that answers the first
request still counts. The state is written after the post on purpose: if the
session dies in between, the next run asks once more, which costs one review;
the other order could leave a round marked `requested` that was never asked for.

### 8b.4 Wait in the background

One Bash call with `run_in_background: true`; Claude is re-invoked when it exits:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
RETRIGGER_COUNT=$(jq -r '.retriggerCount // 0' .envoy/finalize/state.json 2>/dev/null || echo 0)
node "$ENVOY_ROOT/lib/pr-poll.js" "$PR_NUMBER" --target coderabbit --retrigger-count "$RETRIGGER_COUNT"
```

The poller only spaces the wait here. CodeRabbit's check on the head may
already be finished from the skipped push, so a fast `settled: clean` says
nothing about the full review. Whatever it exits with (0, 1 or 2), run 8b.5
next; the confirm decides. Exit 3 (persistently unavailable): report "CodeRabbit
status unavailable" with the poller's last line and stop for the user, as in
Step 3a.

### 8b.5 Confirm the review happened

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
SINCE=$(jq -r '.finalReview.requestedAt // empty' .envoy/finalize/state.json)
: "${SINCE:?no finalReview.requestedAt in .envoy/finalize/state.json}"
RETRIGGER_COUNT=$(jq -r '.retriggerCount // 0' .envoy/finalize/state.json 2>/dev/null || echo 0)
node "$ENVOY_ROOT/lib/coderabbit-final-review.js" reviewed "$PR_NUMBER" --since "$SINCE" --retrigger-count "$RETRIGGER_COUNT"
```

Done means a CodeRabbit review on the head commit submitted after the request,
or a summary comment edited after it whose "reviewed" coverage marker names the
head (never while it says "Currently processing", and never the commits line
alone, which an unfinished review may already carry). A limit
notice after the request (a comment, or CodeRabbit's status or check
description such as a green "Review rate limited") is `blocked`. Branch on
`action`:

- `none`: the review happened. Set `.finalReview.status = "reviewed"`. Go to
  Step 3c with the threads it left (`steps/coderabbit.md`) and run one more
  remediation cycle, Steps 3c–8: check each thread against the Envoy review
  findings, fix every remaining finding (a behaviour fix gets its failing test
  first, `envoy:test-driven-development`), ONE commit, ONE push, reply and
  resolve. This cycle does not count toward the 3-cycle cap, and it is the last
  CodeRabbit round: Step 8b runs again after it, reads `reviewed` in 8b.1 and
  does not ask again. With no threads left, the final review was clean.
- `pending`: no review and no notice yet, less than 30 minutes after
  `requestedAt`; CodeRabbit may still be working. Wait again (8b.4), then
  confirm again. The time is counted from `requestedAt`, so a lost context
  does not restart it.
- `expired`: no review and no notice 30 minutes after `requestedAt`. Set
  `.finalReview.status = "not-performed"` and report
  `CodeRabbit's final full review did not arrive within 30 minutes`.
- `wait`: the limit resets within 10 minutes. Space one background
  `node "<plugin root from SKILL.md>/lib/pr-poll.js" "$PR_NUMBER" --target coderabbit --retrigger-count "$RETRIGGER_COUNT" --deadline <waitSeconds>`
  call (`run_in_background: true`, `waitSeconds` from the JSON); any result of
  it only counts as spacing. Then confirm again (the reset has passed, so the
  action is `retrigger`).
- `retrigger`: the reset has passed. Post the request again, bump
  `retriggerCount`, keep `requestedAt`, then wait (8b.4):
  ```bash
  PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
  : "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
  gh api "repos/{owner}/{repo}/issues/$PR_NUMBER/comments" -f body='@coderabbitai full review' --jq '.created_at' || exit 1
  jq '.retriggerCount = ((.retriggerCount // 0) + 1)' .envoy/finalize/state.json > .envoy/finalize/state.json.tmp \
    && mv .envoy/finalize/state.json.tmp .envoy/finalize/state.json
  ```
- `capped`: the 2 re-triggers of this run are used up (Step 3a re-triggers
  count too; the budget is per finalize run). Set
  `.finalReview.status = "not-performed"` and report the `blocked` notice and
  that the re-trigger budget was spent.
- `handoff`: the limit resets more than 10 minutes out. Do not wait. Set
  `.finalReview.status = "not-performed"` and report:
  `CodeRabbit's final full review is limited until <resetsAt>: post "@coderabbitai full review" after that, then run /envoy:coderabbit-pr-review on its findings.`

A status update is one `jq` write, for example:

```bash
jq '.finalReview.status = "reviewed" | .updatedAt = (now | todate)' .envoy/finalize/state.json > .envoy/finalize/state.json.tmp \
  && mv .envoy/finalize/state.json.tmp .envoy/finalize/state.json
```

Never call a review that did not happen clean. `not-performed` goes into the
Step 11 report as `✗ Not performed: <blocked notice or "did not arrive">`, so
the user decides whether to merge without it. After `not-performed`, go back to
Step 8's full-suite step; there is nothing to fix.
