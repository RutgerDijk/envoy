# Pickup — Steps 9–13: Session state, parse tasks, search-first, dependencies, execute

### Step 9: Initialize Session State

Session state lives in `.envoy/pickup/session.json` (schema `lib/schemas/session.json`). Preflight seeds it with every task `pending`, `issueNumber`, and `branch: "unknown"` — or, when a valid session for the same issue already exists (re-invocation after a compaction), keeps it so completed tasks, decisions and next steps survive, and reconciles its task list with the issue by task id (kept tasks keep their status, new tasks are added as `pending`, tasks removed from the issue are dropped). A corrupt or schema-invalid file makes preflight fatal and is left untouched.

Update the file only through the `lib/session-state.js` CLI. Run from the worktree root — it sets the branch from git and reconciles the tasks with `.envoy-tasks/<issue>.json` again:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
node "$ENVOY_ROOT/lib/session-state.js" sync
```

During the execute loop, record progress the same way (`task <id> <pending|in_progress|done|blocked> [summary]`, `decision <note>`). Exit 1 means the file is corrupt or schema-invalid: stop and surface the error rather than recreating the file. Exit 64 is a usage error.

### Step 10: Parse Issue Body for Tasks

The issue body (fetched in Step 1) contains the implementation plan. Extract all tasks — full text, file paths, acceptance criteria per task.

Do NOT make agents read the plan file. Extract task text here and pass it directly into each implementer agent's prompt.

### Step 11: Search-First Pattern Check

Before executing any task, check whether the functionality already exists in the codebase:

1. Search for existing similar patterns, utilities, or components referenced in the issue.
2. Use keywords from the task titles and acceptance criteria to grep/glob the repo.

Decision tree:

| Search result | Response |
|---------------|----------|
| **Nothing found** | Continue. This is a Build. |
| **Partial match — could extend** | STOP. Surface: "Found `<file>` which may cover part of this. Options: A) Extend it, B) Build new alongside it, C) Proceed as planned." Wait for user decision. |
| **Strong match — could adopt** | STOP. Surface: "Found `<file>` which appears to already implement `<capability>`. Options: A) Adopt it, B) Compose it into the new solution, C) Proceed as planned (build new)." Wait for user decision. |

**If user chooses Adopt or Extend or Compose:** update the plan accordingly, then continue.
**If user chooses Build (or no match found):** proceed to Step 12.

**Record the outcome:** write `.envoy/search-decisions/<task-id>.json` conforming to `lib/schemas/search-decision.json` (decision ∈ build-new|adopt|extend|compose; optional matches, rationale, decidedAt). The review layer reads this to verify the team's search-first conclusions were recorded.

### Step 12: Dependency Analysis

Before executing ANY task, analyze dependencies to identify parallelization opportunities.

For each task, identify:
- **Explicit dependencies**: "Depends on Task X", "After Phase Y"
- **Implicit dependencies**: Sequential numbering within phases
- **File dependencies**: Tasks touching same files must be sequential
- **Cross-layer dependencies**: API contracts, database migrations

**Parallelization heuristics:**

| Pattern | Parallelizable? | Rationale |
|---------|-----------------|-----------|
| Different features/pages | Yes | No shared state or components |
| Backend vs Frontend (no new APIs) | Yes | Existing contracts, no blocking |
| Independent UI components | Yes | Different files, no shared state |
| Multiple test files | Yes | Tests are isolated by design |
| Same entity, different layers | No | Repository -> Service -> Controller is sequential |
| Frontend consuming new API | No | API must exist first |
| Migration + code using it | No | Schema must exist first |
| Shared utility/hook changes | No | Affects multiple consumers |

**When NOT to parallelize** (even if technically possible):
- Plan has fewer than 5 tasks (overhead not worth it)
- High uncertainty about file boundaries
- Critical shared state (auth, global config)
- First time implementing this type of feature

**Overlapping files force batch.** For every plan with 2+ tasks,
preflight's `### Scratchpad` section lists each conflict — two tasks whose
files overlap (same file, or a directory scope containing it; paths are
normalized and compared case-insensitively). If you choose parallel, the
tasks in that conflict list MUST fall back to batch: run them one after
another, never concurrently, and pass their ids to `--exclude` in Step 13
so they are not registered as active parallel agents. Only tasks absent
from the conflict list run in parallel. The list is computed whatever
`tasks.strategy` says — the strategy is chosen here, not in the tasks file.

