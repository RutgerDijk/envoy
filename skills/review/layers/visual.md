# Review — Layer 2: Visual review

Runs when the complexity tier already includes Layer 2 (Medium/Large), **or**
when `.envoy/active-skill.json`'s `frontendDetected` is `true` (preflight's
`detectStacksFromDiff()`-based check — see `skills/review/preflight.js`),
regardless of tier. In the latter case this layer is not optional.

Announce: `Running Layer 2: Visual Review...`

Invoke `envoy:visual-review` for Chrome DevTools verification.

1. **Resolve the page URL** through `lib/dev-server.js` `resolveUrl` —
   envoy is a generic plugin and must not hard-code a dotnet or vite port:

   ```bash
   ENVOY_ROOT="<plugin root from SKILL.md>"
   : "${ENVOY_ROOT:?set ENVOY_ROOT to the plugin root shown in SKILL.md}"
   case "$ENVOY_ROOT" in '<'*|*'$'*|/..*) echo "ENVOY_ROOT not filled in with the absolute plugin root" >&2; exit 1;; esac
   node -e "
   const { resolveUrl, isAlreadyRunning } = require('$ENVOY_ROOT/lib/dev-server');
   const url = resolveUrl(process.cwd());
   if (!url) { console.log('NO_URL'); process.exit(0); }
   console.log(url + ': ' + (isAlreadyRunning(url) ? 'OK' : 'DOWN'));
   "
   ```

   On `NO_URL` (resolveUrl returned null: no override url, no port in the
   dev script or vite config, and no server answers on the Vite/Next
   default port or a common port), ask the user for the URL through
   AskUserQuestion. `envoy:visual-review`'s Step 1 starts the server when it
   is DOWN — this check is a lightweight confirmation, not a replacement.
2. **Identify affected pages** from changed files
3. **For each affected page** (`envoy:visual-review` Step 5):
   - Navigate to page
   - Capture at two widths, 375 and 1280 px, saved under `.envoy/visual-review/`
   - Check horizontal overflow at 375 and press Tab to confirm a visible focus ring
   - Check console for errors
   - Check network for failures
4. **Test user flows** from acceptance criteria
5. **Fresh judge** (`envoy:visual-review` Step 8): one `general-purpose`
   agent on `sonnet` reads the screenshots, the acceptance criteria and the
   changed file list, and answers with `ship|fix|recapture` as its first
   word. On `fix` or `recapture`, run one more capture and dispatch, then
   report the result as is. A `fix` or `recapture` answer that stands after
   the retry is unresolved: list its findings or gaps as unresolved, and the
   layer is not passed.

Fix console errors, network failures, and visual bugs before proceeding. Commit fixes.

## If the layer cannot run (no Chrome MCP, no server reachable)

If Chrome DevTools MCP isn't connected, or no dev server could be detected
or reached even after `envoy:visual-review`'s auto-start attempt (Task 12),
the layer is SKIPPED rather than failed. When that happens:

1. Print a loud warning in the review report (not a quiet ⊘):

   ```
   ⚠ visual layer SKIPPED on frontend diff — <reason: no Chrome MCP | no dev server reachable>
   ```

2. Append the skip to `.envoy/observe-log.jsonl` so it's part of the durable
   trail preflight/observe-gate infrastructure already writes to:

   ```bash
   node -e "
   const fs = require('fs');
   const path = require('path');
   const dir = path.join(process.cwd(), '.envoy');
   fs.mkdirSync(dir, { recursive: true });
   const record = {
     ts: new Date().toISOString(),
     skill: 'review',
     gate: 'visual-layer-skip',
     reason: process.argv[1] || 'unspecified',
   };
   fs.appendFileSync(path.join(dir, 'observe-log.jsonl'), JSON.stringify(record) + '\n');
   " "<reason>"
   ```

3. Record `layers: [{ name: 'visual', status: 'skipped', findings: 0 }]`
   (not `'passed'`) in `.envoy/review/handoff-to-finalize.json` — a skip on
   a frontend diff must be visible downstream, not silently green.

This applies whether the layer was already required by tier or forced on by
frontend detection — a frontend diff that skips visual review is always
loud, never silent.
