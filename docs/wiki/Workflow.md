# Workflow

The full Envoy pipeline from idea to merged PR.

```
brainstorm → pickup → review → finalize → cleanup
```

## 1. Brainstorm

```
/envoy:brainstorm "Add user profile editing"
```

Socratic dialogue that produces a GitHub issue with design, architecture, acceptance criteria, and a full implementation task list (with exact file paths) for use by `/envoy:pickup`.

- **Questions:** every question goes through the AskUserQuestion tool, one question per call, recommended option first. The options are the multiple choice (2–4).
- **Phase 1.5 (repo exploration):** when `docs/out-of-scope.md` exists, brainstorm reads it. An idea an earlier issue left out is named as excluded before (with its issue number) and not proposed again unless the user asks.
- **Phase 2:** widen before you narrow. List every approach, including the simplest one and doing nothing, then narrow to one and say why it wins.
- **Payload:** the task list is drafted once as `.envoy/brainstorm/tasks-payload.json` (gitignored, in the repo). Each task has `intent`, `behavior` and `acceptance`, and optionally `reviewFocus` (at most 5) and `dependsOn`. At the top level, `constraints` holds list-wide rules and `outOfScope` lists each idea left out, with its reason. One task is what one implementer finishes in one context window.
- **Builder check:** before the issue is created, a fresh agent runs a builder check: it reads the payload as its implementer (`steps/builder-check.md`) and returns open questions, untestable behaviour lines and proposed `constraints` / `reviewFocus`. Each question goes to the user; the check runs at most two runs in total. A final gate shows the proposed lines and lets the user keep all or strike lines.
- **Validation:** `write-tasks.js --check` must pass on the payload before the issue step. The issue carries the rendered `## Tasks` section and the machine block that pickup reads.

Use `--design-only` to stop after the design doc (no plan).

## 2. Pickup

```
/envoy:pickup 42
```

- Fetches the GitHub issue
- Creates a git worktree from the feature branch
- Loads the spec and detects stack profiles
- Step 6c records the issue's top-level out-of-scope list in `docs/out-of-scope.md` (one line per idea, committed before task 1), so a later brainstorm does not propose it again
- Shows plan summary and waits for approval before executing tasks

Execution:
- Tasks run in `dependsOn` order. A dependency cycle or an unknown id is fatal in preflight.
- A parallel wave or a batch holds only ready tasks: tasks whose `dependsOn` are all done, printed by `preflight.js --ready`. Pickup recomputes the ready set after each wave, so a task that depends on a batched task waits for it.
- One task is what one implementer finishes in one context window.
- Every Agent dispatch names its model: the implementer runs with `model: "opus"`, the spec-compliance and code-quality reviewers with `model: "sonnet"` (both in one message).
- The issue-wide `constraints` and the task's `reviewFocus` reach the implementer and both reviewers.
- Fix rounds are capped at three. Rounds 1 and 2 go to the same implementer through `SendMessage`; round 3 goes to a fresh implementer with no history. If findings are still open after round 3, pickup stops and asks the user through AskUserQuestion — never a fourth round.

Use `--plan-only` to stop after workspace setup.

## 3. Review (Local)

```
/envoy:review
```

Layered local review, complexity-tier gated:

| Layer | What | When |
|-------|------|------|
| 0. Lint | `npm run lint` | Always |
| 0.5. Cleanup | Fresh agent removes AI slop from diff | Small+ |
| 0.75. Tests | Full test suite | Small+ |
| 1. AI Review (Sonnet) | Code reviewer (+ security auditor), refuter, tiered findings | Small+ |
| 2. Visual Review | `envoy:visual-review` at 375 and 1280 px with a fresh judge | Medium+, or any frontend diff |
| 3. Doc Gaps | Missing docstrings, outdated docs | Medium+ |

The AI reviewer uses **iterative retrieval** — up to 3 cycles reading related files to understand codebase context, not just the diff.

