---
name: cleanup
description: Cleanup expert. ALWAYS invoke when the /envoy:cleanup command fires or after a PR is merged into main. Removes worktree, deletes feature branch, clears .envoy runtime state. Do not delete worktrees or branches manually.
when_to_use:
  - After your PR has merged to main and before starting new work
  - When the user types /envoy:cleanup
  - When clearing a stale feature branch + worktree pair
allowed-tools:
  - Read
  - Bash
  - Grep
  - Glob
  - Skill
  - AskUserQuestion
---

## Briefing

!`node ${CLAUDE_SKILL_DIR}/preflight.js`

# Cleanup After Merge

## Overview

Remove the worktree and feature branch after a PR has been merged. Keeps your workspace clean.

**Announce at start:** "I'm using envoy:cleanup to remove the worktree and branch."

## Preconditions

Before cleanup, verify:

```bash
# 1. PR is actually merged
gh pr view --json state,mergedAt | jq -r '.state, .mergedAt'
# Should show: MERGED and a timestamp

# 2. You're in the worktree (not main repo)
pwd
# Should be in .worktrees/<topic>
```

**If PR is not merged, do NOT clean up.**

## Process

**Discipline rule:** Every step in this skill MUST be executed as written, not narrated.
- DO NOT say "git branch --show-current would show..."
- DO run: `git branch --show-current` and capture output
- DO verify each step succeeded before proceeding
- DO NOT assume steps worked without evidence

This is a cleanup operation. Mistakes here mean lost work. Execute exactly.

### Step 1: Get Current Branch and Worktree Info

```bash
BRANCH=$(git branch --show-current)
WORKTREE_PATH=$(pwd)
MAIN_REPO=$(git worktree list --porcelain | sed -n 's/^worktree //p' | head -n 1)
echo "Branch: $BRANCH"
echo "Worktree: $WORKTREE_PATH"
echo "Main repo: $MAIN_REPO"
```

Each Bash call starts a new shell, so these variables do not carry over, and a sub-agent's working directory is reset on every call, so a `cd` does not carry over either. Every later block sets the variables it uses from the values printed here (and the PR and issue numbers from Step 8). After each `:?` guard (an empty value), a `case` line rejects a placeholder that was never filled in (a value that starts with `<`). Each block that runs `git` or `gh` in the main repo starts with `cd "$MAIN_REPO" || exit 1`. So a missing value stops the block instead of running a command on the wrong path.

### Step 2: Switch to Main Repository

```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1

# Reset the terminal tab title so it doesn't keep showing a stale
# `#N slug` for a worktree that's about to be removed. Guarded on
# [ -t 1 ] so this never pollutes piped output or hook logs.
[ -t 1 ] && printf '\033]0;\007'
```

### Step 3: Update Main Branch

```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
git checkout main
git pull origin main
```

### Step 4: Clear Session State

Read the finalize state (if present) to recover the branch / PR before the worktree is removed, then clear all ephemeral envoy state from the worktree:

```bash
WORKTREE_PATH="<worktree path printed by Step 1>"
: "${WORKTREE_PATH:?set WORKTREE_PATH to the path Step 1 printed}"
case "$WORKTREE_PATH" in '<'*) echo "WORKTREE_PATH not filled in" >&2; exit 1;; esac

# Recover branch + PR info from .envoy/finalize/state.json if available
if [ -f "$WORKTREE_PATH/.envoy/finalize/state.json" ]; then
  FINALIZE_BRANCH=$(jq -r '.branch // empty' "$WORKTREE_PATH/.envoy/finalize/state.json")
  FINALIZE_PR=$(jq -r '.prNumber // empty' "$WORKTREE_PATH/.envoy/finalize/state.json")
fi

# Clear ephemeral envoy state before removing worktree.
# git clean only removes UNTRACKED files, so any tracked files under .envoy/
# (repos that commit .envoy/ contents, e.g. .envoy/search-decisions/*.json)
# survive automatically.
git -C "$WORKTREE_PATH" clean -fdx -- .envoy .envoy-session.json .envoy-scratchpad.json

