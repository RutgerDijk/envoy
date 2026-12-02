# Review — Layer 1: AI code review (Small+ tiers)

Announce: `Running Layer 1: AI Code Review...`

**YOU MUST spawn an Agent tool call here with `subagent_type: "envoy:code-reviewer"`. Inline review without spawning an agent is wrong. Do not skip this.**

**If you do not spawn an Agent tool call, STOP — do not proceed to Layer 2.**

`$FINDINGS_CLI` below is the findings CLI defined in `SKILL.md` (section
"4. Inputs produced by preflight"). Write it out in full in each Bash call;
shell variables do not carry over between calls.

`${KNOWN_PATTERNS}` is populated from preflight's `### Known patterns`
output (preflight.js loads it via `lib/learning-loader.js` —
confirmed review/CodeRabbit patterns filtered to the diff's detected
stacks, plus team corrections from `memory/corrections.md` and
`~/.claude/learnings/corrections.md` — and renders it with
`formatReminders()`). Paste the section body verbatim, including
`(none recorded)` or any "could not be read" line.

`${relevanceBriefing}` is populated from preflight's `### File relevance`
output: preflight lists the files changed in the handoff's
`baseSha..headSha` (deleted files excluded) and scores them with
`lib/relevance-scorer.js` `scoreTaskRelevance()` — changed files are
`full`, and heat decays per hop along the forward import chain
(1 hop ≈ focused, 2 ≈ skim, 3 ≈ skip; maxDepth 3, walk capped at 200
files) — then renders the list with `formatForPrompt()`. Limitation:
the walk only follows what the changed files import; files that import
the changed files are NOT discovered. Paste the section body verbatim,
including any cap line or "could not be computed" line — in the latter
case the reviewer falls back to reading the diff directly.

In both prompts, replace `baseSha..headSha` with the range preflight
printed, `<issue>` with the issue number, and `<stack-common-mistakes>`
with the `## Common Mistakes` section paths of the detected stack profiles.

### Step 1: Start the findings file

Expand `$FINDINGS_CLI` to the full command from SKILL.md before running:
a literal `$FINDINGS_CLI` in a fresh shell runs nothing.

Run, with the issue number and branch preflight printed from the pickup
handoff:

```bash
$FINDINGS_CLI init . --issue <issue> --branch <branch>
rm -f .envoy/review/l1-base
```

`init` starts a new pass. On a re-run for the same branch it carries only
rejected and waived findings forward. A corrupt or invalid findings file
is moved to `findings.corrupt-<time>.json` (stderr names it; its waivers
and rejections are there) and the pass starts fresh. Removing `.envoy/review/l1-base`
clears the fix base of an earlier pass; Apply Fixes writes a new one before
this pass's first fix.

### Step 2: Dispatch the reviewers in the same message

Always dispatch the code reviewer. When preflight's `### Security` section
printed `securitySensitive: true`, also dispatch the security auditor, in
the **same message** as the code reviewer (two Agent tool calls in one
reply), so both run concurrently. When it printed `securitySensitive: false`,
dispatch only the code reviewer and report the security auditor as
`⊘ (not security-sensitive)`.

Both are fresh **Sonnet** agents with NO implementation context. They are
read-only. The code reviewer uses **iterative retrieval** to understand
codebase context:

```
Agent({
  subagent_type: "envoy:code-reviewer",
  model: "sonnet",
  description: "AI code review",
  prompt: `You are reviewing code changes. Context provided via files, not inline.

  FIRST: Read contexts/iterative-retrieval.md for the retrieval protocol.

  **Diff range:** baseSha..headSha

  **Pre-scored file relevance (from dependency analysis):**
  ${relevanceBriefing}

  Use these scores to guide your retrieval — start with 'full' and 'focused'
  files, then expand if needed:
  1. Read git diff baseSha..headSha (if the range is unavailable: git diff main...HEAD)
  2. Read 'full' relevance files first, then 'focused' files
  3. If <3 files scored >=0.7 after reading pre-scored files, follow one more hop
  4. Stop when 3+ files have relevance >=0.7 or 3 cycles done

  Report your retrieval context before reviewing.

  Also read:
  - The acceptance criteria: the "acceptance" lists of the task blocks in .envoy-tasks/<issue>.json
  - The stack common mistakes: <stack-common-mistakes> (patterns to check)

  **Learnings (flag recurrences of known patterns; do not flag code that follows a team correction):**
  ${KNOWN_PATTERNS}

  Focus areas:
  1. Spec/acceptance criteria compliance
  2. TDD verification: git log shows test commits before implementation?
  3. Correctness: an input, state or order of calls that produces a wrong result
  4. Codebase pattern consistency (informed by retrieved context)
  5. Stack profile common mistakes

  Do not check:
  - Style, naming and formatting (Layer 0 work)

  Report a finding only when it has a concrete case: an input or state
  that produces a wrong result. A finding with no concrete case is not
  reported.

  Tools allowed: Read, Grep, Glob ONLY (read-only review)

  Output format (your final message):
  **Retrieval context:**
  - <file> (<score>) — <reason>

  **Review findings:** a JSON array in the finding shape of
  lib/schemas/review-findings.json (the findings tool adds source from
  --source code-reviewer). Each element has exactly "file", "line"
  (integer >= 0), "claim" (the concrete case), "what", "why", "fix",
  "ifSkipped" and "level" ("issue" | "concern" | "note"). Output [] when
  nothing qualifies. Fence it: exactly one fenced json block in the whole reply,
  containing the array, and nothing after it.
  `
})
```

