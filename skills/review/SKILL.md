---
name: review
description: Review expert. ALWAYS invoke when the /envoy:review command fires or after implementation is complete and before creating a PR. Runs layered review (lint, cleanup, AI review, visual, docs). Do not perform inline review.
when_to_use:
  - After implementation is complete and before creating a PR
  - When the user types /envoy:review
  - When /envoy:pickup hands off by writing .envoy/pickup/handoff-to-review.json
  - Before /envoy:finalize
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
  - Skill
  - Agent
  - SendMessage
  - AskUserQuestion
  - WebFetch
model: opus
---

## Briefing

!`node ${CLAUDE_SKILL_DIR}/preflight.js`

### Checklist

- [ ] Layer 0: Lint (`layers/lint.md`)
- [ ] Layer 0.5: Cleanup pass (`layers/cleanup.md`)
- [ ] Layer 0.75: Tests (`layers/tests.md`)
- [ ] Layer 1: AI code review (`layers/ai-review.md`)
- [ ] Layer 2: Visual review (`layers/visual.md`)
- [ ] Layer 3: Documentation (`layers/docs.md`)

**Plugin root:** `${CLAUDE_SKILL_DIR}/../..`

Claude Code fills in that path only in this file. Layer files get no
substitution, and the Bash tool sets neither `CLAUDE_SKILL_DIR` nor
`CLAUDE_PLUGIN_ROOT`. Where they say `<plugin root from SKILL.md>`, write
this absolute path in; their shell blocks set it as `ENVOY_ROOT`.

# Multi-Layer Code Review

## Overview

Runs a multi-layer review pipeline with per-layer subagent isolation. The skill orchestrates directly and spawns one subagent per layer where isolation is required (cleanup, AI review). Lint and orchestration run at skill level.

After this skill completes, use `/envoy:finalize` to create the PR.

**Announce at start:** "I'm using envoy:review to run a multi-layer code review."

**Discipline rule:** This is a rigid skill. Each layer MUST be executed, not narrated. See `contexts/execution-announce.md`. Do NOT write "I would do X" or "I did X" — actually do X.

## Arguments

| Flag | Effect |
|------|--------|
| (none) | Full review based on complexity tier |
| `--quick` | Layers 0 and 0.5 only (lint + cleanup, no AI/visual/docs) |

---

## Pre-Review Setup

### 1. Parse Flags and Get Branch

```bash
BRANCH=$(git branch --show-current)

flags=""
if [[ "$*" == *"--quick"* ]]; then
  flags="--quick"
fi
```

### 2. Get Changed Files

```bash
git diff --name-only main...HEAD
```

If no changed files: stop with "Nothing to review. Make changes first."

### 3. Classify Complexity Tier

Read `FILE_COUNT`, `LINE_COUNT` and `TIER` from the `### Complexity` section
of the briefing. Preflight computes them over the handoff diff range
(`baseSha..headSha`): `FILE_COUNT` counts every changed file (deleted files
included), `LINE_COUNT` sums added lines only (binary files add 0), and `TIER`
applies the table below. Do not recompute them in the shell. If the section
says complexity could not be computed, treat the tier as **Large**.

| Tier | Criteria | Layers |
|------|----------|--------|
| **Trivial** | <5 files AND <50 lines changed | 0 only |
| **Small** | <10 files AND <200 lines changed | 0, 0.5, 1 |
| **Medium** | <20 files AND <500 lines changed | 0, 0.5, 1, 2, 3 |
| **Large** | Everything else | 0, 0.5, 1 (deep), 2, 3 |

If `--quick` flag is set, override tier mapping: run Layers 0 and 0.5 only regardless of complexity.

### 4. Inputs produced by preflight

The inline `## Briefing` at the top of this skill runs `preflight.js`, which:

- Validates the pickup handoff at `.envoy/pickup/handoff-to-review.json`
- Writes `.envoy/active-skill.json`
- Prints the issue number, branch, diff range, and stack profiles
- Prints `### Complexity` — `FILE_COUNT`, `LINE_COUNT` and `TIER` for `baseSha..headSha` (step 3 reads the tier from here)
- Prints `### Known patterns` (confirmed patterns + team corrections via `lib/learning-loader.js`) — fills `${KNOWN_PATTERNS}` in `layers/ai-review.md`
- Prints `### File relevance` — the files changed in `baseSha..headSha` plus the files they import, scored by `lib/relevance-scorer.js` (`scoreTaskRelevance` + `formatForPrompt`; heat decays per import hop, maxDepth 3, walk capped at 200 files) — fills `${relevanceBriefing}` in `layers/ai-review.md`. Forward walk only: files that import the changed files are not discovered. If git or the diff range is unavailable it says relevance could not be computed; the STATUS tier is unaffected

**Findings CLI.** Layer 1 records reviewer findings in
`.envoy/review/findings.json` through the plugin's findings CLI. In
`layers/*.md`, `$FINDINGS_CLI` stands for this command (layer files get no
`${CLAUDE_SKILL_DIR}` substitution, and consumer repos have no `lib/`):

```
$FINDINGS_CLI  =  node "${CLAUDE_PLUGIN_ROOT:-${CLAUDE_SKILL_DIR}/../..}/lib/review-findings.js"
```

Write it out in full in each Bash call; shell variables do not carry over
between calls.

You do NOT need to invoke library utilities yourself — preflight is the
single source of truth for relevance scoring, stack detection, and review
learnings. Consume its briefing; treat
`.envoy/pickup/handoff-to-review.json` as the contract.

### 5. Load Discipline Contexts

Load shared discipline content once; reuse in subagent prompts:

```bash
EXECUTION_ANNOUNCE=$(cat contexts/execution-announce.md)
```

---

## Layers

Each layer is documented in its own file. Execute them in order for the tier:

| Layer | File | When |
|-------|------|------|
| 0: Lint | `layers/lint.md` | All tiers |
| 0.5: Cleanup | `layers/cleanup.md` | All tiers except trivial |
| 0.75: Tests | `layers/tests.md` | All tiers except trivial |
| 1: AI Review | `layers/ai-review.md` | Small+ tiers |
| 2: Visual | `layers/visual.md` | Medium+ tiers, **OR forced on for any tier when the diff touches a frontend stack** (see below) |
| 3: Docs | `layers/docs.md` | Medium+ tiers |

## Complexity Tier Mapping

| Tier | Layers |
|------|--------|
| Trivial | 0 only |
| Small | 0, 0.5, 0.75, 1 |
| Medium | 0, 0.5, 0.75, 1, 2, 3 |
| Large | 0, 0.5, 0.75, 1 (deep), 2, 3 |

Layer 0.75 (Tests) runs at every tier except Trivial — same rule as
Cleanup — because it is meant to be a real, enforced gate rather than a
layer that only sometimes executes. It runs once, as a single dedicated
step; the per-category test re-runs inside Layer 0.5 (Cleanup) are a
separate, internal fast-check and do not substitute for it.

"Deep" Layer 1 for Large tier means: increase iterative retrieval to full 3 cycles, expand to 'skim' relevance files, and follow additional import chain hops.

### Layer 2 is mandatory on frontend diffs, independent of tier

Preflight (`skills/review/preflight.js`) runs `detectStacksFromDiff()`
(`lib/stack-loader.js`) against the diff and writes `frontendDetected` +
`detectedStacks` into `.envoy/active-skill.json`. If `frontendDetected` is
`true` — the diff touches a frontend stack (react, tailwind, shadcn-radix,
react-query, react-hook-form) — Layer 2 (`layers/visual.md`) runs even for
Trivial/Small tiers that wouldn't normally include it. This is additive:
tiers that already run Layer 2 (Medium/Large) are unaffected.

A Trivial/Small-tier diff that only touches a React component no longer
skips visual review purely because of its tier.

If Layer 2 still can't actually run (no Chrome MCP, no reachable dev
server), it is not silently skipped — see "If the layer cannot run" in
`layers/visual.md` for the loud-warning + observe-log requirement.

---

## Report