# Verify no residue remains. .envoy/ is gitignored, so any leftover untracked
# file shows as "!!" (ignored-untracked) under --ignored, not "??" — match both
# markers so this check isn't a silent no-op. Must run here, before Step 6
# removes the worktree (after removal, `git -C "$WORKTREE_PATH" status` fails
# since the directory no longer exists).
git -C "$WORKTREE_PATH" status --porcelain --ignored -- .envoy .envoy-session.json .envoy-scratchpad.json | grep -qE '^(\?\?|!!)' && echo "✗ untracked .envoy residue found" || echo "✓ no untracked .envoy residue"
```

### Step 5: Wiki Sync

If `docs/wiki/` was changed on the branch, sync to the GitHub wiki:

```bash
WORKTREE_PATH="<worktree path printed by Step 1>"
: "${WORKTREE_PATH:?set WORKTREE_PATH to the path Step 1 printed}"
case "$WORKTREE_PATH" in '<'*) echo "WORKTREE_PATH not filled in" >&2; exit 1;; esac

# Check if docs/wiki/ was changed on this branch. Read the diff in the
# worktree (its HEAD is the feature branch), not in the current directory.
WIKI_CHANGED=$(git -C "$WORKTREE_PATH" diff --name-only main...HEAD -- docs/wiki | wc -l | tr -d ' ')
if [ "$WIKI_CHANGED" -gt 0 ]; then
  # Run wiki sync from within the worktree before removing it
  /envoy:wiki-sync
fi
```

**If wiki-sync fails:** STOP. Do NOT proceed to Step 6 (worktree removal). Removing the worktree before a successful wiki sync would permanently lose the documentation changes. Diagnose and fix the wiki-sync failure first, then re-run cleanup.

### Step 6: Remove Worktree

A forced worktree removal deletes untracked and modified files without a word, and even a plain removal deletes ignored files. Check first, list what would be lost, and ask.

**6a. Confirm the path is a removable worktree** (a registered worktree inside `$MAIN_REPO/.worktrees/`):
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
WORKTREE_PATH="<worktree path printed by Step 1>"
: "${WORKTREE_PATH:?set WORKTREE_PATH to the path Step 1 printed}"
case "$WORKTREE_PATH" in '<'*) echo "WORKTREE_PATH not filled in" >&2; exit 1;; esac
node "${CLAUDE_SKILL_DIR}/../../lib/worktree-state.js" removable "$MAIN_REPO" "$WORKTREE_PATH"
```
Any non-zero exit (1: not removable, 2: bad usage or a git failure, or an unset variable): **STOP.** Do not remove anything and do not suggest a removal command; report the full output to the user.

**6b. List uncommitted work and ignored files** (ignored files print as `ignored: <path>`; `node_modules/`, `.envoy-tasks/` and `.claude/` files identical to the main checkout's copy are left out, but every other `.claude/` file, such as `settings.local.json`, and every `.envoy/` file left after Step 4 is listed by path):
```bash
WORKTREE_PATH="<worktree path printed by Step 1>"
: "${WORKTREE_PATH:?set WORKTREE_PATH to the path Step 1 printed}"
case "$WORKTREE_PATH" in '<'*) echo "WORKTREE_PATH not filled in" >&2; exit 1;; esac
node "${CLAUDE_SKILL_DIR}/../../lib/worktree-state.js" changes "$WORKTREE_PATH"
```
A non-zero exit means git could not read the worktree: **STOP** and report the error.

**6c. Clean worktree (empty output):** remove it without `--force`:
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
WORKTREE_PATH="<worktree path printed by Step 1>"
: "${WORKTREE_PATH:?set WORKTREE_PATH to the path Step 1 printed}"
case "$WORKTREE_PATH" in '<'*) echo "WORKTREE_PATH not filled in" >&2; exit 1;; esac
git worktree remove "$WORKTREE_PATH"
```
A non-zero exit (locked worktree, submodule, a file changed since 6b): **STOP** and report the git error. Never escalate to `--force` on your own, and do not continue to Step 7 — do not delete the branch.

**6d. Uncommitted work (non-empty output):** **STOP.** Print the full list to the user, then ask through `AskUserQuestion`: "These uncommitted and ignored files in `$WORKTREE_PATH` will be deleted. Remove the worktree anyway?" with the options "Yes, delete them" and "No, keep the worktree".

- **No** (or any answer other than an explicit yes): do not remove the worktree. **STOP cleanup here** — do not run Steps 7–10 (the branch is still checked out in the kept worktree). Tell the user to commit or move the files, then re-run cleanup.
- **Yes:** only after the user says yes, force the removal. The git guard blocks a forced worktree removal; `ENVOY_OVERRIDE=1` is used here only because the user said yes to the list above:
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
WORKTREE_PATH="<worktree path printed by Step 1>"
: "${WORKTREE_PATH:?set WORKTREE_PATH to the path Step 1 printed}"
case "$WORKTREE_PATH" in '<'*) echo "WORKTREE_PATH not filled in" >&2; exit 1;; esac
ENVOY_OVERRIDE=1 git worktree remove --force "$WORKTREE_PATH"
```