Only when preflight printed `securitySensitive: true` — in the same
message as the code reviewer above:

```
Agent({
  subagent_type: "envoy:security-audit",
  model: "sonnet",
  description: "Security audit of the diff",
  prompt: `You are auditing the security of a diff. Context provided via files, not inline.

  **Diff range:** baseSha..headSha
  Read git diff baseSha..headSha and the code the changed lines reach.
  Audit only that diff, not the whole repo.

  **Pre-scored file relevance (from dependency analysis):**
  ${relevanceBriefing}

  Also read:
  - The acceptance criteria: the "acceptance" lists of the task blocks in .envoy-tasks/<issue>.json
  - The stack common mistakes: <stack-common-mistakes>

  **Learnings (flag recurrences of known patterns; do not flag code that follows a team correction):**
  ${KNOWN_PATTERNS}

  Report a finding only when it names an actor, a failed control, a
  crossed trust boundary and a concrete result.

  Tools allowed: Read, Grep, Glob ONLY (read-only audit)

  Output format (your final message): a JSON array in the finding shape of
  lib/schemas/review-findings.json (the findings tool adds source from
  --source security-audit). Each element has exactly "file", "line"
  (integer >= 0), "claim", "what", "why", "fix", "ifSkipped" and "level"
  ("issue" | "concern" | "note"). Output [] when nothing qualifies. Fence
  it: exactly one fenced json block in the whole reply, containing the
  array, and nothing after it.
  `
})
```

### Step 3: Save each reviewer's findings

For each reviewer's final message, take the content of its single fenced
json block and save it with the Write tool to
`.envoy/review/reply-<source>.json` (`<source>` is `code-reviewer` or
`security-audit`). Overwrite on every pass; never reuse a file from an
earlier pass. Then add it to the findings file:

```bash
$FINDINGS_CLI add . .envoy/review/reply-code-reviewer.json --source code-reviewer
# only if the auditor was dispatched:
$FINDINGS_CLI add . .envoy/review/reply-security-audit.json --source security-audit
```

`add` exits 0 and prints `added N finding(s)` when the reply is valid. It
exits 1 and prints the schema errors when the reply is not valid JSON or
not an array in the finding shape (a missing json block counts as invalid).

**Invalid reply — retry once.** Send the reply back to the same reviewer
once with SendMessage to the agent id returned by that reviewer's Agent
call, quoting the printed schema errors and asking for the corrected array
as one fenced json block. Save the new reply and run `add`
again.

**Second failure — record it, do not retry again.** If the second reply
also fails, record ONE finding for that reviewer in the findings file and
mark it `needs_validation`:

1. Write `.envoy/review/reply-<source>.json` with this one-element array
   (fill in the reviewer name):

   ```json
   [
     {
       "file": ".envoy/review/findings.json",
       "line": 0,
       "claim": "Reviewer <source> returned no valid findings JSON after one retry, so its review of this diff is missing.",
       "what": "The <source> reply failed the findings schema twice.",
       "why": "Its findings, if any, are not in the findings file.",
       "fix": "Re-run the <source> review or review its focus areas by hand.",
       "ifSkipped": "Defects that <source> would have found ship unreviewed.",
       "level": "concern"
     }
   ]
   ```

2. Run `$FINDINGS_CLI add . .envoy/review/reply-<source>.json --source <source>`.
3. Find the id of the finding just added (the last one with that source):

   ```bash
   node -e 'const d=require("./.envoy/review/findings.json");const f=d.findings.filter(x=>x.source===process.argv[1]);console.log(f[f.length-1].id)' <source>
   ```

4. Write `.envoy/review/verdict-<source>.json` (overwrite on every pass;
   never reuse a file from an earlier pass) and apply it:

   ```json
   [{ "id": "<id>", "verdict": "needs_validation", "question": "Reviewer <source> failed to return valid findings JSON twice. Re-run it or review its areas by hand?" }]
   ```

   ```bash
   $FINDINGS_CLI verdicts . .envoy/review/verdict-<source>.json
   ```

