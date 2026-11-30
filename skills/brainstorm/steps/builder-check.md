# Phase 4 builder check

The task list is read next by an implementer with no chat history. Before the
issue is created (or, in existing-issue mode, edited), a fresh agent reads the
payload the same way. It finds the open questions and the untestable behaviour
lines while the user is still in the room.

Use the two paths that SKILL.md Phase 4 states: the payload file and the
schema path. Put them in the prompt as absolute paths.

## Dispatch

```
Agent({
  description: "Builder check on the task payload",
  subagent_type: "general-purpose",
  model: "sonnet",
  prompt: `You are the implementer of this task list. You get no chat history;
the payload is all you will have when you start.

Payload file: <payload file from SKILL.md Phase 4>
Schema path: <schema path from SKILL.md Phase 4>

Read both files. Then answer, as the implementer of this list:
1. The questions that must be answered before work can start. Only
   questions whose answer changes what you build or test.
2. The behaviour lines no test can check, and why (vague words, no
   observable result, depends on taste or on a person).
3. Proposed constraints (list-wide rules every task must keep) and
   per-task reviewFocus lines (what a reviewer must check; at most 5 per
   task).

Do not edit any file. Reply with exactly one fenced json block:
{"questions": ["..."],
 "untestable": [{"task": "task-1", "line": "<behaviour line>", "why": "..."}],
 "constraints": ["..."],
 "reviewFocus": {"task-1": ["..."]}}
Empty lists are fine.`
})
```

## Before each run

Rewrite the payload file at its path before each run, so the agent reads the
current payload, not an older draft. This rewrite carries the answers and
untestable-line edits only. Constraints and reviewFocus wait for the gate
below; they are not written into the payload between runs.

## Bad reply

If the reply is not one parseable json block, dispatch again once with the
same prompt. That retry does not count toward the two-run cap. If the retry
is also not one parseable json block, tell the user the check was skipped and
continue to Step 1c in SKILL.md Phase 4.

## Act on the reply

1. **Questions.** Put each question to the user through AskUserQuestion, one
   question per call. Never batch them into one call. Update the payload with
   each answer.
2. **Untestable lines.** Rewrite each one as a given/when/then that a test can
   check. If no test can check it, remove it from `behavior` and move it to
   that task's `acceptance` as a manual check, starting with the word
   "Manual check:".
3. **Constraints and reviewFocus.** Collect them; do not write them into the
   payload yet. Drop a proposed line that repeats a line the payload already
   has. Trim any reviewFocus list to 5 lines yourself (the schema allows at
   most 5 per task).

## Second run

If the first run returned questions or untestable lines, update the payload
with the answers and untestable-line edits only (constraints and reviewFocus
wait for the gate) and run the same dispatch again. The check runs at most two times in total.
After the second run, put any remaining questions to the user (still one per
call) and fix any remaining untestable lines as above, but do not run a third
check. Constraints and reviewFocus from run 2 are merged with run 1's: keep
every distinct line once, then trim each reviewFocus list to 5 lines again.

If the first run returned no questions and no untestable lines, one run is
enough.

## Gate on the adopted lines

After the last run, show one summary of all proposed constraints and
reviewFocus lines (merged across runs) in one AskUserQuestion with two
options: "Keep all (Recommended)" and "Strike lines". Wait for the answer. On
"Strike lines", ask which lines to strike and remove the lines the user
strikes. Then write the kept lines into the payload: `constraints` at the top
level, `reviewFocus` per task. If no lines were proposed, skip the gate.

Then continue to Step 1c — Validate the payload in SKILL.md Phase 4.