### Step 7: Delete Feature Branch

**Local branch:**
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
BRANCH="<branch printed by Step 1>"
: "${BRANCH:?set BRANCH to the branch Step 1 printed}"
case "$BRANCH" in '<'*) echo "BRANCH not filled in" >&2; exit 1;; esac
git branch -d "$BRANCH"
```

**If `git branch -d` fails** (a squash or rebase merge leaves the branch "not fully merged" to git), check whether GitHub merged its PR, and which commit it merged:
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
BRANCH="<branch printed by Step 1>"
: "${BRANCH:?set BRANCH to the branch Step 1 printed}"
case "$BRANCH" in '<'*) echo "BRANCH not filled in" >&2; exit 1;; esac
gh pr view "$BRANCH" --json state,headRefOid -q '.state + " " + .headRefOid'
git rev-parse "refs/heads/$BRANCH"
```
`MERGED` describes the PR, not the local branch: commits added after the merge are not on main.
- **`MERGED` and the local tip equals `headRefOid`:** the work is on main, so force the delete. The git guard blocks a forced branch delete; the inline override is used only because GitHub reports this exact commit merged, and its override record is the audit line:
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
BRANCH="<branch printed by Step 1>"
: "${BRANCH:?set BRANCH to the branch Step 1 printed}"
case "$BRANCH" in '<'*) echo "BRANCH not filled in" >&2; exit 1;; esac
ENVOY_OVERRIDE=1 git branch -D "$BRANCH"
```
- **`MERGED` but the local tip differs from `headRefOid`** (commits added after the merge), **or either command fails:** **STOP.** Do not delete the branch. Report the commits that are not in the PR (`git log --oneline <headRefOid>..refs/heads/$BRANCH`) and ask the user through `AskUserQuestion`.
- **Any other output** (`OPEN`, `CLOSED`, no PR, an error): **STOP.** Do not delete the branch. Ask the user through `AskUserQuestion` what to do, and report the `git branch -d` error.

**Remote branch (if not auto-deleted by GitHub):**
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
BRANCH="<branch printed by Step 1>"
: "${BRANCH:?set BRANCH to the branch Step 1 printed}"
case "$BRANCH" in '<'*) echo "BRANCH not filled in" >&2; exit 1;; esac
git push origin --delete "$BRANCH"
```

### Step 8: Remove "in progress" Label

Remove the workflow label from the linked issue:

```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
BRANCH="<branch printed by Step 1>"
: "${BRANCH:?set BRANCH to the branch Step 1 printed}"
case "$BRANCH" in '<'*) echo "BRANCH not filled in" >&2; exit 1;; esac

# Get the PR number for this branch
PR_NUMBER=$(gh pr list --head "$BRANCH" --state merged --json number --jq '.[0].number')
if [ -z "$PR_NUMBER" ]; then
  echo "PR: none"
  echo "Issue: none"
  echo "⚠ No merged PR found for $BRANCH"
else
  echo "PR: $PR_NUMBER"
  # Get the linked issue number from the PR body
  ISSUE_NUMBER=$(gh pr view "$PR_NUMBER" --json body --jq '.body' | grep -oE 'Closes #[0-9]+|Fixes #[0-9]+|Resolves #[0-9]+' | grep -oE '[0-9]+' | head -1)
  echo "Issue: ${ISSUE_NUMBER:-none}"
  if [ -n "$ISSUE_NUMBER" ]; then
    gh issue edit "$ISSUE_NUMBER" --remove-label "in progress" 2>/dev/null || true
  else
    echo "⚠ No linked issue found in PR"
  fi
fi
```

If Step 8 printed `Issue: none` (no merged PR, or no linked issue), skip Step 9 and the issue check in Step 10.

