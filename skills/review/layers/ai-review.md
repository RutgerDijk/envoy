# Review — Layer 1: AI code review (Small+ tiers)

Announce: `Running Layer 1: AI Code Review...`

**YOU MUST spawn an Agent tool call here with `subagent_type: "envoy:code-reviewer"`. Inline review without spawning an agent is wrong. Do not skip this.**

**If you do not spawn an Agent tool call, STOP — do not proceed to Layer 2.**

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

Spawn a fresh **Sonnet** agent with NO implementation context. The agent uses **iterative retrieval** to understand codebase context:

```
Agent({
  subagent_type: "envoy:code-reviewer",
  model: "sonnet",
  description: "AI code review",
  prompt: `You are reviewing code changes. Context provided via files, not inline.

  FIRST: Read contexts/iterative-retrieval.md for the retrieval protocol.

  **Pre-scored file relevance (from dependency analysis):**
  ${relevanceBriefing}

  Use these scores to guide your retrieval — start with 'full' and 'focused'
  files, then expand if needed:
  1. Read git diff main...HEAD
  2. Read 'full' relevance files first, then 'focused' files
  3. If <3 files scored >=0.7 after reading pre-scored files, follow one more hop
  4. Stop when 3+ files have relevance >=0.7 or 3 cycles done

  Report your retrieval context before reviewing.

  Also read:
  - <spec-path> (acceptance criteria)
  - <stack-common-mistakes> (patterns to check)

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

  Output format:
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

## Apply Fixes from Layer 1

Take the single fenced json block from the reviewer's reply and parse it as
the findings array; act on its findings.

For each finding:
- **Obvious fixes** — apply immediately
- **Ambiguous** — present to user for decision

```bash
git add <fixed-files>
git commit -m "fix: address review findings

- <fix 1>
- <fix 2>"
```

## If Layer 1 Produced Fixes: Re-run Layer 0.5

When Layer 1 fixes introduce new code, re-run cleanup but **scoped to files changed by Layer 1 fixes only**. Same five categories, same order, same test-after-each rule. This prevents review fixes from introducing new slop.

```bash
# Get files changed by Layer 1 fixes
L1_FILES=$(git diff --name-only HEAD~1)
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
