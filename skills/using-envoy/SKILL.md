---
name: using-envoy
description: Use when starting any conversation - establishes how to find and use Envoy skills
---

# Using Envoy Skills

## The Rule

When a task matches a skill in the table below, invoke that skill before you start the work. A skill is not needed for a question that no skill covers.

## Skill Discovery

When you receive a task, check if any Envoy skill applies:

| Task Type | Skill to Use |
|-----------|--------------|
| See what's open / resume a session | `envoy:start` |
| New feature idea | `envoy:brainstorm` |
| Pick up GitHub issue | `envoy:pickup` |
| Bug or test failure | `envoy:systematic-debugging` |
| Multiple independent tasks | `envoy:envoy-authoring` (dispatching-parallel-agents step) |
| Create git worktree | `envoy:using-git-worktrees` |
| Review code changes | `envoy:review` or `envoy:requesting-code-review` |
| Received review feedback | `envoy:receiving-code-review` |
| Visual/UI verification | `envoy:visual-review` |
| Verify before claiming done | `envoy:verification` |
| Finish branch and create PR | `envoy:finalize` |
| Clean up after PR merge | `envoy:cleanup` |
| Add API documentation | `envoy:docstrings` |
| Sync wiki documentation | `envoy:wiki-sync` |
| Create new Envoy skill | `envoy:envoy-authoring` (writing-skills step) |

## Skill Priority

When multiple skills could apply:

1. **Process skills first** (brainstorming, debugging) - determine HOW to approach
2. **Implementation skills second** (pickup) - guide execution
3. **Review skills last** (review, verification) - validate work

Examples:
- "Build feature X" → brainstorming first, then pickup (handles planning and execution)
- "Fix this bug" → systematic-debugging first
- "I'm done" → verification first, then finalize

## Skill Types

**Rigid** (TDD in pickup, systematic-debugging): Follow exactly. Don't adapt away discipline.

**Flexible** (brainstorming, search-first): Adapt principles to context.

The skill itself tells you which.

## Announcements

Every skill has an "Announce at start" directive. Use it:

```
"I'm using envoy:systematic-debugging to investigate this issue."
"I'm using envoy:brainstorm to design this feature."
```

This keeps the user informed and commits you to following the skill.

## Test Command override

Skills resolve test commands from the detected stack profile. To override, add this section to the project's root `CLAUDE.md` (it overrides the stack default; a valid override replaces all detected stack defaults at once, not merged per line):

```markdown
## Test Command

filtered: dotnet test --no-build --filter "FullyQualifiedName~{{test}}"
full: dotnet test --no-build
```

- `filtered:` runs one named test and must contain the literal `{{test}}` placeholder; `full:` runs the whole suite.
- Templates containing shell metacharacters (`;`, `&&`, `||`, `|`, `$(`, backticks, newline) outside `{{test}}` are rejected and reported as warnings — never executed. One unsafe line drops both lines; an unsafe override falls back to the stack-profile commands.

## Commands Quick Reference

| Command | Purpose |
|---------|---------|
| `/envoy:start` | Session dashboard; resume or start the next item |
| `/envoy:brainstorm` | Turn idea into GitHub issue + spec |
| `/envoy:pickup` | Pick up GitHub issue, plan, and implement |
| `/envoy:review` | Full 5-layer review |
| `/envoy:quick-review` | Fast review (AI only) |
| `/envoy:visual-review` | Chrome DevTools verification |
| `/envoy:finalize` | Docs, PR, CodeRabbit, wiki sync |
| `/envoy:docstrings` | Add API documentation |
| `/envoy:wiki-sync` | Sync docs to wiki |
| `/envoy:cleanup` | Remove worktree after PR merge |