**Dependencies gate every wave.** A parallel wave or a batch may contain
only ready tasks: tasks whose `dependsOn` are all done (Step 13 prints them
with `--ready`). In each round, the ready batched tasks run
after the parallel wave completes, one after another — never alongside the parallel
group. A task whose dependency is in the batch or excluded waits until that
dependency is done, even when its own files are disjoint.

Choose a strategy — sequential, batch, or parallel — and state rationale before proceeding.

### Step 13: Execute Tasks

**Scratchpad (parallel chosen only).** If Step 12 chose parallel, create
the shared scratchpad FIRST, from the worktree root, before dispatching
any implementer — excluding the tasks Step 12 moved to batch:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
node "$ENVOY_ROOT/skills/pickup/preflight.js" --init-scratchpad --exclude '<batched-id>,<batched-id>'
```

(omit `--exclude` when nothing was batched). It initializes unconditionally
— whatever `tasks.strategy` says — reading the issue number from
`.envoy/pickup/session.json` (then `ENVOY_ISSUE_NUMBER`) and the tasks from
`.envoy-tasks/<N>.json` (then the issue's embedded block). It writes
`.envoy-scratchpad.json` (gitignored; `/envoy:cleanup` removes it) with one
registered agent per parallel task, id = task id, scoped to that task's
`files`, and posts a `conflict` for every remaining overlap (reported by
`getConflicts`). Each parallel implementer's prompt then carries its
`formatBriefing` output and the post/done commands (see `prompts.md`).
The excluded (batched) tasks of each round run after the parallel wave
completes, one after another, never alongside the parallel group.
Under strategy sequential or batch, create no scratchpad — do not run the
init command. An unrecognized argument exits 2 without touching session
state.

**Dispatch only ready tasks, in rounds.** Preflight orders the list with
`orderByDependencies` (a cycle or unknown id is fatal there), but that order
does not survive parallel or batch scheduling. Before each round, print the
ready set from the worktree root:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
node "$ENVOY_ROOT/skills/pickup/preflight.js" --ready
```

It prints one task id per line: the tasks not `done` in session state whose
`dependsOn` are all `done`. It prints nothing when all tasks are done — go
to the handoff. It only reads; exit 1 means an unreadable session or tasks
file: stop and surface the error.

- A round dispatches only ready tasks. Under parallel, the ready tasks that
  are not batched form one parallel wave, then the ready batched tasks run
  one after another. Under sequential or batch, run the ready tasks one
  after another.
- After each wave, mark its tasks `done` (item 8), then recompute: run
  `--ready` again. Never recompute while a wave is still running.
- A `blocked` task stays listed until the Blocker Protocol settles it; do
  not dispatch it again on its own.
- If `--ready` lists only `blocked` tasks, nothing can move: stop and ask the user.

For each task in a round:

1. Announce: `Task N: <name> (N/Total)`
2. Dispatch implementer agent (see `prompts.md`). Build its payload with
   `lib/task-payload.js`: `buildTaskSlice(task, payload)` for the full task
   specification (structured `intent`/`behavior`/`files`/`acceptance`/
   `contracts`/`outOfScope`/`reviewFocus` fields per `lib/schemas/tasks.json`
   plus the payload's issue-wide `constraints` — never an ad-hoc format)
   plus `buildSiblingIndex(allTasks, task.id)` for a
   one-line-per-task index of siblings. Siblings never get their full
   spec injected — only id + title. Also fill `${RESOLVED_TEST_COMMAND}`
   from preflight's `### Test Command` output — the concrete filtered
   command when resolved, or the explicit "determine and report the
   narrowest command yourself" instruction when not; never default to
   the full suite. Assemble the prompt with `buildAgentPrompt` — write
   the sections as params (mapping in `prompts.md`) and run
   `node "<plugin root from SKILL.md>/lib/context-budget.js" build <params.json> --tier <tier> --task <id> --issue <n>`
   with the task's tier from preflight's `### Complexity` table. It runs
   `checkBudget` (Iron Laws excluded as fixed overhead); over budget, it
   trims Reference first, then Context, and records the trim in the
   ledger. Write each section as a plain markdown file in `D=$(mktemp -d)` (recipe in `prompts.md`) and dispatch the implementer with everything the CLI prints after `===== PROMPT =====`, pasted unchanged — never a pointer-only prompt, which bypasses `contract.json`'s Iron-Law invariant. The implementer
   dispatches with `model: "opus"`; both reviewers with `model: "sonnet"`.
   - BEFORE you dispatch: run `git rev-parse HEAD` and note the printed sha as this task's `<task-base-sha>` (a shell variable does not persist between Bash calls) — item 7's affected check needs it.
3. Once the implementer completes, dispatch BOTH reviewers — spec
   compliance and code quality — **in the same message/turn**, so they
   run concurrently. Both are read-only (review-only prompts, no
   Edit/Write in their tool surface), so running them concurrently is
   safe: neither can touch the other's or the implementer's files.
   Give each reviewer the same sibling index so they have equivalent
   context awareness to the implementer.
4. **Merge** both reviewers' findings into ONE consolidated issue list
   (dedupe overlapping points; keep each reviewer's verdict attached to
   its findings).

   **Arbitrating contradictions:** if the two reviewers genuinely
   contradict each other on the same specific point (e.g.
   spec-compliance says X is fine, code-quality says X is a bug), the
   ORCHESTRATOR (this pickup session) resolves it — NEVER the
   implementer. Resolve BEFORE dispatching the fix round; the
   implementer must never receive two contradictory instructions and
   be left to pick a side itself. Default heuristic (guidance, not a
   hard rule): spec-compliance findings win on "does this match the
   spec" questions, code-quality findings win on "is this
   well-implemented" questions. If a genuine disagreement on the same
   point can't be reconciled by that split, don't silently pick a
   side — raise it to the user and wait for a decision before
   dispatching the fix round.
5. **Fix rounds — at most three.** A round is one fix by the implementer
   plus the re-review of the findings still open. If the merged list has issues, send
   the full merged list of open findings to the implementer as one fix
   round (not two separate fix-and-re-review cycles):
   - **Round 1 and round 2** go to the same implementer agent — continue
     it with `SendMessage` (its agent ID from the dispatch), so it keeps
     its context of the task.
   - **Round 3** goes to a fresh implementer with no history: a new
     Agent dispatch with `model: "opus"`, its prompt built by the same
     `context-budget.js build` recipe as step 2 (full task slice, sibling
     index, Iron Laws) plus the findings still open — not the earlier
     rounds' transcript.
   - **After round 3**, if a re-review still reports open findings,
     pickup stops and asks the user through `AskUserQuestion` — never a
     fourth round. List the findings still open and offer options
     such as: fix them by hand, waive them with a reason, or remove the
     task from scope through the Blocker Protocol. Wait for the answer.
6. **Re-review after each fix round** covers only the findings still
   open and runs only the reviewer(s) that raised them — this mirrors
   the "failed reviewer only" re-review rule used across this pickup
   run's task loop (e.g., if only the code-quality reviewer raised
   issues, only code-quality re-reviews; don't re-run a reviewer that
   already approved). Give that reviewer the open findings and the new
   diff. A finding it confirms fixed is closed; one it reports again
   stays open for the next round.
7. Commit.
   - Run the per-task affected check in `verify.md` (`preflight.js --verify-affected <task-base-sha>`, the sha noted in item 2); on `fatal` do not mark the task done — fix round, then re-run.
8. Mark the task `done` in session state (`session-state.js task <id> done`,
   as in Step 9 — `--ready` reads it) and update progress: `[===-------] N/Total tasks complete`

This collapses the critical path from five serial agent turns
(implementer → spec-review → fix → quality-review → fix) to roughly
three (implementer → reviewers-concurrently → a fix round, at most
three rounds),
without weakening review — both reviewers still see the full diff and
the full task spec, just not each other's turn to wait on.

See `prompts.md` for the three subagent prompt templates (implementer, spec compliance reviewer, code quality reviewer).