### Step 9: Close Linked Issue

Close the GitHub issue linked to this PR (only when Step 8 printed an issue number):

```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
PR_NUMBER="<PR number printed by Step 8>"
: "${PR_NUMBER:?set PR_NUMBER to the number Step 8 printed}"
case "$PR_NUMBER" in '<'*) echo "PR_NUMBER not filled in" >&2; exit 1;; esac
ISSUE_NUMBER="<issue number printed by Step 8>"
: "${ISSUE_NUMBER:?set ISSUE_NUMBER to the number Step 8 printed}"
case "$ISSUE_NUMBER" in '<'*) echo "ISSUE_NUMBER not filled in" >&2; exit 1;; esac

# Close the issue if not already closed
ISSUE_STATE=$(gh issue view "$ISSUE_NUMBER" --json state --jq '.state')
if [ "$ISSUE_STATE" != "CLOSED" ]; then
  gh issue close "$ISSUE_NUMBER" --comment "Completed via PR #$PR_NUMBER"
  echo "✓ Issue #$ISSUE_NUMBER closed"
else
  echo "✓ Issue #$ISSUE_NUMBER already closed"
fi
```

### Step 10: Verify Cleanup

```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
BRANCH="<branch printed by Step 1>"
: "${BRANCH:?set BRANCH to the branch Step 1 printed}"
case "$BRANCH" in '<'*) echo "BRANCH not filled in" >&2; exit 1;; esac

# Worktree removed
git worktree list

# Branch deleted
git branch -a | grep "$BRANCH"
# Should return nothing

# Session state: the untracked-residue check already ran in Step 4, before
# the worktree was removed (the directory no longer exists at this point, so
# re-running git status against the worktree path here would just fail).
```

Issue closed (only when Step 8 printed an issue number):
```bash
MAIN_REPO="<main repo printed by Step 1>"
: "${MAIN_REPO:?set MAIN_REPO to the path Step 1 printed}"
case "$MAIN_REPO" in '<'*) echo "MAIN_REPO not filled in" >&2; exit 1;; esac
cd "$MAIN_REPO" || exit 1
ISSUE_NUMBER="<issue number printed by Step 8>"
: "${ISSUE_NUMBER:?set ISSUE_NUMBER to the number Step 8 printed}"
case "$ISSUE_NUMBER" in '<'*) echo "ISSUE_NUMBER not filled in" >&2; exit 1;; esac
gh issue view "$ISSUE_NUMBER" --json state --jq '.state'
# Should show: CLOSED
```

### Step 11: Report Completion

```
**Cleanup complete**

| Item | Status |
|------|--------|
| Session state | ✓ Cleared |
| Wiki | ✓ Synced / ⊘ No changes |
| Worktree | ✓ Removed |
| Local branch | ✓ Deleted |
| Remote branch | ✓ Deleted |
| "in progress" label | ✓ Removed |
| Issue #<number> | ✓ Closed |

You're now on `main` with a clean workspace.
Ready for next task.
```

## Error Handling

### PR Not Merged

```
**Cannot cleanup: PR not merged**

PR state: <state>

Wait for PR to be merged before cleaning up.
To check PR status: gh pr view
```

### Worktree Has Uncommitted Changes

```
**Worktree has uncommitted changes**

Changes:
<git status output>

Options:
1. Commit and push (then re-run cleanup)
2. Discard changes to the listed files (git checkout -- "<files>")
3. Force remove (loses changes)

Choice?
```

### Branch Delete Fails

```
**Could not delete branch: <branch>**

This might happen if:
- Branch has unmerged commits
- Branch is protected

PR state (gh pr view): <state>
The branch is kept. What should happen to it?
```

A force delete happens only through the `MERGED` check in Step 7; otherwise ask the user.

## Arguments

| Flag | Effect |
|------|--------|
| (none) | Clean up current worktree/branch |
| `<branch-name>` | Clean up specific branch |
| `--force` | Force remove even with uncommitted changes |
| `--all` | Clean up ALL merged worktrees |

## Clean Up All Merged Worktrees

With `--all` flag, find and clean all worktrees whose PRs are merged:

```bash
# List all worktrees
git worktree list

# For each worktree (except main):
#   Check if branch's PR is merged
#   If merged, remove worktree and branch
```