Report the failed reviewer by name in the Layer 1 result.

Now that security is no longer excluded for the code reviewer, the same
defect can arrive from both reviewers. Do not dedupe here; the refuter
in Step 4 handles duplicates.

### Step 4: Refute the issue and concern findings

Before anything is fixed, a fresh read-only refuter that did not write the
findings tries to disprove each one. Run this step after both reviewers'
findings are added in Step 3, and before "Apply Fixes from Layer 1".

`note` findings are not sent to the refuter. They get tier `finish` and
resolution `reported` automatically when `verdicts` runs below.

Collect the input (expand `$FINDINGS_CLI` as in Step 1). The `issue` and
`concern` findings of this pass that have no verdict yet:

```bash
node -e 'const d=require("./.envoy/review/findings.json");console.log(JSON.stringify(d.findings.filter(f=>(f.level==="issue"||f.level==="concern")&&f.verdict===undefined),null,2))'
```

The findings rejected in a previous pass, with their reasons (carried over
by `init`):

```bash
$FINDINGS_CLI rejected .
```

If there are no `issue` or `concern` findings without a verdict, skip the
dispatch: write `[]` to `.envoy/review/verdicts-refuter.json`, still run the
`verdicts` command below (so notes get tier `finish`), and report the refuter
as `⊘ (nothing to refute)`.

Otherwise dispatch the refuter, a fresh **Sonnet** agent with NO
implementation context:

```
Agent({
  subagent_type: "envoy:finding-refuter",
  model: "sonnet",
  description: "Refute review findings",
  prompt: `You are refuting review findings. You did not write them; try to disprove each one.

  **Findings to judge (the issue and concern findings of this pass):**
  <paste the JSON array printed by the node -e command above>

  **Findings rejected in a previous pass (with reasons):**
  <paste the JSON printed by $FINDINGS_CLI rejected .>

  When a finding repeats a previous-pass rejection, match it to the earlier
  rejection, then re-verify the earlier reason against the current code
  (the line, its callees and the inputs that reach it). Reuse it only if it
  still holds and return "rejected" with that reason; otherwise judge the
  finding fresh. An earlier rejection whose
  reason is "duplicate of …" is never reused; judge that finding from the
  code. The previous-pass list is reference only: return verdicts only for
  ids in the findings-to-judge list.

  Read each finding's file and line yourself. Return one verdict per id:
  "confirmed" with file:line "evidence", "rejected" with a "reason", or
  "needs_validation" with the "question" you cannot answer from the code;
  every verdict carries a "tier" ("floor" | "reflex" | "finish"). The same
  defect from two sources: confirm one, reject the other with reason
  "duplicate of <id>".

  Tools allowed: Read, Grep, Glob ONLY (read-only)

  Output format (your final message): a JSON array of verdicts. Fence it:
  exactly one fenced json block in the whole reply, containing the array,
  and nothing after it.
  `
})
```

Take the content of the refuter's single fenced json block and save it with
the Write tool to `.envoy/review/verdicts-refuter.json`. Overwrite on every
pass; never reuse a file from an earlier pass. Then apply it:

```bash
$FINDINGS_CLI verdicts . .envoy/review/verdicts-refuter.json
```

`verdicts` exits 0 when every verdict is valid. It exits 1 and prints the
errors when the reply is not a JSON array, an id is unknown, a `confirmed`
verdict has no tier or a `rejected` verdict has no reason.

**Invalid reply — retry once.** Send the reply back to the refuter once with
SendMessage to the agent id returned by its Agent call, quoting the printed
errors and asking for the corrected array as one fenced json block. Save the
new reply over `.envoy/review/verdicts-refuter.json` and run `verdicts`
again.

**Second failure — do not retry again.** Report the refuter failure by name
in the Layer 1 result. The `issue` and `concern` findings stay without a
verdict, which keeps the review status at `changes-required`.

## Apply Fixes from Layer 1

Resolve the findings by tier.

The findings come from `.envoy/review/findings.json`, not from the reviewer
text. Each reviewer's single fenced json block was saved to a temp file in
Step 3, `$FINDINGS_CLI add` parsed it into the findings file, and Step 4
gave each finding a verdict and a tier. Act on the findings the file holds,
by verdict and tier. The rules are mechanical; do not judge a finding again
here (expand `$FINDINGS_CLI` as in Step 1).

Print the findings with their verdict, tier and resolution:

```bash
node -e 'const d=require("./.envoy/review/findings.json");for(const f of d.findings)console.log([f.id,f.level,f.verdict||"-",f.tier||"-",f.resolution,f.file+":"+f.line,f.claim].join(" | "))'
```