```
**Review complete**

| Layer | Status | Findings |
|-------|--------|----------|
| 0: Lint | ✓ / ✗ | N issues fixed |
| 0.5: Cleanup | ✓ / ⊘ | N items removed |
| 0.5 re-run | ✓ / ⊘ | N items removed (after L1 fixes) |
| 0.75: Tests | ✓ / ✗ / ⊘ | full-suite result (⊘ = no test command resolved) |
| 1: AI Review | ✓ / ✗ / ⊘ | N findings: N fixed, N waived, N rejected, N reported (from `$FINDINGS_CLI status .`) |
| 0.75 re-run | ✓ / ✗ / ⊘ | full-suite result after L1 fixes (⊘ = no L1 fixes) |
| 2: Visual | ✓ / ⊘ / ⚠ | N issues found |
| 3: Docs | ✓ / ⊘ | N APIs documented |

Complexity: <tier>
Ready for: /envoy:finalize
```

Use ⊘ for layers that were skipped due to tier. Layer 2 gets ⚠ instead of ⊘
when it was required (tier or `frontendDetected`) but could not actually run
(no Chrome MCP / no reachable server) — see `layers/visual.md`; this must
also print the loud `⚠ visual layer SKIPPED on frontend diff` line and log
to `.envoy/observe-log.jsonl`.

## Write the finalize handoff

Write `.envoy/review/handoff-to-finalize.json` conforming to `lib/schemas/handoff-review-to-finalize.json`:

`testsLayerStatus` comes from Layer 0.75 (`layers/tests.md`) — from its
**re-run after Layer 1** when Layer 1 produced commits, otherwise from the
original pass (see `layers/ai-review.md`). It is `'passed'`,
`'failed'`, or `'skipped'` (no test command resolved for this repo — carry
the reason in that layer entry's `note`). `allLayersPassed` is computed,
not assumed: it is `false` whenever any layer other than Layer 1 — including
the tests layer — reports `'failed'`. Layer 1 is left out of this gate: its
verdict reaches `reviewStatus` through `findingsStatus` below. A `'skipped'` tests-layer status does NOT by itself
make `allLayersPassed` false (visibly reported, not silently green, but not
a blocker either — there's nothing to run).

**Trivial tier does not run Layer 0.75 at all** (see Complexity Tier
Mapping above), but the handoff schema requires a `tests` entry in
`layers[]` on every review regardless of tier — the schema can't see tier,
only the handoff. So on Trivial tier, set `testsLayerStatus = 'skipped'`
with the reason below *without running the layer* — never omit the entry
and never invent a `'passed'` you didn't check.

**Layer 1 status is computed, not asserted.** Two facts about Layer 1 come
first:

- `layer1Ran` — `true` when Layer 1 (`layers/ai-review.md`) ran in this
  review; `false` when the tier skipped it (Trivial) or `--quick` was set.
- `layer1Committed` — `true` when Layer 1 made at least one fix commit:
  `.envoy/review/l1-base` exists (Apply Fixes writes it before the first
  fix) and `git rev-list --count "$(cat .envoy/review/l1-base)"..HEAD` is
  greater than 0. Otherwise `false`.

Run `init` only when `layer1Ran` is `false`, to start an empty pass so the
status below is still computed. Never run `init` after Layer 1 ran: it
starts a new pass and drops that pass's findings.

```bash
# only when layer1Ran is false
$FINDINGS_CLI init . --issue <issue> --branch <branch>
```

`init` carries only rejected and waived findings forward, so the status is
then `approved` with those counts and the Layer 1 entry is `'skipped'`.
A corrupt or invalid findings file is moved aside to
`findings.corrupt-<time>.json` first (stderr names it) and init starts fresh.

Then run the findings CLI once (expand `$FINDINGS_CLI` to the full
command) and keep its output as `statusOutput`:

```bash
$FINDINGS_CLI status .
```

`findingsStatus` and `findingsCounts` both come from this one output, so
the Layer 1 row of the report and the handoff's Layer 1 entry come from the
same command: `findingsStatus` is the first line; `findingsCounts` are the
`open`, `fixed`, `waived`, `rejected`, `reported` and `needs_validation`
lines. `findings` is the total of the counts; `waived` and `rejected` are
those counts. If the first word is not `approved` or `changes-required`
(for example the CLI printed an error), stop and report the output; do not
write the handoff. Never type `approved` yourself.

Every layer's status is a **named variable set by that layer when it ran**
— `'passed'`, `'fixed'`, `'skipped'`, or `'failed'` (the enum the schema
allows). Both the gate and the `layers[]` array below read those same
variables, so the report can never disagree with the approve/needs-fixes
decision. A layer that did not run for this tier is `'skipped'`.

```javascript
// Set by each layer as it completes — never hardcode a status here.
const lintStatus     = /* Layer 0    */ 'passed';
const cleanupStatus  = /* Layer 0.5  */ 'fixed';
// Layer 1: parse the one `$FINDINGS_CLI status .` output (statusOutput, above).
const [findingsStatus, ...countLines] = statusOutput.trim().split('\n');
if (!['approved', 'changes-required'].includes(findingsStatus)) {
  throw new Error(`findings status not readable: ${statusOutput}`); // stop: no handoff
}
const findingsCounts = {};
for (const line of countLines) {
  const m = line.match(/^(\w+): (\d+)$/);
  if (m) findingsCounts[m[1]] = Number(m[2]);
}
// changes-required → 'failed'; approved → 'fixed' when Layer 1 committed
// fixes, else 'passed'. layer1Ran / layer1Committed: see above.
const aiReviewStatus = !layer1Ran ? 'skipped'
  : findingsStatus === 'changes-required' ? 'failed'
  : layer1Committed ? 'fixed' : 'passed';
const reviewCount = Object.values(findingsCounts).reduce((a, b) => a + b, 0);
const visualStatus   = /* Layer 2    */ 'skipped';
const docsStatus     = /* Layer 3    */ 'skipped';
// testsLayerStatus  — Layer 0.75, or its post-Layer-1 re-run (see above).

const testsLayerEntry =
  tier === 'trivial'
    ? { name: 'tests', status: 'skipped', findings: 0, note: 'skipped — trivial tier, layer does not run' }
    : testsLayerStatus === 'skipped'
    ? { name: 'tests', status: 'skipped', findings: 0, note: 'skipped — no test command resolved' }
    : { name: 'tests', status: testsLayerStatus, findings: 0 };

// Every layer except Layer 1, which decides through findingsStatus.
const allLayersPassed = ![lintStatus, cleanupStatus, testsLayerEntry.status, visualStatus, docsStatus]
  .includes('failed');

const handoff = {
  $schemaVersion: '1',
  issueNumber: handoffIn.issueNumber,
  branch: handoffIn.branch,
  // First word of `$FINDINGS_CLI status .` when no other layer failed;
  // a failed tests/lint/other layer still blocks with needs-fixes.
  reviewStatus: allLayersPassed ? findingsStatus : 'needs-fixes',
  layers: [
    { name: 'lint', status: lintStatus, findings: lintCount },
    { name: 'cleanup', status: cleanupStatus, findings: cleanupCount },
    testsLayerEntry,
    { name: 'ai-review', status: aiReviewStatus, findings: reviewCount,
      waived: findingsCounts.waived, rejected: findingsCounts.rejected },
    { name: 'visual', status: visualStatus, findings: 0 },
    { name: 'docs', status: docsStatus, findings: 0 },
  ],
  commitShas: git.log('main..HEAD'),
  producedAt: new Date().toISOString(),
};

fs.mkdirSync('.envoy/review', { recursive: true });
fs.writeFileSync('.envoy/review/handoff-to-finalize.json', JSON.stringify(handoff, null, 2));

require('${CLAUDE_SKILL_DIR}/../../lib/ledger').appendEvent(process.cwd(), { type: 'handoff-written', from: 'review', to: 'finalize' });
```

Finalize preflight requires `reviewStatus === "approved"`; any other value
(`changes-required`, `needs-fixes`) blocks finalize.

---

## Integration with Envoy

Slot in workflow:
```
pickup → review → finalize
```

**Spawns (leaf subagents only — no nested spawning):**
- Layer 0.5: fresh cleanup agent (inline prompt)
- Layer 1: `envoy:code-reviewer`, plus `envoy:security-audit` in the same message (when securitySensitive)
- Layer 1: `envoy:finding-refuter` (after both reviewers, before any fix)

**Invokes (via Skill tool):**
- Layer 2: `envoy:visual-review`
- Layer 3: `envoy:docstrings`

**Platform constraint:** Claude Code subagents cannot spawn subagents (the `Agent` tool is silently stripped from subagent tool allowlists). This skill therefore orchestrates directly rather than delegating to an execution agent.
