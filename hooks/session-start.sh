#!/bin/bash
# Envoy Session Start Hook
# Injects the using-envoy skill and auto-detects stack profiles

# Capture the SessionStart payload (has the trigger: startup|resume|clear|compact)
# before redirecting stdin to /dev/null so escape sequences can't leak through.
HOOK_INPUT=$(cat 2>/dev/null || true)
exec < /dev/null

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(dirname "$SCRIPT_DIR")"

# Label the terminal tab with the branch's issue (and PR) — cmux / VS Code only.
# Detached and silenced: it can never block or delay session start, and never
# writes to this hook's stdout (which is JSON context). For opted-in VS Code
# users only, the owning tty is resolved here synchronously (a few local ps
# calls) because the detached child is reparented and loses its ancestry.
# node is spawned only when a supported terminal is present. Opt out with
# ENVOY_DISABLED_HOOKS=tab-title (comma-separated, like hook-runner.js).
case ",${ENVOY_DISABLED_HOOKS// /}," in
    *,tab-title,*) ;;
    *)
        TAB_TTY=""
        if [ "$TERM_PROGRAM" = "vscode" ] && [ "$CLAUDE_CODE_DISABLE_TERMINAL_TITLE" = "1" ]; then
            _tt_pid=$$
            _tt_hops=0
            while [ -n "$_tt_pid" ] && [ "$_tt_pid" -gt 0 ] 2>/dev/null && [ "$_tt_hops" -lt 32 ]; do
                read -r _tt_ppid _tt_tty <<< "$(ps -o ppid=,tty= -p "$_tt_pid" 2>/dev/null)"
                if [ -n "$_tt_tty" ] && [ "$_tt_tty" != "??" ] && [ "$_tt_tty" != "?" ]; then
                    # Only real terminal devices (lib/tab-title.js re-validates).
                    if [[ "$_tt_tty" =~ ^(tty[A-Za-z0-9_.]+|pts/[0-9]+)$ ]]; then
                        TAB_TTY="/dev/$_tt_tty"
                    fi
                    break
                fi
                _tt_pid=$_tt_ppid
                _tt_hops=$((_tt_hops + 1))
            done
        fi
        if [ -n "$CMUX_WORKSPACE_ID" ] || [ -n "$TAB_TTY" ]; then
            ( ENVOY_TAB_TITLE_TTY="$TAB_TTY" node "$PLUGIN_DIR/lib/tab-title.js" </dev/null >/dev/null 2>&1 & )
        fi
        ;;
esac

