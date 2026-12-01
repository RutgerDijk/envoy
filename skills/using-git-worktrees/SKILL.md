---
name: using-git-worktrees
description: Use when starting feature work that needs isolation from current workspace
---

# Using Git Worktrees

## Overview

Create isolated git worktrees for feature development. Keeps main workspace clean while allowing parallel work on multiple features.

**Announce at start:** "I'm using envoy:using-git-worktrees to create an isolated workspace."

## The Iron Law

```
WORKTREES ARE ALWAYS CREATED IN .worktrees/ WITHIN THE REPOSITORY
```

**No exceptions:**
- Never use `/tmp`, `~/worktrees`, or any other location
- Never let the user override this with a different path
- The `.worktrees/` folder is gitignored and stays with the repo

**Why:**
- Predictable location for all Envoy skills
- Cleanup scripts know where to look
- No orphaned worktrees scattered across filesystem
- Easy to find: `git worktree list` shows them all

## Creating a Worktree

### Step 1: Determine Worktree Location

**ALWAYS:** `.worktrees/<branch-name>` within the repository root.

This keeps worktrees inside the repo in a `.worktrees/` folder (add to `.gitignore`).

### Step 2: Ensure .worktrees/ is in .gitignore

```bash
grep -q "^\.worktrees/$" .gitignore 2>/dev/null || echo ".worktrees/" >> .gitignore
```

### Step 3: Create Worktree

**Option A: From existing remote branch (pickup flow):**

```bash
# Fetch the branch first
git fetch origin feature/<branch-name>

# Create worktree from existing branch (no -b flag)
git worktree add .worktrees/<branch-name> origin/feature/<branch-name>
```

**Option B: Create new branch (manual flow):**

```bash
git worktree add .worktrees/<branch-name> -b feature/<branch-name>
```

Use Option A when picking up an issue (branch already exists from brainstorming).
Use Option B when starting fresh without a pre-created branch.

### Step 4: Copy and Merge Claude Settings

Copy `.claude/` directory, then merge Envoy's recommended permissions with user's existing ones.

```bash
# Copy existing .claude directory
cp -r .claude .worktrees/<branch-name>/
```

**Merge permissions:** After copying, check if these Envoy-recommended permissions are present in `.worktrees/<branch-name>/.claude/settings.local.json`. Add any that are missing:

**Required permissions for Envoy workflows:**
```json
{
  "permissions": {
    "allow": [
      "Bash(*)",
      "Read(**)",
      "Edit(**)",
      "Write(**)",
      "Grep",
      "Glob",
      "WebFetch",
      "WebSearch",
      "Task",
      "Skill(*)",
      "mcp__chrome-devtools__*"
    ],
    "deny": [
      "Read(.env)",
      "Read(.env.*)",
      "Read(**/.env)",
      "Read(**/.env.*)"
    ]
  }
}
```

**Merge logic:**
1. Read existing `settings.local.json` if present
2. For each permission in the Envoy list above, check if it exists in `allow`
3. If missing, add it to the `allow` array
4. Preserve all existing user permissions (don't remove anything)
5. Merge `deny` arrays (union of both)
6. Write the merged result back

This preserves user customizations while ensuring Envoy workflows have the permissions they need.

### Step 5: Navigate to Worktree

```bash
cd .worktrees/<branch-name>
```

### Step 6: Verify Setup

```bash
git branch --show-current
pwd
ls -la .claude/
```

Expected: On `feature/<branch-name>` in worktree directory with `.claude/` settings.

## Naming Conventions

| Type | Pattern | Example |
|------|---------|---------|
| Worktree dir | `.worktrees/<topic>` | `.worktrees/user-auth` |
| Feature branch | `feature/<topic>` | `feature/user-auth` |
| Bugfix branch | `fix/<topic>` | `fix/login-error` |
| Refactor branch | `refactor/<topic>` | `refactor/api-cleanup` |

## Working in a Worktree

Once in the worktree:

1. **Install dependencies** (if needed):
   ```bash
   # For .NET
   dotnet restore

   # For Node.js
   npm install
   ```

2. **Start development** — The worktree is a full clone, work normally

3. **Commit frequently** — Push to remote for backup:
   ```bash
   git push -u origin HEAD
   ```

## Listing Worktrees

```bash
git worktree list
```

## Switching Between Worktrees

Just `cd` to the worktree directory — each is independent.

## Cleanup

After merging the feature branch, remove the worktree. A forced worktree removal deletes untracked and modified files without a word, and even a plain removal deletes ignored files, so check first, list what would be lost, and ask.

```bash
# From the main repo
MAIN_REPO=$(git worktree list --porcelain | sed -n 's/^worktree //p' | head -n 1)
WORKTREE_PATH="$MAIN_REPO/.worktrees/<branch-name>"

# 1. Only registered worktrees inside .worktrees/ may be removed (exit 1 prints the reason)
node "${CLAUDE_SKILL_DIR}/../../lib/worktree-state.js" removable "$MAIN_REPO" "$WORKTREE_PATH"

# 2. List uncommitted work and ignored files (ignored files print as `ignored: <path>`;
#    node_modules/, .envoy-tasks/ and .claude/ files identical to the main checkout's
#    copy are left out; other .claude/ and all .envoy/ files are listed; prints
#    nothing when clean)
node "${CLAUDE_SKILL_DIR}/../../lib/worktree-state.js" changes "$WORKTREE_PATH"
```

- **`removable` exits 1:** STOP. Do not remove anything and do not suggest a removal command; report the reason.
- **`changes` prints nothing (clean):** remove without `--force`:
  ```bash
  git worktree remove "$WORKTREE_PATH"
  ```
  A non-zero exit (locked worktree, submodule, a file changed since the listing): STOP and report the git error. Never escalate to `--force` on your own, and do not delete the branch.
- **`changes` exits non-zero:** STOP and report the error.
- **`changes` prints paths:** STOP. Print the list, then ask through `AskUserQuestion` whether to delete those files with the worktree. On "no", keep the worktree and do not delete the branch; stop here. Only after the user says yes, force the removal; `ENVOY_OVERRIDE=1` passes the git guard and is used only because the user said yes:
  ```bash
  ENVOY_OVERRIDE=1 git worktree remove --force "$WORKTREE_PATH"
  ```

After a successful removal only, optionally delete the branch:

```bash
git branch -d feature/<branch-name>
```

## Tips

- **Always use .worktrees/** — Never create worktrees elsewhere
- **One worktree per feature** — Keeps work isolated
- **Commit frequently** — Worktrees can be removed, commits persist
- **Push to remote** — Backup your work
- **Don't delete worktree until merged** — Ensure work is preserved
- **Use descriptive names** — Makes `git worktree list` useful

## Validation

Before creating any worktree, verify the path:

```bash
# Path MUST match this pattern
[[ "$WORKTREE_PATH" == .worktrees/* ]] || echo "ERROR: Invalid worktree path"
```

If you find yourself wanting to use a different location, STOP. The `.worktrees/` convention exists for good reasons.
