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

## Act on the reply

1. **Questions.** Put each question to the user through AskUserQuestion, one
   question per call. Never batch them into one call. Update the payload with
   each answer.
2. **Untestable lines.** Rewrite each one as a given/when/then that a test can
   check. If no test can check it, remove it from `behavior` and move it to
   that task's `acceptance` as a manual check, starting with the word
   "Manual check:".
3. **Constraints and reviewFocus.** Adopt them into the payload (`constraints`
   at the top level, `reviewFocus` per task, at most 5 per task). Drop any
   that conflict with what the user approved in Phase 3.5. List what you
   adopted to the user in one short summary before the issue step, so the
   user can strike a line.

## Second run

If the first run returned questions or untestable lines, update the payload
and run the same dispatch again. The check runs at most two times in total.
After the second run, put any remaining questions to the user (still one per
call) and fix any remaining untestable lines as above, but do not run a third
check. Then continue to the issue step in SKILL.md Phase 4.

If the first run returned no questions and no untestable lines, one run is
enough.