HOOK_SOURCE=$(HOOK_INPUT="$HOOK_INPUT" node -e '
  try {
    const s = JSON.parse(process.env.HOOK_INPUT || "{}");
    process.stdout.write(s.source || "");
  } catch (_e) {}
' 2>/dev/null)

# Function to escape content for JSON
escape_json() {
    local content="$1"
    # Escape backslashes, quotes, and control characters
    content="${content//\\/\\\\}"
    content="${content//\"/\\\"}"
    content="${content//$'\n'/\\n}"
    content="${content//$'\r'/\\r}"
    content="${content//$'\t'/\\t}"
    echo "$content"
}

# Build a compact skill-routing table (name + one-line description) instead of
# inlining the full using-envoy skill body. The full body loads on demand via
# the Skill tool, in line with progressive disclosure.
ROUTING_TABLE=$(node -e '
  const fs = require("fs");
  const path = require("path");
  const skillsDir = process.argv[1];
  let names = [];
  try {
    names = fs.readdirSync(skillsDir).filter((n) => {
      try { return fs.statSync(path.join(skillsDir, n)).isDirectory(); } catch (_e) { return false; }
    }).sort();
  } catch (_e) {}
  const lines = [];
  for (const name of names) {
    const file = path.join(skillsDir, name, "SKILL.md");
    let content;
    try { content = fs.readFileSync(file, "utf8"); } catch (_e) { continue; }
    const m = content.match(/^description:\s*(.+)$/m);
    if (!m) continue;
    let desc = m[1].trim();
    // Strip generic lead-in boilerplate so truncation preserves the
    // differentiating part of the description instead of cutting it off
    // mid boilerplate. Two shapes exist:
    //  - rigid-skill template: "<Skill> expert. ALWAYS invoke when/before/
    //    after ..." — the "ALWAYS invoke ..." clause is not anchored at
    //    position 0 (it follows "<Skill> expert."), so search for it
    //    anywhere near the start and strip through it.
    //  - flexible-skill template: "Use when/before ..." — anchored at
    //    position 0.
    const rigidLeadIn = /\bALWAYS\s+invoke\s+(when|before|after)\b[.:]?\s*/i;
    const rigidMatch = desc.slice(0, 60).match(rigidLeadIn);
    if (rigidMatch && rigidMatch.index <= 40) {
      desc = desc.slice(rigidMatch.index + rigidMatch[0].length);
    } else {
      desc = desc.replace(/^(use\s+(when|before|after|this)|before|when)\b[.:]?\s*/i, "");
    }
    const MAX = 42;
    if (desc.length > MAX) desc = desc.slice(0, MAX - 3) + "...";
    lines.push(name + ": " + desc);
  }
  process.stdout.write(lines.join("\n"));
' "$PLUGIN_DIR/skills" 2>/dev/null)

if [ -z "$ROUTING_TABLE" ]; then
    ROUTING_TABLE="(routing table unavailable — invoke envoy:using-envoy via the Skill tool for skill discovery)"
fi

# Detect stacks in current directory.
# Single source of truth (#78 task-8): delegates to lib/stack-loader.js
# (same STACK_RULES, exclusion flags, and per-rule files: lists used by
# stacks/detect-stacks.sh) instead of carrying its own copy of the probe
# logic — one Node process, not one per rule, to stay fast on large repos.
# stderr is deliberately NOT suppressed: warnOnProbeFailure() writes probe
# timeouts / broken-tool warnings there, and silencing them would drop the
# only signal that a stack was skipped for a fixable reason. Only stdout is
# captured, so warnings cannot corrupt the detected-stack list.
DETECTED_STACKS=$(node "$PLUGIN_DIR/lib/stack-loader.js" .)

# Detect session state (cross-session continuity)
# Prints nothing unless the file parses, validates against
# lib/schemas/session.json and carries a non-empty branch.
SESSION_STATE=""
SESSION_BRANCH=""
if [ -f ".envoy/pickup/session.json" ]; then
    # Extract all fields in a single Node process
    eval "$(node -e "
      let s;
      try {
        s=JSON.parse(require('fs').readFileSync('.envoy/pickup/session.json','utf8'));
        if(!require(process.argv[1]).validate('session',s).valid) process.exit(0);
      } catch { process.exit(0); }
      if(typeof s.branch!=='string'||!s.branch) process.exit(0);
      const esc=v=>(v||'').replace(/'/g,\"'\\\\''\");
      console.log('SESSION_BRANCH=\'' + esc(s.branch) + '\'');
      console.log('SESSION_PLAN=\'' + esc(s.plan||'') + '\'');
      const d=(s.tasks||[]).filter(t=>t.status==='done').length;
      console.log('SESSION_TASKS=\'' + d+'/'+(s.tasks||[]).length + '\'');
      console.log('SESSION_UPDATED=\'' + esc(s.updatedAt||'') + '\'');
      const ns=(s.nextSteps||[]).slice(0,3).map(n=>'- '+n).join('\n');
      console.log('SESSION_NEXTSTEPS=\'' + esc(ns) + '\'');
      const dc=(s.decisions||[]).filter(x=>x&&typeof x.note==='string'&&x.note).slice(-3).map(x=>'- '+x.note).join('\n');
      console.log('SESSION_DECISIONS=\'' + esc(dc) + '\'');
    " "$PLUGIN_DIR/lib/validate-schema" 2>/dev/null)"
fi

if [ -n "$SESSION_BRANCH" ]; then
    SESSION_STATE="---

**Session state detected** (from \`.envoy/pickup/session.json\`, last updated: $SESSION_UPDATED)

**Branch:** $SESSION_BRANCH"

    if [ -n "$SESSION_PLAN" ]; then
        SESSION_STATE="$SESSION_STATE
**Plan:** $SESSION_PLAN"
    fi

    SESSION_STATE="$SESSION_STATE
**Progress:** $SESSION_TASKS tasks complete"

    if [ -n "$SESSION_DECISIONS" ]; then
        SESSION_STATE="$SESSION_STATE
**Recent decisions:**
$SESSION_DECISIONS"
    fi

    if [ -n "$SESSION_NEXTSTEPS" ]; then
        SESSION_STATE="$SESSION_STATE
**Next steps:**
$SESSION_NEXTSTEPS"
    fi

    SESSION_STATE="$SESSION_STATE

Load full state with: \`require('$PLUGIN_DIR/lib/session-state').load()\`
(cleanup's \`git clean -fdx -- .envoy\` removes the file when the worktree is torn down)"
fi

# Compaction-resume nudge: on a resume trigger, if the most recent ledger
# event is a pre-compact that recorded an active skill, surface an explicit
# nudge to re-invoke it — after compaction the skill's full discipline rules
# may have been trimmed from context. The ledger tail alone is not enough:
# it stays put indefinitely if the skill is never re-invoked, so we also
# consult the active-skill marker (same TTL/branch/session staleness logic
# pre-compact.js already uses) as the source of truth for "still relevant".
RESUME_NUDGE=""
if [ "$HOOK_SOURCE" = "resume" ] && [ -f ".envoy/ledger.jsonl" ]; then
    RESUME_NUDGE=$(node -e '
      try {
        const { tailLedger } = require(process.argv[1]);
        const { readActiveSkill } = require(process.argv[2]);
        const events = tailLedger(process.cwd(), 1);
        const last = events[events.length - 1];
        if (last && last.type === "pre-compact" && last.activeSkill) {
          const marker = readActiveSkill(process.cwd());
          if (marker && marker.skill === last.activeSkill) {
            const issuePart = (last.issueNumber !== undefined && last.issueNumber !== null)
              ? " (issue #" + last.issueNumber + ")"
              : "";
            process.stdout.write(
              "⚠ Resuming after compaction — re-invoke envoy:" + last.activeSkill +
              " now to restore its full discipline rules" + issuePart + "."
            );
          }
        }
      } catch (_err) {}
    ' "$PLUGIN_DIR/lib/ledger" "$PLUGIN_DIR/lib/active-skill" 2>/dev/null)
fi

if [ -n "$RESUME_NUDGE" ]; then
    RESUME_NUDGE="---

**$RESUME_NUDGE**"
fi

# Recent workflow record from the durable ledger (trust the record over recollection)
WORKFLOW_RECORD=""
if [ -f ".envoy/ledger.jsonl" ]; then
    LEDGER_TAIL=$(node -e '
      try {
        const { tailLedger } = require(process.argv[1]);
        const events = tailLedger(process.cwd(), 10);
        const lines = events.map((e) => {
          const parts = [e.ts, e.branch, e.type || e.event || "event"];
          if (e.issue !== undefined && e.issue !== null) parts.push("#" + e.issue);
          if (e.skill) parts.push(e.skill);
          if (e.detail) parts.push(e.detail);
          return "- " + parts.filter(Boolean).join(" ");
        });
        process.stdout.write(lines.join("\n"));
      } catch (_err) {}
    ' "$PLUGIN_DIR/lib/ledger" 2>/dev/null)

    if [ -n "$LEDGER_TAIL" ]; then
        WORKFLOW_RECORD="---

**Recent workflow record (trust this + git log over recollection)**

Ledger (last events):
$LEDGER_TAIL"

        GIT_LOG=$(git log --oneline -10 2>/dev/null)
        if [ -n "$GIT_LOG" ]; then
            WORKFLOW_RECORD="$WORKFLOW_RECORD

Recent git log:
$GIT_LOG"
        fi
    fi
fi

# Build stack list for output
if [ -n "$DETECTED_STACKS" ]; then
    STACK_INFO="**Detected stacks:** $DETECTED_STACKS

When implementing or reviewing code, load the relevant stack profiles from \`stacks/<stack-name>.md\` for best practices and common mistakes."
else
    STACK_INFO="No specific stacks detected. Load stack profiles as needed from \`stacks/\`."
fi

# Say when the project resolves a test command but no affected: line:
# stop-verify and pickup's --verify-affected then run nothing, silently.
# lib/test-commands.js owns the parsing; fail-soft (no note on any error).
AFFECTED_NOTE=$(node -e '
  try {
    const note = require(process.argv[1]).affectedInactiveNote(process.argv[2]);
    if (note) process.stdout.write(note);
  } catch (_err) {}
' "$PLUGIN_DIR/lib/test-commands.js" "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" 2>/dev/null)
if [ -n "$AFFECTED_NOTE" ]; then
    STACK_INFO="$STACK_INFO

$AFFECTED_NOTE"
fi

# Build the output message
OUTPUT_CONTENT="Envoy skills (check before responding, invoke via Skill tool; using-envoy has full guidance):

$ROUTING_TABLE

---

$STACK_INFO
$SESSION_STATE
$WORKFLOW_RECORD
$RESUME_NUDGE"
# Strip trailing whitespace/newlines (empty trailing sections); bash 3.2 safe
OUTPUT_CONTENT="${OUTPUT_CONTENT%"${OUTPUT_CONTENT##*[![:space:]]}"}"

# Escape for JSON
ESCAPED_CONTENT=$(escape_json "$OUTPUT_CONTENT")

# Output JSON response
cat << EOF
{
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "$ESCAPED_CONTENT"
  }
}
EOF
