# Envoy - Claude Code Plugin

## What This Is

Envoy is a Claude Code plugin providing professional development workflows. It is NOT a .NET/React application — it's a plugin that provides skills, stack profiles, agents, and hooks for use in other projects.

## Project Structure

- `skills/` — Workflow skills (SKILL.md files with YAML frontmatter)
- `stacks/` — Technology profiles (best practices, common mistakes, review checklists)
- `agents/` — Specialized agent definitions for code review, testing, security
- `hooks/` — Session lifecycle hooks and automation (see Hooks section)
- `lib/` — Shared Node.js utilities (stack-loader.js, test-commands.js, ledger.js, etc.) — changes here affect ALL skills and hooks
- `contexts/` — Context fragments: phase context (review, implement, research) and the discipline rules injected into subagent prompts
- `adapters/copilot/` — GitHub Copilot integration (prompts, instructions, agents)
- `templates/` — Example artifacts (plan docs, spec docs, issue templates)
- `memory/` — Team learnings (graduated patterns, CodeRabbit aggregation, corrections) — committed to repo
- `docs/` — Anti-patterns guide and skill authoring reference

## Conventions

### Skills
- Each skill lives in `skills/<skill-name>/SKILL.md`
- Contract-backed rigid skills follow the pattern in **Rigid skills (contract-backed)** below. Flexible skills (planning, etc.) use the simpler legacy frontmatter — `name`, `description`, and nothing else required.
- Rigid skills, contract-backed (`preflight.js` + `contract.json`): `review`, `pickup`, `finalize`, `cleanup`, `fix-ci`, `coderabbit-pr-review`, `wiki-sync`, `brainstorm`, `doctor`.
- Rigid skills, prose-only (rigid frontmatter, no preflight or contract): `verification`, `test-driven-development`, `systematic-debugging`, `receiving-code-review`.
- Rigid skills are followed exactly, no adaptation.
- Flexible skills: `using-envoy`, `envoy-authoring`, `requesting-code-review`, etc. Adapt principles to context.
- Include an "Announce at start" directive.

### Rigid skills (contract-backed)

Rigid skills are enforced by files, not prose. Each lives in its own folder:

```
skills/<name>/
├── SKILL.md              # body + frontmatter (no hooks: block — enforcement is plugin-level)
├── preflight.js          # invoked inline via !`node ${CLAUDE_SKILL_DIR}/preflight.js`
├── contract.json         # declarative rules read by the plugin-level enforcement gates
└── steps/ or layers/     # long-form content, one file per phase (SKILL.md under 500 lines)
```

**Enforcement (plugin-level, observe mode):** `hooks/hooks.json` registers `PreToolUse[Agent]` → agent-guard and `Stop` → stop-audit at the plugin level (per-skill frontmatter hooks silently never registered). `hooks/observe-gate.js` reads `.envoy/active-skill.json` (lifecycle-aware via `lib/active-skill.js`), resolves the active skill's `contract.json`, evaluates the would-block decision (`lib/contract-guard.js` `evaluate*`), and in observe mode appends it to `.envoy/observe-log.jsonl` and exits 0 (fail-open). Arming exit-2 (strict) is deferred until observe-log data shows zero false positives.

**Frontmatter primitives (in order):**
- `name`, `description` (directive template: `<Skill> expert. ALWAYS invoke when… Do not…`)
- `when_to_use:` — list of concrete trigger phrases
- `allowed-tools:` — pins the skill's tool surface
- `paths:` — glob for path-scoped activation (`docs/wiki/**`, etc.)
- `model:` / `effort:` — optional per-skill tuning
- `context: fork` — forks the conversation for pure task-shaped skills with no user pauses. Skip for skills with user-approval pauses (pickup). Review does not fork: Layer 1 asks the user through AskUserQuestion (reflex waivers, needs_validation findings), and a forked context may not reach the user. Finalize does not fork: it waits through background Bash (`lib/pr-poll.js` with `run_in_background`), and waking up when that call exits only works reliably in the main session.

(No `hooks:` frontmatter — enforcement is registered once at the plugin level; see **Enforcement** above.)

**Inline preflight pattern:** each rigid SKILL.md body opens with
`## Briefing\n!`node ${CLAUDE_SKILL_DIR}/preflight.js``, immediately
followed by a visible checklist of steps/layers. Preflight prints
`## STATUS: ok|degraded|fatal` as its first content line. `fatal` stops
the skill. `ENVOY_HOOK_PROFILE=strict` promotes `degraded` → `fatal`.
Skills that take arguments forward them as
`!`node ${CLAUDE_SKILL_DIR}/preflight.js "$ARGUMENTS"`` — quoted, since an
unquoted `#123` is a shell comment — and preflight splits the string into
tokens.

**Deferred-pending-upstream:** `disable-model-invocation` is intentionally
NOT set on any skill; Claude Code plugin support is tracked in
anthropics/claude-code#22345.

