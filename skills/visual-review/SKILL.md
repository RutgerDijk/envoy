---
name: visual-review
description: Use when UI changes need visual verification, or to check for console errors and network issues
---

# Visual Review with Chrome DevTools

## Overview

Verify UI changes using Chrome DevTools MCP integration. Takes screenshots, checks console for errors, verifies network requests, and tests user flows.

**Announce at start:** "I'm using envoy:visual-review to verify the UI changes."

## Prerequisites

- Application running (backend + frontend)
- Chrome browser open
- Chrome DevTools MCP configured and connected

## Process

### Step 1: Start Application

Envoy is a generic plugin — it does not assume a .NET+React layout or a
fixed port. Detect and manage the dev server via `lib/dev-server.js`:

**1-url. Resolve the page URL.** Never hard-code a port.

```bash
APP_URL=$(node "${CLAUDE_SKILL_DIR}/../../lib/dev-server.js" url --allow-default)
TARGET_URL="$APP_URL"
```

`resolveUrl` returns the `.envoy/visual.json` `url` when set; else
`http://localhost:<port>` with the port read from the dev/start script
(`--port`, `-p`, `PORT=`) or `vite.config.*` `server.port`; else the
framework default port (Vite's, or Next's 3000) when the repo runs Vite or
Next; else the first common port that answers a GET; else nothing.
`--allow-default` returns the framework default even when no server
answers there yet, so 1a and 1b can start the server on it. When the
output is empty (null), ask the user for the URL through AskUserQuestion
and use the answer as `APP_URL`. Do not guess a port.

**1a. Check if the target URL is already responding.**

```bash
node -e "console.log(require('${CLAUDE_SKILL_DIR}/../../lib/dev-server').isAlreadyRunning(process.argv[1]))" "$TARGET_URL"
```

