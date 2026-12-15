# Skills Reference

Envoy includes 24 skills organized by purpose.

## Core Workflow

| Skill | Trigger |
|-------|---------|
| `envoy:brainstorm` | Starting any new feature or significant change. Asks through AskUserQuestion (one question per call), widens before it narrows, reads `docs/out-of-scope.md`, runs a builder check on the task payload (at most two runs) and validates it with `write-tasks.js --check` before creating the issue |
| `envoy:pickup` | Ready to implement a GitHub issue (handles planning and execution). Runs tasks in `dependsOn` order; implementer on opus, both reviewers on sonnet; at most three fix rounds, then asks the user; records the issue's out-of-scope list in `docs/out-of-scope.md` |
| `envoy:review` | After implementation, before creating PR. Layer 1 records findings in `.envoy/review/findings.json`; the finding-refuter gives each a verdict and a tier (floor: fixed; reflex: fixed or waived in the user's words; finish: reported); the status is computed by `review-findings.js status` |
| `envoy:finalize` | Implementation reviewed, ready to create PR. The PR body carries `## Review evidence` and `## Reversibility` from `lib/pr-evidence.js`; drives the CodeRabbit and CI loops, then asks for one final full CodeRabbit review when the PR's own change since the last review is significant (`lib/coderabbit-final-review.js`) |
| `envoy:cleanup` | After PR merged, before starting new work. Lists uncommitted and ignored worktree files with `lib/worktree-state.js changes` and asks before a forced removal |

## Lifecycle & PR Shepherding

| Skill | Trigger |
|-------|---------|
| `envoy:babysit` | Move open PRs forward in one pass — re-trigger a rate-limited CodeRabbit, fix CI, resolve CodeRabbit and Copilot threads (composes with `/loop`) |
| `envoy:prs` | Read-only status across open PRs — CI, CodeRabbit, Copilot, unresolved threads, idle |
| `envoy:hotfix` | Urgent single-defect fix on a fast path — worktree + failing test + verification, no brainstorm |
| `envoy:start` | Session dashboard of everything open — brainstorms, worktrees, PRs, issues — to resume or start the next item by name |
| `envoy:doctor` | Repo hygiene: reports Envoy runtime state (`.envoy-tasks/*.json`, `.envoy/**`) tracked in git and missing `.gitignore` entries; `--fix` stages the untrack |

## Quality & Review

| Skill | Trigger |
|-------|---------|
| `envoy:coderabbit-pr-review` | PR has CodeRabbit or Copilot review comments to address |
| `envoy:visual-review` | UI changes need visual verification. Gets the URL from `node lib/dev-server.js url` (asks when it prints nothing), captures each page at 375 and 1280 px with an overflow check and a Tab focus check, and a fresh sonnet judge answers ship, fix or recapture, with one retry |
| `envoy:verification` | Before committing or claiming a task is complete |
| `envoy:requesting-code-review` | Completing tasks or before merging |
| `envoy:receiving-code-review` | Receiving code review feedback |
| `envoy:fix-ci` | CI/CD checks fail on a PR — diagnose and fix test, build, or lint failures |
| `envoy:review --quick` | Fast review — lint + cleanup only (Layers 0 and 0.5) |

## Advanced Patterns

| Skill | Trigger |
|-------|---------|
| `envoy:envoy-authoring` | Authoring/testing Envoy itself — search-first, writing/editing skills, pressure-test-scenarios, dispatching-parallel-agents (all steps of this one skill), and evals: `claude plugin eval --no-publish` for behaviour cases under `evals/`, `node tests/evals/run-evals.js` for preflight checks |

## Execution & Orchestration

| Skill | Trigger |
|-------|---------|
| `envoy:systematic-debugging` | Bug, test failure, or unexpected behavior |
| `envoy:test-driven-development` | Implementing any feature or bugfix |

## Utilities

| Skill | Trigger |
|-------|---------|
| `envoy:using-git-worktrees` | Starting feature work needing isolation |
| `envoy:docstrings` | Public APIs need documentation |
| `envoy:wiki-sync` | After updating documentation in docs/wiki/ |
| `envoy:costs` | View token usage and estimated costs for this project |
| `envoy:using-envoy` | Starting any conversation (auto-loaded) |

## Skill Types

**Rigid skills** (follow exactly, no adaptation):
- `review`, `pickup`, `finalize`, `cleanup`, `fix-ci`, `coderabbit-pr-review`, `wiki-sync`, `verification`, `test-driven-development`, `systematic-debugging`, `receiving-code-review`, `brainstorm`

**Flexible skills** (adapt principles to context):
- `using-envoy`, `envoy-authoring`, `requesting-code-review`, `babysit`, `prs`, `hotfix`, `start`, `doctor`, `visual-review`, `using-git-worktrees`, `docstrings`, `costs`

## Skill Anatomy

Every skill has:
- **Frontmatter:** `name` and `description` (under 30 words, starts with "Use when...")
- **Announce at start:** Declares which skill is being used
- **Process:** Step-by-step instructions
- **Error handling:** What to do when things go wrong

Discipline skills additionally have:
- **Iron Laws:** Non-negotiable rules
- **Rationalization Tables:** Counter common excuses to skip the discipline
