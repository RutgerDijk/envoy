---
name: brainstorm
description: Use when starting any new feature, significant change, or when you have an idea that needs design
---

# Brainstorming Ideas Into Designs

## Briefing
!`node ${CLAUDE_SKILL_DIR}/preflight.js "$ARGUMENTS"`

- [ ] Preflight ok/degraded acknowledged (fatal stops here)
- [ ] Phase 1: Understanding the Idea
- [ ] Phase 1.5: Repo Exploration
- [ ] Phase 2: Exploring Approaches
- [ ] Phase 3: Presenting the Design
- [ ] Phase 3.5: Scope Confirmation (BLOCKING) — on approval, write `.envoy/brainstorm/issue-plan-approved.json`
- [ ] Phase 4: Create GitHub Issue and Task Handoff (existing-issue mode: edit #<n> instead)
- [ ] Phase 4 builder check (`steps/builder-check.md`) — after the payload draft, before the issue create/edit; at most two runs
- [ ] Phase 5: Final Handoff — clear `.envoy/brainstorm/`, then hand off to pickup

## Overview

Turn ideas into fully formed designs through collaborative dialogue. Produces ONE artifact:
- **GitHub Issue** — Design document with overview, architecture, and acceptance criteria

**Announce at start:** "I'm using envoy:brainstorm to design this feature."

## Existing-issue mode

`/envoy:brainstorm #<n>` (or `<n>`) plans an issue that already exists —
`/envoy:start` dispatches this for an open issue without a plan. Preflight
reports `MODE: existing-issue #<n>` and prints the issue under
`## Existing issue`; it is fatal when the issue is missing, closed, or already
has an envoy tasks block (then use `/envoy:pickup <n>`). Preflight also writes
`.envoy/brainstorm/session.json` with `mode: "existing-issue"`, so the
issue-create-guard hard-blocks any `gh issue create` this run.

Differences from the normal flow (everything else is identical):
- **Phase 1** starts from the issue's title and body — refine, don't re-ask what it already answers.
- **Phase 3.5** confirms the scope before the issue is **edited** (not created).
- **Phase 4** follows "Phase 4 — existing-issue mode" below: never `gh issue create`.
- **Phase 5** hands off `#<n>` exactly as normal.

## The Process

### Phase 1: Understanding the Idea

1. Check the current project state (files, docs, recent commits)
2. Ask questions **one at a time** to refine the idea. Use the
   AskUserQuestion tool, one question per call, recommended option first.
   Never type a question as prose.
3. The AskUserQuestion options are the multiple choice: give 2–4 options.
4. Focus on: purpose, constraints, success criteria, affected areas

### Phase 1.5: Repo Exploration

Before proposing approaches, explore the repo:
1. Read relevant existing files (use acceptance criteria as guide)
2. Check for existing patterns, utilities, or similar features
3. Note file paths that will likely be affected
4. When `docs/out-of-scope.md` exists, read it. Each line names an idea an
   earlier issue left out. If you would otherwise propose a listed item, name
   it as excluded before, with the issue number (e.g. "excluded before in
   #42: <reason>"), and do not propose it again unless the user asks.

This produces the implementation task list in the issue. Every referenced file path should be verified to exist (or confirmed as a new file to create).

### Phase 2: Exploring Approaches

Widen before you narrow. First list every approach, including the simplest
one and doing nothing, each with its trade-offs (informed by Phase 1.5
findings). Then narrow to one and give the reason it beats the others. Never
present the first idea as the only one.

1. Lead with your recommended option and explain why
2. Get user confirmation before proceeding

### Phase 3: Presenting the Design

1. Present design in sections of 200-300 words
2. Ask after each section: "Does this look right so far?" Use the
   AskUserQuestion tool, one question per call, recommended option first.
3. Cover: architecture, components, data flow, error handling, testing
4. Be ready to revise based on feedback

### Phase 3.5: Scope Confirmation (BLOCKING)

Before creating THE issue, present its scope and wait for explicit
confirmation. There is exactly one issue — this phase is not a decision
between issue counts, it is a check that the scope you've converged on is
correct:

1. State the issue's title and a one-line scope summary covering everything
   it will contain.
2. Ask: "Does this scope look right, or does anything need to be added,
   removed, or narrowed before I create the issue?" Use the AskUserQuestion
   tool, one question per call, recommended option first.
3. Do NOT run `gh issue create` until the user explicitly confirms the
   scope; if they edit it, re-present the revised scope and ask again.
4. Only after the user explicitly confirms the final scope — never on an edit
   request alone — record the approval in
   `.envoy/brainstorm/issue-plan-approved.json`. The issue-create guard
   (`lib/contract-guard.js`) checks this file before allowing the issue to be
   created, so write it now, before Phase 4 (the block below is step 4's
   command):

```bash
mkdir -p .envoy/brainstorm
cat > .envoy/brainstorm/issue-plan-approved.json <<EOF
{"\$schemaVersion":"1","approved":true,"approvedAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
EOF
```

The task list inside the issue is what absorbs size — a big issue with a
long task list is normal. Do not split into multiple issues; that is no
longer an option this phase offers.

### Phase 4: Create GitHub Issue and Task Handoff

The task list has a **single authoring surface**: you draft the spec-driven
payload once, `write-tasks.js` renders the human `## Tasks` section and a
machine-readable block from it, and the issue carries both. The issue block
is the durable contract; `pickup` materializes `.envoy-tasks/<n>.json` from
it (the directory is gitignored runtime state — task handoff makes NO
commits, so no CI or review bots fire for it). `write-tasks.js` also writes
the local file as a same-session fast path. Never hand-write the task
section — it is rendered.

Each task is **spec-driven**: `intent` (why), `behavior` (testable
given/when/then that seeds the RED tests), and `acceptance` are REQUIRED;
`contracts`, `outOfScope`, `reviewFocus` (at most 5) and `dependsOn` (ids of
tasks that must land first) are optional. At the top level, `constraints`
holds the list-wide rules and `outOfScope` lists each idea left out, with
`item` and `reason`. One task is what one implementer finishes in one
context window (see `contexts/discipline-task-granularity.md`).

```bash
# 1. Draft the spec-driven payload FIRST (validated against lib/schemas/tasks.json).
#    It lives in the repo under .envoy/ (gitignored runtime state), so a second
#    brainstorm in another checkout never overwrites it.
mkdir -p .envoy/brainstorm
cat > .envoy/brainstorm/tasks-payload.json <<'TASKS_EOF'
{
  "$schemaVersion": "1",
  "strategy": "batch",
  "constraints": ["<list-wide rule every task must keep>"],
  "outOfScope": [
    { "item": "<idea left out of this issue>", "reason": "<why it is left out>" }
  ],
  "tasks": [
    {
      "id": "task-1",
      "title": "<name>",
      "intent": "<why this task exists — the outcome, not the mechanics>",
      "behavior": ["Given <state>, when <action>, then <result>"],
      "files": ["exact/path/to/file.ext"],
      "acceptance": ["<verifiable criterion>"],
      "outOfScope": ["<explicit non-goal>"],
      "reviewFocus": ["<what a reviewer must check; at most 5>"],
      "dependsOn": []
    }
  ]
}
TASKS_EOF
```

**Step 1b — Builder check.** After the payload is drafted and before the
issue is created (step 2), run the builder check in `steps/builder-check.md`.
A fresh agent reads the payload as its implementer and returns open
questions, untestable behaviour lines, and proposed `constraints` /
`reviewFocus`. Put each question to the user through AskUserQuestion, one
question per call; update the payload; run the check again if needed — at
most two runs in total. The check uses these paths:
- payload file: `.envoy/brainstorm/tasks-payload.json`
- schema path: `${CLAUDE_SKILL_DIR}/../../lib/schemas/tasks.json`

**Step 1c — Validate the payload.** After all builder-check edits, validate
the payload file against the schema. On failure, fix the payload and validate
again until it passes. Never create the issue with an invalid payload.

```bash
# 1c. Validate the payload (schema, spec fields, dependsOn order; writes nothing). Must exit 0.
node "${CLAUDE_SKILL_DIR}/write-tasks.js" --check .envoy/brainstorm/tasks-payload.json
```

```bash
# 2. Create the issue with Overview/Architecture/Acceptance — NOT the task list yet.
ISSUE_URL=$(gh issue create --title "<Feature Name>" --body "$(cat <<'EOF'
## Overview

<2-3 sentence description>

## Architecture

<Technical approach, key decisions, components involved>

## Acceptance Criteria

- [ ] Criterion 1

---

*Generated by Envoy*
EOF
)" --label "<labels>")
ISSUE_NUMBER=$(basename "$ISSUE_URL")

# 2b. Record this run's issue in .envoy/brainstorm/session.json immediately after
#     `gh issue create` succeeds. The PreToolUse[Bash] issue-create-guard reads
#     this file to block any further `gh issue create` (or `gh api .../issues
#     -X POST` bypass) attempted later in the same run — a second issue create
#     is always a bug, never a valid retry.
mkdir -p .envoy/brainstorm
cat > .envoy/brainstorm/session.json <<EOF
{"\$schemaVersion":"1","issueNumber":$ISSUE_NUMBER,"createdAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
EOF

# 3. write-tasks.js writes the local (gitignored) .envoy-tasks/<n>.json AND
#    prints the issue-ready markdown (human ## Tasks section + machine block).
TASKS_MD=$(node "${CLAUDE_SKILL_DIR}/write-tasks.js" "$ISSUE_NUMBER" .envoy/brainstorm/tasks-payload.json)

# 4. Append the rendered tasks (single source) to the issue body.
#    The issue block IS the handoff — nothing is committed.
gh issue edit "$ISSUE_NUMBER" --body "$(gh issue view "$ISSUE_NUMBER" --json body -q .body)

$TASKS_MD"
```

### Phase 4 — existing-issue mode

Same payload and `write-tasks.js` call as above, with `ISSUE_NUMBER` set to the
issue from preflight. Skip step 2/2b (preflight already wrote session.json).
Before the issue edit below, run Step 1b — Builder check
(`steps/builder-check.md`) and Step 1c — Validate the payload
(`write-tasks.js --check`) from Phase 4 on the drafted payload.
The original issue text stays at the top; the design and rendered tasks are
appended below it. Use `--body-file`, never an inline `--body`.

```bash
ISSUE_NUMBER=<n>   # from "MODE: existing-issue #<n>"
TASKS_MD=$(node "${CLAUDE_SKILL_DIR}/write-tasks.js" "$ISSUE_NUMBER" .envoy/brainstorm/tasks-payload.json)
BODY_FILE=$(mktemp)
{
  gh issue view "$ISSUE_NUMBER" --json body -q .body   # original text, re-fetched now
  cat <<'EOF'

---

## Overview

<2-3 sentence description>

## Architecture

<Technical approach, key decisions, components involved>

## Acceptance Criteria

- [ ] Criterion 1

*Design added by Envoy*

EOF
  printf '%s\n' "$TASKS_MD"
} > "$BODY_FILE"
gh issue edit "$ISSUE_NUMBER" --body-file "$BODY_FILE"
```

### Phase 5: Final Handoff

First clear this run's brainstorm state. The issue and `.envoy-tasks/<n>.json`
are written by now, and a leftover `.envoy/brainstorm/session.json` would make
the issue-create guard block the next brainstorm in this checkout as a
duplicate create:

```bash
rm -rf .envoy/brainstorm
```

Then announce:

"**Design complete!**

**Artifact created:**
- Issue: #<number>

**To start implementation:**

```bash
/envoy:pickup <issue-number>
```
"

## Labels Reference

| Label | When to Use |
|-------|-------------|
| `backend` | Changes to .NET API, services, database |
| `frontend` | Changes to React UI, components, styling |
| `infrastructure` | Docker, Azure, Bicep, CI/CD |
| `security` | Authentication, authorization, security fixes |
| `feature` | New functionality |
| `refactor` | Code restructuring without behavior change |
| `bugfix` | Fixing broken functionality |
| `docs` | Documentation only |

## Key Principles

- **One question at a time** — Don't overwhelm
- **Multiple choice preferred** — 2–4 AskUserQuestion options, easier to answer
- **YAGNI ruthlessly** — Remove unnecessary features
- **The issue IS the design doc** — No separate spec files