**Findings file.** Layer 1 records every finding in `.envoy/review/findings.json` through `lib/review-findings.js` (`init`, `add`, `verdicts`, `waive`, `resolve`, `status`, `match`). The code reviewer always runs. When review preflight prints `securitySensitive` as true (a changed file matches a stack's `## Sensitive Paths` glob), the security-audit agent runs in the same message.

**Refuter.** Before anything is fixed, a fresh read-only `finding-refuter` agent (Sonnet) gives each issue or concern a verdict — `confirmed`, `rejected` (with a reason) or `needs_validation` (with a question) — and a tier.

**Tiers.** Findings are resolved by tier, mechanically:
- `floor` — always fixed; no question, no waiver (a confirmed security finding is floor).
- `reflex` — the user decides: fix (recommended) or waive. A waiver carries the user's own words as the reason; the agent never waives on its own.
- `finish` — reported, not acted on (notes land here too).

`needs_validation` findings are put to the user through AskUserQuestion first. `rejected` findings are reported with their reason.

**Status.** The status is computed: `review-findings.js status` prints `approved` or `changes-required`; the handoff's `reviewStatus` comes from that output (or `needs-fixes` when another layer failed). Nobody types `approved` by hand. Rejected and waived findings carry into the next pass.

Review does not fork: Layer 1 asks the user through AskUserQuestion, and a forked context may not reach the user.

## 4. Finalize (Ship It)

```
/envoy:finalize
```

Assumes `/envoy:review` has already run. No local reviews here.

1. Push branch and create PR. The PR body carries `## Review evidence` (one line per review layer with its status and counts, then each waived finding with its reason) and `## Reversibility` (`two-way`, or `one-way: <reason>` when a changed file matches a detected stack's `## One-Way Changes` glob), both from `lib/pr-evidence.js`, before the Envoy trail. There is no Test Plan check-box list.
2. Poll GitHub CodeRabbit and Copilot in parallel via the shared `lib/pr-status.js` snapshot (`lib/pr-poll.js --target coderabbit` and `--target copilot`) — unresolved review threads (GraphQL, not REST comment counts) plus rate-limit state (exponential backoff, 22min max). Copilot has no check run: its wait settles on a Copilot review of the head commit, or at once when no Copilot review is requested
3. Address every finding through `envoy:coderabbit-pr-review`. Before a bot thread (CodeRabbit or Copilot) enters the fix list, finalize checks it with `review-findings.js match`: a thread that repeats a finding review rejected or the user waived gets the recorded reason as its reply, is resolved and stays out of the fix list; everything else, nitpicks included, is fixed
4. Reply to each comment with fix + commit hash (or the recorded reason), resolve thread
5. Push fixes, re-poll (max 3 cycles)
6. Poll CI, auto-fix failures via `/envoy:fix-ci`
7. Final CodeRabbit review (Step 8b): once the PR is green, ask for ONE `@coderabbitai full review` when the PR's own change since CodeRabbit's last reviewed commit is significant (see below)
8. Final verification: tests, build, lint, zero unresolved conversations (read from the same `lib/pr-status.js` snapshot)
9. Wiki sync

Uses the **completion signal protocol** — a settled review (not rate-limited AND zero unresolved CodeRabbit threads) must be confirmed 3 consecutive times before the loop stops.

### Final CodeRabbit review

A repo that sets CodeRabbit's `auto_incremental_review: false` gets one review when the PR opens; every later push gets "Review skipped". Without a last round, nothing looks at the fixes or at anything else the PR changed after that review, and asking `@coderabbitai review` after a main merge makes CodeRabbit re-read main's merged files.

So once CodeRabbit is settled, CI is green and nothing is left to push, finalize runs `lib/coderabbit-final-review.js check <pr>`:

- **Last reviewed commit:** the latest of CodeRabbit's PR reviews (their commit) and the commit its summary comment says it covered (a review with no findings leaves no PR review).
- **Own change:** the PR's patch against its base at that commit and its patch now, each from its own merge base, compared file by file as added and removed lines. A file only main changed is in neither patch, so a main merge adds nothing. A mode-only change (no lines, no binary content) is not counted.
- **Significant:** more own changed lines than the limit, any new file, or any changed file on a sensitive path.

Significant → finalize posts `@coderabbitai full review` once (a full review reads the PR against its base, so main's files are not in it), waits, and confirms with `reviewed <pr> --since <request time>` that the review landed on the head. A limit notice (`Rate limit exceeded`, `Review limit reached`, a green `Review rate limited` status, `Action not completed`) is never a clean review: finalize waits, re-triggers through the shared `shouldReTrigger` decision (max 2 per run, shared with the earlier CodeRabbit waits), or reports it as not performed; so does a review that has not arrived 30 minutes after the request. The findings get one more remediation cycle, outside the 3-cycle cap. That is the last CodeRabbit round: `.envoy/finalize/state.json` records it (`finalReview`) and it is never asked for twice. Not significant → the ship report says so, with the numbers.

The thresholds come from a section in the project's root `CLAUDE.md`; every line is optional:

```markdown
## CodeRabbit Final Review

lines: 150
new-files: yes
stack-sensitive-paths: yes
- `**/Payments/**`
```

| Line | Default | Meaning |
|------|---------|---------|
| `lines:` | `150` | More own changed lines than this is significant |
| `new-files:` | `yes` | A file the PR adds after the review is significant |
| `stack-sensitive-paths:` | `yes` | A changed file on a detected stack's `## Sensitive Paths` glob is significant (`security` always counts) |
| `` - `<glob>` `` | none | More sensitive globs, in the Sensitive Paths syntax; with `stack-sensitive-paths: no` only these count |

An invalid value keeps the default and shows up as a warning in the report. In a repo where CodeRabbit reviews every push, its last review is usually the head, so the check finds nothing to do.

## 5. Cleanup

```
/envoy:cleanup
```

After the PR is merged:
- Lists uncommitted and ignored files in the worktree (`lib/worktree-state.js changes`) and removes it without `--force` when the list is empty; otherwise it shows the list and asks before a forced removal
- Deletes the feature branch (`git branch -d`; a forced delete only when GitHub reports the PR merged and the local tip is the merged head commit)

Use `--all` to clean up all merged worktrees at once.

The [git guard](Hooks#git-guard) blocks destructive git commands (hard reset, whole-tree checkout, forced checkout or switch, forced push, forced worktree removal, ...) in every phase.

## Supporting disciplines

### Debugging

`envoy:systematic-debugging` leaves Phase 1 only with one deterministic red command that runs in seconds. A flaky repro is made to fail every time first. When no command is possible (UI-only, prod-only), the agent names the nearest check and gets the user's OK before Phase 2. That command becomes the test in Phase 4. Temporary log lines carry a `[DEBUG-<id>]` tag and are removed before the test commit. The fix commit body states the confirmed hypothesis in a `Root cause:` line.

### TDD

`envoy:test-driven-development` adds Good Tests rows: literal expected values (never recomputed with the implementation's logic), assertions through the public interface, and tests that need a database or network go in the database lane, which runs outside the fast red/green loop (at review time or in CI). After GREEN, one mutation check proves the test can fail: change one condition, see red, undo, see green again.

---

## Platform constraints

Claude Code subagents cannot spawn subagents. When an agent definition declares `tools: [Agent, ...]`, the `Agent` tool is silently stripped from the subagent's runtime allowlist — only non-Agent tools come through.

Envoy's orchestrator skills (`review`, `pickup`, `finalize`) therefore run orchestration **in the skill itself** and spawn only leaf subagents (one level of nesting). Each skill loads shared discipline content from `contexts/discipline-*.md` and injects it verbatim into every subagent prompt so rules stay consistent across workers.