### Stack Profiles
- Each profile in `stacks/<stack-name>.md`
- Must include: Best Practices, Common Mistakes, Review Checklist sections
- May include an optional `## Test Command` section, read by `lib/test-commands.js`:
  ```markdown
  ## Test Command

  filtered: dotnet test --filter "FullyQualifiedName~{{test}}"
  full: dotnet test
  affected: scripts/test-affected.sh
  ```
  `filtered:` runs one named test and must contain the literal `{{test}}` placeholder; `full:` runs the whole suite; `affected:` takes no placeholder and gets each changed path appended as its own quoted argument (`buildAffectedCommand`). A project's root `CLAUDE.md` may declare the same section to override the stack default. A valid override with `filtered:` or `full:` replaces all detected stack defaults at once — it is not merged per line. A CLAUDE.md `affected:` line on its own keeps the stack `filtered:`/`full:` and replaces only the stack `affected:`. Templates containing shell metacharacters (`;`, `&&`, `||`, `|`, `$(`, backticks, newline) outside the placeholder are rejected and reported as warnings — never executed. One unsafe line drops all lines of that source; an unsafe override falls back to the stack-profile commands.
- Detection patterns are defined in `lib/stack-loader.js` STACK_RULES array
- Use selective loading: `loadStackSection()` for specific sections, `detectStacksFromDiff()` for changed-file stacks

### Commands
- No standalone `commands/` directory — Claude Code merges custom commands into skills. A plugin skill's `name:` frontmatter (e.g. `pickup`) auto-creates `/envoy:pickup`; no separate wrapper file is needed.

### Agents
- Agent definitions in `agents/<name>.md`
- Include stack profile references and review criteria

### Hooks
- Hook scripts in `hooks/` (JS or shell)
- All hooks route through `hooks/hook-runner.js` for profile-aware execution
- Registration in `hooks/hooks.json` with `_profiles` annotation
- Three profiles: `minimal`, `standard` (default), `strict`
- Control via `ENVOY_HOOK_PROFILE` and `ENVOY_DISABLED_HOOKS` env vars
- Async hooks (learning-extractor, coderabbit-aggregator, cost-summary-export) never block or pollute context
- `stop-verify` (Stop) runs the `affected:` command on files edited since the last pass. Default profile: logs would-block records to `.envoy/observe-log.jsonl` and exits 0; `strict`: exits 2. With no `affected:` line it does nothing; session start, pickup and doctor then say "affected check inactive". See docs/wiki/Hooks.md

### Graduated Learning
- Patterns graduate through levels: detected (1-2x) → confirmed (3-4x) → automated (5+x) → archived
- `memory/review-learnings.md` stores review patterns with embedded JSON data
- `memory/coderabbit-patterns.md` stores cross-PR CodeRabbit patterns
- `memory/corrections.md` stores project-specific team corrections
- `~/.claude/learnings/corrections.md` stores personal universal corrections
- `lib/learning-loader.js` provides `loadConfirmedPatterns()`, `loadCorrections()`, `formatReminders()`
- `lib/automation-suggester.js` generates prevention suggestions for 5x patterns
- Archived patterns (not seen in 5 reviews) get re-promoted if they reappear

### Schema-backed handoffs and runtime state

Rigid skills hand off to each other through validated JSON artifacts,
not through prose conventions. Two locations:

- `.envoy-tasks/<issue>.json` — **gitignored**. Brainstorm → pickup.
  Conforms to `lib/schemas/tasks.json`. The durable copy is the machine
  block embedded in the GitHub issue; pickup materializes the local file
  from it, so task handoff makes no commits.
- `.envoy/` — **gitignored** runtime state:
  - `.envoy/active-skill.json` (which skill currently owns the session)
  - `.envoy/pickup/session.json` (replaces the retired `.envoy-session.json`)
  - `.envoy/pickup/handoff-to-review.json`
  - `.envoy/review/handoff-to-finalize.json`
  - `.envoy/finalize/state.json` (replaces the retired `/tmp/envoy-active-pr.txt`)
  - `.envoy/search-decisions/<task-id>.json`
  - `.envoy/loops/<name>.json`

**Schemas** live in `lib/schemas/`, all with `"$schemaVersion": "1"`.
`lib/validate-schema.js` exposes `validate(name, data)` and
`validateFile(name, path)`; every preflight uses it to reject invalid
handoffs at fatal tier.

### Loop discipline (CLI)

`lib/loop-safeguards.js` is a Node CLI:

```
node lib/loop-safeguards.js confirm <name>
node lib/loop-safeguards.js status  <name>
node lib/loop-safeguards.js reset   <name> --reason "<why>"
node lib/loop-safeguards.js cleanup <name>
node lib/loop-safeguards.js history <name>
```

