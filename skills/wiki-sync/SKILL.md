---
name: wiki-sync
description: Wiki sync expert. ALWAYS invoke when docs/wiki/ has been modified or when the /envoy:wiki-sync command fires. Syncs docs/wiki/ to the GitHub wiki repository. Do not edit the wiki remote directly.
when_to_use:
  - When docs/wiki/ has been updated in the current branch
  - When the user types /envoy:wiki-sync
  - As part of /envoy:finalize Step 10 when docs/wiki/ changes are detected
paths:
  - docs/wiki/**
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
---

## Briefing

!`node ${CLAUDE_SKILL_DIR}/preflight.js`

# Wiki Sync

## Overview

Sync contents of `docs/wiki/` to the GitHub wiki repository. Can be used standalone or as part of the finalization workflow.

**Announce at start:** "I'm using envoy:wiki-sync to sync documentation to GitHub wiki."

## Prerequisites

- `docs/wiki/` directory exists with content
- GitHub CLI (`gh`) authenticated
- Repository has wiki enabled

## Process

### Step 1: Verify docs/wiki/ Exists

```bash
if [ ! -d "docs/wiki" ]; then
  echo "No docs/wiki/ directory found."
  echo "Create documentation in docs/wiki/ first."
  exit 1
fi

# Check for content
FILE_COUNT=$(find docs/wiki -name "*.md" | wc -l)
if [ "$FILE_COUNT" -eq 0 ]; then
  echo "docs/wiki/ has no markdown files. Add documentation before syncing."
  exit 1
fi

echo "Found $FILE_COUNT markdown files in docs/wiki/"
```

### Step 2: Get Repository Info

Shell state does not carry between Bash calls. Each later step starts by
setting the values this step and Step 3 print, and stops if one is empty.

```bash
# Get repo name (e.g., "owner/repo") and the project root (where docs/wiki is)
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
PROJECT_ROOT=$(git rev-parse --show-toplevel)
echo "Repository: $REPO"
echo "Project root: $PROJECT_ROOT"
```

### Step 3: Clone the Wiki Fresh into a Temporary Directory

Every run clones the wiki fresh, so there is no old clone to reset. Note
the `WIKI_PATH` this step prints; Steps 4–7 set it from that value.

```bash
REPO="<repo printed by Step 2>"
: "${REPO:?set REPO to the value Step 2 printed}"

WIKI_PATH=$(mktemp -d)
echo "Wiki clone: $WIKI_PATH"

if git clone --depth 1 "git@github.com:${REPO}.wiki.git" "$WIKI_PATH" 2>/dev/null; then
  echo "Cloned wiki repository."
else
  echo "Wiki doesn't exist yet. Creating..."
  cd "$WIKI_PATH" || exit 1
  git init
  git remote add origin "git@github.com:${REPO}.wiki.git"
fi
```

### Step 4: Check for Divergence

```bash
WIKI_PATH="<path printed by Step 3>"
: "${WIKI_PATH:?set WIKI_PATH to the path Step 3 printed}"
cd "$WIKI_PATH" || exit 1

# Get current wiki state
git status

# Check if wiki has commits not in our docs/wiki
WIKI_COMMITS=$(git log --oneline 2>/dev/null | head -5)
if [ -n "$WIKI_COMMITS" ]; then
  echo "Current wiki commits:"
  echo "$WIKI_COMMITS"
fi
```

**If wiki has changes not in docs/wiki/:**

```
**Wiki Divergence Detected**

The GitHub wiki has changes that are not in docs/wiki/.
This could happen if someone edited the wiki directly.

Options:
1. **Overwrite** — Replace wiki with docs/wiki/ content (loses wiki-only changes)
2. **Merge** — Manually review and merge changes
3. **Skip** — Don't sync, keep both as-is

Choice?
```

### Step 5: Copy Documentation

```bash
WIKI_PATH="<path printed by Step 3>"
PROJECT_ROOT="<project root printed by Step 2>"
: "${WIKI_PATH:?set WIKI_PATH to the path Step 3 printed}"
: "${PROJECT_ROOT:?set PROJECT_ROOT to the value Step 2 printed}"
cd "$WIKI_PATH" || exit 1

# Copy files from docs/wiki to wiki repo
cp -r "${PROJECT_ROOT}/docs/wiki/"* .

# Show what changed
git status
```

### Step 6: Commit and Push

```bash
WIKI_PATH="<path printed by Step 3>"
PROJECT_ROOT="<project root printed by Step 2>"
REPO="<repo printed by Step 2>"
: "${WIKI_PATH:?set WIKI_PATH to the path Step 3 printed}"
: "${PROJECT_ROOT:?set PROJECT_ROOT to the value Step 2 printed}"
: "${REPO:?set REPO to the value Step 2 printed}"
cd "$WIKI_PATH" || exit 1

# Stop unless this is the wiki clone, never the project repo
case "$(git remote get-url origin 2>/dev/null)" in
  *.wiki.git) ;;
  *) echo "Not in the wiki clone ($PWD); stopping."; exit 1 ;;
esac

# Stage all changes
git add -A

# Check if there are changes to commit
if git diff --cached --quiet; then
  echo "No changes to sync."
else
  # Commit
  git commit -m "docs: sync from main repo

Synced from: ${REPO}
Branch: $(git -C "$PROJECT_ROOT" branch --show-current)
Commit: $(git -C "$PROJECT_ROOT" rev-parse --short HEAD)"

  # Push
  git push origin master 2>/dev/null || git push origin main 2>/dev/null || {
    # First push to new wiki
    git push --set-upstream origin master
  }

  echo "Wiki synced successfully!"
fi
```

### Step 7: Remove the Temporary Clone

Run this after Step 6, whether or not there was anything to push. It
deletes only a non-empty path under the system temp dir.

```bash
WIKI_PATH="<path printed by Step 3>"
: "${WIKI_PATH:?set WIKI_PATH to the path Step 3 printed}"
TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"
case "$WIKI_PATH" in
  *..*)
    echo "Not removing '$WIKI_PATH': path holds '..'." ;;
  "$TMP_ROOT"/?*)
    [ -n "$WIKI_PATH" ] && rm -rf -- "$WIKI_PATH" ;;
  *)
    echo "Not removing '$WIKI_PATH': not under $TMP_ROOT." ;;
esac
```

### Step 8: Report

```
**Wiki Sync Complete**

| Item | Status |
|------|--------|
| Files synced | <count> |
| New files | <list> |
| Modified files | <list> |
| Deleted files | <list> |

**Wiki URL:** https://github.com/<owner>/<repo>/wiki

**Synced files:**
- Home.md
- Getting-Started.md
- API-Reference.md
- ...
```

## Wiki File Structure

Recommended `docs/wiki/` structure:

```
docs/wiki/
├── Home.md              # Wiki landing page
├── Getting-Started.md   # Setup and installation
├── Architecture.md      # System architecture
├── API-Reference.md     # API documentation
├── Contributing.md      # How to contribute
└── _Sidebar.md          # Wiki sidebar navigation
```

### Special Files

| File | Purpose |
|------|---------|
| `Home.md` | Wiki landing page (required) |
| `_Sidebar.md` | Custom sidebar navigation |
| `_Footer.md` | Custom footer on all pages |

### Sidebar Example

```markdown
<!-- _Sidebar.md -->
**Navigation**

* [[Home]]
* [[Getting Started]]
* [[Architecture]]

**Reference**

* [[API Reference]]
* [[Configuration]]

**Contributing**

* [[Contributing]]
* [[Code of Conduct]]
```

## Troubleshooting

### Wiki Not Enabled

```
Error: Repository doesn't have wiki enabled.

Solution:
1. Go to repository Settings
2. Scroll to Features section
3. Enable "Wikis"
```

### Permission Denied

```
Error: Permission denied (publickey).

Solution:
1. Check SSH key is configured: ssh -T git@github.com
2. Or use HTTPS: git remote set-url origin https://github.com/<repo>.wiki.git
```

### Empty Wiki

```
First-time sync to empty wiki:
1. Wiki repo will be created automatically
2. Home.md becomes the landing page
3. Initial push creates the wiki
```

## Standalone Usage

Wiki sync can be run anytime, not just during finalization:

```
/envoy:wiki-sync
```

Use after:
- Adding new documentation
- Updating existing docs
- Fixing documentation errors
- Regular sync to keep wiki current