If `true`, do nothing further in this step — use what's already running.
Never start a second instance, and never plan to stop it in Cleanup (we
didn't start it).

**1b. If not responding, detect how to start it and start it.**

```bash
node -e "
const { detectStartCommand, startServer, waitForReady, writePidFile } = require('${CLAUDE_SKILL_DIR}/../../lib/dev-server');
(async () => {
  const detected = detectStartCommand(process.cwd());
  if (!detected) {
    console.error('No dev server detected: no .envoy/visual.json override and no package.json scripts.dev/start.');
    process.exit(1);
  }
  const child = startServer(detected.command, detected.cwd);
  writePidFile(process.cwd(), child.pid);
  const url = detected.url || process.argv[1];
  const ready = await waitForReady(url, 90000);
  if (!ready) {
    console.error('Dev server did not become ready within 90s: ' + url);
    process.exit(1);
  }
  console.log('Ready: ' + url);
})();
" "$TARGET_URL"
```

`detectStartCommand` checks `.envoy/visual.json` first (override shape:
`{"command": "npm run custom-dev", "url": "http://localhost:3000", "cwd": "frontend"}`
— `cwd` is relative to repo root, for monorepos where the frontend lives in
a subdirectory), then falls back to `package.json` `scripts.dev` (preferred)
or `scripts.start`.

The PID is written to `.envoy/visual-review/server.pid` — this is the "did
WE start this" marker read back in Cleanup, so a pre-existing server the
user was already running is never killed.

**1c. If detection fails**, ask the user for the start command instead of
guessing.

### Step 2: Identify Pages to Verify

From changed files, determine affected pages:

| Changed File | Affected Page |
|--------------|---------------|
| `src/pages/Users.tsx` | `/users` |
| `src/components/UserForm.tsx` | `/users/new`, `/users/:id/edit` |
| `src/api/users.ts` | All user pages |

### Step 3: List Available Pages

```
mcp__chrome-devtools__list_pages
```

Select the page running your frontend (the `$APP_URL` from Step 1).

### Step 4: Handle Authentication

After navigating to a page, check if you're on a login screen.

**Detection:** Look for login indicators in the screenshot or DOM:
- Login form with email/password fields
- "Sign in" or "Log in" buttons
- Redirect to `/login`, `/auth`, `/signin` URLs

**If login screen detected:**

1. **Ask user for test credentials:**
   ```
   "I've hit a login screen. Please provide test credentials:
   - Email/username:
   - Password:

   Or tell me if there's a specific test user I should use."
   ```

2. **Log in using provided credentials:**
   ```
   mcp__chrome-devtools__fill_form
     selector: "input[type='email'], input[name='email'], #email"
     value: "<provided-email>"

   mcp__chrome-devtools__fill_form
     selector: "input[type='password'], input[name='password'], #password"
     value: "<provided-password>"

   mcp__chrome-devtools__click
     selector: "button[type='submit'], .login-button, button:contains('Sign in')"

   mcp__chrome-devtools__wait_for
     selector: ".dashboard, .home, [data-authenticated='true']"
     timeout: 5000
   ```

3. **Verify login succeeded** — Take screenshot to confirm authenticated state

4. **Continue with review** — Navigate to intended pages

### Step 5: Navigate and Verify Each Page

For each affected page:

#### 5a. Navigate to Page

```
mcp__chrome-devtools__navigate_page
  url: "$APP_URL/<path>"
```

#### 5b. Capture at two widths: 375 and 1280

One desktop screenshot hides phone-width overflow. Capture every page at
375 px (phone) and 1280 px (desktop) wide. Save each screenshot as a file
under `.envoy/visual-review/` so the judge in Step 8 can Read it — pass an
absolute `filePath`. `<repo>` in each filePath below must be the absolute
repo root (`git rev-parse --show-toplevel`), not a relative path.

Chrome may refuse a desktop window as narrow as 375, so set the phone
width through an emulated viewport and confirm it. `<id>` is the page id
from Step 3; every call below needs it.

```
mcp__chrome-devtools__emulate
  pageId: <id>
  viewport: "375x812x2,mobile,touch"
mcp__chrome-devtools__evaluate_script
  pageId: <id>
  function: "() => window.innerWidth"
mcp__chrome-devtools__take_screenshot
  pageId: <id>
  filePath: "<repo>/.envoy/visual-review/<page>-375.png"
  fullPage: true
```

`window.innerWidth` must be 375. If it is not, the capture is not a
phone-width capture — say so in the report instead of passing it off.

**Overflow check (at 375).** Run it now, while the 375 viewport is
still set:

```
mcp__chrome-devtools__evaluate_script
  pageId: <id>
  function: "() => document.documentElement.scrollWidth > window.innerWidth"
```

`true` means horizontal overflow at phone width — a finding.

Then clear the 375 emulation with an `emulate` call that passes only
`pageId`, without `viewport` — each `emulate` call replaces all emulation
settings, and an omitted `viewport` clears the override. Set the desktop
width and check it the same way as the 375 capture:

```
mcp__chrome-devtools__emulate
  pageId: <id>
mcp__chrome-devtools__resize_page
  pageId: <id>
  width: 1280
  height: 800
mcp__chrome-devtools__evaluate_script
  pageId: <id>
  function: "() => window.innerWidth === 1280"
mcp__chrome-devtools__take_screenshot
  pageId: <id>
  filePath: "<repo>/.envoy/visual-review/<page>-1280.png"
  fullPage: true
```

`window.innerWidth === 1280` must be `true`. If it is `false`, the 375
emulation was not cleared or Chrome kept another size — clear it again,
resize, and check again before the screenshot; if it stays `false`, say so
in the report.

**Tab check (focus ring).** Reload or start from the top of the page, press
Tab once, and confirm a visible focus ring on the first interactive element:

```
mcp__chrome-devtools__press_key
  pageId: <id>
  key: "Tab"
mcp__chrome-devtools__evaluate_script
  pageId: <id>
  function: "() => { const el = document.activeElement; const cs = getComputedStyle(el); return { tag: el.tagName, outline: cs.outlineStyle + ' ' + cs.outlineWidth, boxShadow: cs.boxShadow }; }"
mcp__chrome-devtools__take_screenshot
  pageId: <id>
  filePath: "<repo>/.envoy/visual-review/<page>-focus.png"
```

No focus ring means `outline` is `none` or `0px` and `boxShadow` is
`none`, or `activeElement` is still `BODY`. Record it as a finding.

#### 5c. Check Console Messages

```
mcp__chrome-devtools__list_console_messages
```

**Flag issues:**
- ❌ Errors (red) — Must fix
- ⚠️ Warnings related to changed code — Should review
- ℹ️ Info/debug — Usually OK

#### 5d. Check Network Requests

```
mcp__chrome-devtools__list_network_requests
```

**Flag issues:**
- ❌ Failed requests (4xx, 5xx status)
- ⚠️ Slow requests (>1000ms)
- ⚠️ Missing expected requests

### Step 6: Test User Flows

For interactive features, test the complete flow:

#### Example: Form Submission

```
# 1. Navigate to form page
mcp__chrome-devtools__navigate_page
  url: "$APP_URL/users/new"

# 2. Fill form fields
mcp__chrome-devtools__fill_form
  selector: "#name"
  value: "Test User"

mcp__chrome-devtools__fill_form
  selector: "#email"
  value: "test@example.com"

# 3. Submit form
mcp__chrome-devtools__click
  selector: "button[type='submit']"

# 4. Wait for result
mcp__chrome-devtools__wait_for
  selector: ".success-message"
  timeout: 5000

# 5. Capture result
mcp__chrome-devtools__take_screenshot
```

#### Example: Navigation Flow

```
# 1. Start at list page
mcp__chrome-devtools__navigate_page
  url: "$APP_URL/users"

# 2. Click on item
mcp__chrome-devtools__click
  selector: ".user-card:first-child"

# 3. Wait for detail page
mcp__chrome-devtools__wait_for
  selector: ".user-detail"
  timeout: 3000

# 4. Verify content loaded
mcp__chrome-devtools__take_snapshot
```

### Step 7: Take DOM Snapshot (Optional)

For detailed inspection:

```
mcp__chrome-devtools__take_snapshot
```

Useful for verifying:
- Correct elements rendered
- Proper accessibility attributes
- Expected data displayed

### Step 8: Fresh Judge (ship|fix|recapture)

The agent that made the change does not judge its own screenshots. Dispatch
one fresh reviewer. Give it the absolute screenshot paths from Step 5b, the
acceptance criteria (from the issue, the plan, or
`.envoy/pickup/handoff-to-review.json`) and the changed file list
(`git diff --name-only main...HEAD`), plus the overflow and Tab results:

```
Agent({
  description: "Judge visual review screenshots",
  subagent_type: "general-purpose",
  model: "sonnet",
  prompt: `You are a fresh visual reviewer. You did not write this change.

Read each screenshot file (375 px and 1280 px wide, plus the focus shot):
<absolute screenshot paths>

Acceptance criteria:
<acceptance criteria>

Changed files:
<changed file list>

Overflow at 375: <true|false>. Focus ring after Tab: <result>.

Judge whether the pages meet the acceptance criteria at both widths.
Your answer's first word must be ship, fix or recapture, then your reasons.
- ship: the pages meet the criteria at both widths.
- fix: list the findings, one per line, each with the page and width.
- recapture: name what was missing from the capture (a page, a width, a state).`
})
```

**Act on the first word:**

- `ship` — report the result.
- `fix` — fix the findings, then run one more capture and dispatch (Step 5b,
  then this step).
- `recapture` — capture what the judge named as missing, then run one more
  capture and dispatch.

There is one retry only. After the second answer, report the result as is,
whatever the first word — no third round. If the second answer is still
`fix` or `recapture`, list its open findings or capture gaps in the report
as unresolved, and do not call the visual review passed.

## Report Format

```
**Visual Review Complete**

## Pages Verified

| Page | Screenshot | Console | Network |
|------|------------|---------|---------|
| /users | ✓ | ✓ 0 errors | ✓ 0 failures |
| /users/new | ✓ | ⚠ 1 warning | ✓ 0 failures |
| /users/123 | ✓ | ✓ 0 errors | ✓ 0 failures |

## User Flows Tested

| Flow | Result |
|------|--------|
| Create user | ✓ Pass |
| Edit user | ✓ Pass |
| Delete user | ✓ Pass |

## Issues Found

### Console Warning (Page: /users/new)
```
Warning: Each child in a list should have a unique "key" prop.
  at SelectOptions (SelectOptions.tsx:15)
```
**Recommendation:** Add key prop to list items in SelectOptions component.

## Screenshots

[Screenshots captured and available for review]

## Judge

Verdict: ship (round 1 of max 2) — <reasons as the judge gave them>

## Summary

- Pages checked: 3
- Screenshots: 6 (375 + 1280 per page)
- Overflow at 375: none
- Focus ring after Tab: visible
- Console errors: 0
- Console warnings: 1
- Network failures: 0
- User flows: 3/3 passed

**Recommendation:** Fix console warning, otherwise ready to proceed.
```

## Cleanup

After visual review, stop the server ONLY if this skill started it (checked
via the PID file written in Step 1 — a server the user already had running
is never touched):

```bash
node -e "
const { readPidFile, stopServer, clearPidFile } = require('${CLAUDE_SKILL_DIR}/../../lib/dev-server');
const pid = readPidFile(process.cwd());
if (pid) {
  stopServer(pid);
  clearPidFile(process.cwd());
  console.log('Stopped dev server (pid ' + pid + ') started by visual-review.');
} else {
  console.log('No server was started by visual-review — nothing to stop.');
}
"
```

## Common Issues

### Page Not Loading

```
Check:
1. Did Step 1's dev-server detection find a start command? (`.envoy/visual.json` or package.json scripts.dev/start)
2. Is the correct URL being used?
3. Are there build errors — check the dev server's own logs?
```

### Network Requests Failing

```
Check:
1. Is the backend/API server running (start it the same way, or add it to .envoy/visual.json)?
2. Is the API URL configured correctly?
3. Are there CORS issues?

Check: Browser DevTools Network tab
```

### Chrome DevTools Not Connected

```
Check:
1. Is Chrome running with remote debugging?
2. Is the MCP server configured?
3. Is the correct port being used?

Start Chrome with: --remote-debugging-port=9222
```