State lives in `.envoy/loops/<name>.json` as `{loop, confirmed,
maxCycles, cyclesSeen, history[]}`. Exit codes: 0 confirmed, 1 pending,
2 blocked on maxCycles. Stop-audit hooks call `status` to gate
completion. The module still exports `COMPLETION_SIGNAL`,
`REQUIRED_CONSECUTIVE`, and `PROTOCOL` for existing consumers.

### Review and shipping libs

- `lib/review-findings.js` — CLI for `.envoy/review/findings.json` (init/add/verdicts/waive/resolve/status/match); review computes `reviewStatus` from `status`
- `lib/pr-evidence.js` — Prints the PR body's `## Review evidence` and `## Reversibility` sections (finalize, hotfix)
- `lib/coderabbit-final-review.js` — `check <pr>`: is the PR's own change since CodeRabbit's last reviewed commit significant (main's files left out; thresholds from the project CLAUDE.md `## CodeRabbit Final Review` section); `reviewed <pr> --since <iso>`: did the requested full review land on the head (finalize Step 8b)
- `lib/out-of-scope.js` — Appends an issue's top-level out-of-scope list to `docs/out-of-scope.md` (pickup Step 6c)
- `lib/dev-server.js` — Dev-server detection; `url` resolves the page URL for visual review

### Evaluation-driven development

Rigid-skill behaviour is validated by a scenario harness:

- `tests/evals/<skill>/scenarios.json` — at least 3 scenarios per
  skill, listing `setup.files`, `env`, optional `args` (passed to
  preflight) and `setup.git` / `setup.changes` (base commit, then a
  second commit), and `expected` (status / regex / artifacts_created /
  artifacts_missing)
- `tests/evals/run-evals.js` — sandboxed harness; run
  `node tests/evals/run-evals.js [--skill <name>]`

Per Anthropic best-practices, evaluation scenarios are written BEFORE
the contracts that satisfy them; scenarios drive preflight and hook
design. Scenarios PENDING when `preflight.js` is missing, and turn
into real pass/fail once the script exists.

### Context Efficiency (lean-ctx inspired)
- `lib/agent-scratchpad.js` — Multi-agent coordination via `.envoy-scratchpad.json`; agents register, post findings, check file ownership
- `lib/context-budget.js` — LITM-aware prompt structuring; classifies complexity (mechanical→architectural), orders sections for U-curve attention
- `lib/relevance-scorer.js` — Task-aware file scoring via import chain heat diffusion; recommends read depth (full/focused/skim/skip)
- `lib/output-compressor.js` — Shell output compression; applied by the `hooks/output-compress.js` PostToolUse[Bash] hook to an allowlist of build/test commands, with a loss guard (see docs/wiki/Context-Efficiency.md)
- `lib/compliance.js` — Renders the per-PR Envoy trail (rigid steps run/skipped, gate overrides, sanctioned hotfix skips); finalize and hotfix append it to the PR body via `--pr-body`
- `lib/cost-reporter.js` — Token usage analytics from Claude Code session JSONL logs; per-model/branch/session breakdown

Preflight scripts own the plumbing: rigid SKILL.md files describe what
Claude does, and preflight supplies the inputs (rigid SKILL.md files do
not `require()` lib modules).

### Context Fragments
- `contexts/` holds phase context and the discipline rules that rigid skills inject verbatim into subagent prompts
- Skills load the fragment for the current phase instead of loading everything

## Development

### Testing Skills Locally
1. Edit the skill in `skills/<name>/SKILL.md`
2. Start a new Claude Code session in a test project with envoy installed
3. Invoke the skill and verify behavior matches intent
4. For discipline skills: run pressure scenarios with subagents

### Adding a New Stack Profile
1. Create `stacks/<stack-name>.md` with required sections
2. Add a detection rule to `lib/stack-loader.js`'s `STACK_RULES` array — this is the single source of truth; `stacks/detect-stacks.sh` and `hooks/session-start.sh` both delegate to it, so no other file needs a matching edit
3. Update `adapters/copilot/` if needed (instructions template)

### Adding a New Hook
1. Create `hooks/<hook-name>.js` with `run(rawInput)` export
2. Register in `hooks/hooks.json` with appropriate event type and matcher
3. Add profile annotation (`_profiles` array)
4. Add to `HOOK_PROFILES` in `hooks/hook-runner.js`

### Releasing a Version
Every manifest that carries the plugin version is listed in `.version-bump.json`; they must stay in lockstep.
1. Bump: `node scripts/sync-versions.js --apply <MAJOR.MINOR.PATCH>`
2. Verify: `node scripts/sync-versions.js --check` must exit 0
3. Run the test suite: `for t in $(find tests -name "*.test.js"); do node "$t" || exit 1; done`
4. After the release PR merges to main: `git tag v<version> && git push origin v<version>`

## Do Not

- Do not add project-specific code (this is a generic plugin)
- Do not add `.env` files or credentials
- Do not modify `lib/` without understanding downstream impact on all skills and hooks
- Do not modify linter/formatter configs during review-fix loops (config-protection hook enforces this)