**1. `needs_validation` — ask the user first.** For each `needs_validation`
finding, ask the user through `AskUserQuestion`, using the refuter's
`question` text as the question (add the finding's file:line and claim).
Offer "Confirmed (real defect)" and "Rejected (not a defect)". Save the
answer as a verdict with the Write tool to
`.envoy/review/verdicts-user.json` (overwrite on every pass), then apply it:

```json
[
  { "id": "<id>", "verdict": "confirmed", "tier": "floor|reflex|finish", "evidence": "<user answer>" },
  { "id": "<id>", "verdict": "rejected", "reason": "<user answer>" }
]
```

```bash
$FINDINGS_CLI verdicts . .envoy/review/verdicts-user.json
```

A confirmed answer carries a tier: keep the tier the refuter gave, or ask
the user for it in the same question when the refuter gave none. The
finding is then resolved by the rules below, like every other confirmed
finding.

Before the first fix commit, write the commit Layer 1 fixes start from to a
file (shell variables do not carry over between Bash calls); the 0.5 re-run
and the handoff's `layer1Committed` read it:

```bash
git rev-parse HEAD > .envoy/review/l1-base
```

**2. Confirmed `floor` — fix it, no question.** A confirmed `floor` finding
is always fixed. Do not ask the user and do not offer a waiver
(`$FINDINGS_CLI waive` refuses a floor finding). Fix it, commit, and record
the fix commit:

```bash
git add -- <fixed-files>
git commit -m "fix: <what the finding was> (review <id>)"
$FINDINGS_CLI resolve . <id> <sha>
```

`<sha>` is the commit you just made (`git rev-parse --short HEAD`). One
commit may fix several findings; run `resolve` once per finding id.

**3. Confirmed `reflex` — the user decides: fix (recommended) or waive.** For
each confirmed `reflex` finding, ask the user through `AskUserQuestion` with
the finding's file:line, claim and fix, and two options:

- "Fix it (Recommended)" — fix, commit and run
  `$FINDINGS_CLI resolve . <id> <sha>` as for floor.
- "Waive it" — the user gives a reason specific to this change (why this
  defect is acceptable in this diff, not a general "low priority"). The
  reason passed to `waive` is the user's own answer text, quoted as given:
  never agent-written, never reworded or summarised by the agent:

```bash
$FINDINGS_CLI waive . <id> "<the user's answer text>"
```

Only the user grants a waiver. The agent never waives on its own: not to
save time, not because the fix looks risky, not for a finding the agent
thinks is minor. If the user's reason is generic, ask once more for a reason
specific to this change.

**4. `finish` and `rejected` — report, do not act.** Confirmed `finish`
findings and `note` findings (tier `finish`, resolution `reported`) are
listed in the Layer 1 report with their tier and not acted on. `rejected`
findings are listed with the refuter's or the user's reason and not acted
on. Do not fix them in this pass.

**5. Read the status.** When every finding is resolved, run:

```bash
$FINDINGS_CLI status .
```

The first line is `approved` or `changes-required`; the count lines
(`open`, `fixed`, `waived`, `rejected`, `reported`, `needs_validation`) feed
the Layer 1 report row and the handoff (see "Write the finalize handoff" in
SKILL.md). Never write the status by hand. A `changes-required` status means
a finding is still open; name it in the Layer 1 result.

## If Layer 1 Produced Fixes: Re-run Layer 0.5

When Layer 1 fixes introduce new code, re-run cleanup but **scoped to files changed by Layer 1 fixes only**. Same five categories, same order, same test-after-each rule. This prevents review fixes from introducing new slop.

```bash
# Get files changed by all Layer 1 fix commits (base written before the first fix)
L1_FILES=$(git diff --name-only "$(cat .envoy/review/l1-base)"..HEAD)
```

Run the cleanup agent again with the diff scoped to these files. Commit messages use the same pattern but this pass appears as "0.5 re-run" in the report.

## If Layer 1 Produced Fixes: Re-run Layer 0.75 (Tests)

Layer 0.75 is the authoritative full-suite gate that decides
`reviewStatus`, but it runs *before* Layer 1 — so its result describes the
tree as it was before Layer 1 (and the 0.5 re-run) committed anything. A
result from a tree that is no longer HEAD cannot gate anything.

So whenever Layer 1 produced any commit — its own fixes or the 0.5 re-run's
— re-run `layers/tests.md` in full against the current HEAD, after those
commits land. Same commands, same pass/fail/skip rules. This pass appears
as "0.75 re-run" in the report.

**`testsLayerStatus` comes from this re-run when it happens**, and from the
original Layer 0.75 pass only when Layer 1 produced no commits. Never carry
the pre-fix `passed` forward over a post-fix tree.

If Layer 1 produced no commits, skip the re-run and report `⊘ (no L1
fixes)`.
