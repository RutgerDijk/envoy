# Finalize — Step 9: Final verification + Step 11: Report

### Step 9: Final Verification

Announce: `Running Step 9: Final verification...`

```bash
PR_URL=$(jq -r '.prUrl // empty' .envoy/finalize/state.json 2>/dev/null || true)
echo "PR: $PR_URL"
```

Run envoy:verification with evidence:

```bash
ENVOY_ROOT="<plugin root from SKILL.md>"
: "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
# Tests
dotnet test
npm test

# Build
dotnet build
npm run build

# Lint
npm run lint

# CI status (exclude pending/queued — only show actual failures)
# `gh pr checks` has no `conclusion` field: use `bucket` (exit 8 = pending/failing; JSON is still printed)
# Keep stdout whenever it is a valid JSON array regardless of exit code; missing/malformed output is unknown, not green.
PR_NUMBER=$(jq -r '.prNumber // empty' .envoy/finalize/state.json)
: "${PR_NUMBER:?no prNumber in .envoy/finalize/state.json}"
CHECKS=$(gh pr checks $PR_NUMBER --json name,state,bucket 2>/dev/null || true)
if printf '%s' "$CHECKS" | jq -e 'type == "array"' >/dev/null 2>&1; then
  printf '%s' "$CHECKS" | jq -r '.[] | select((.bucket // "") == "fail" or (.bucket // "") == "cancel") | (.name // "?") + ": " + .bucket'
else
  echo "CI status unavailable - cannot confirm green."
fi

# Zero unresolved PR conversations — one snapshot source (all-author unresolved
# review threads) shared with CodeRabbit polling.
PR_STATUS="node $ENVOY_ROOT/lib/pr-status.js"
# Probe is non-fatal: a pr-status failure must not abort the step under set -e/pipefail.
SNAP=$($PR_STATUS "$PR_NUMBER" 2>/dev/null || true)
# A missing snapshot (status probe failed) is NOT proof of zero unresolved
# conversations. Check before jq so jq never runs on empty input.
if [ -z "$SNAP" ]; then
  echo "PR status unavailable — cannot confirm zero unresolved conversations."
else
  UNRESOLVED=$(echo "$SNAP" | jq -r '.threads.unresolved // empty')
  echo "Unresolved conversations: ${UNRESOLVED:-unknown}"
fi
```

**All checks must pass with evidence.**

### Step 11: Report

Announce: `Running Step 11: Report...`

```
**Branch finalized**

| Step | Status |
|------|--------|
| PR | ✓ Created (#<number>) |
| GitHub CodeRabbit | ✓ <N> comments resolved |
| CI/CD | ✓ All checks passing |
| CI fix cycles | <N>/3 used |
| CodeRabbit cycles | <N>/3 used |
| CodeRabbit final review | ✓ Reviewed: <reason>; <N> findings fixed / — Not needed: <reason> / ✗ Not performed: <notice> |
| Verification | ✓ Tests, build, lint pass |
| Unresolved conversations | 0 |
| Wiki sync | ✓ Synced / — No docs/wiki/ changes |

**Pull Request:** <URL>

**Next steps:**
1. Request human reviewers
2. Address any human feedback
3. Merge when approved
4. `/envoy:cleanup` to remove worktree and branch
```

---

## Error Handling

### Tests Fail

```
**Cannot finalize: Tests failing**

Failed tests:
- <test names>

Fix tests before finalizing.
```

### PR Creation Fails

```
**PR creation failed:** <error>

Try: gh pr create --web
```
