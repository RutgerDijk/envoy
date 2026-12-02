# Task Granularity Iron Law

Each task dispatched to an implementing agent MUST be:
- What one implementer finishes in one context window, with its test commit and its implementation commit. A bigger task is split.
- Exact file paths (never "add validation" — always name the specific file and change)
- One clear objective

Split heuristic: a task is one objective, one behaviour group, usually 1–3 files in one module, with no unrelated concerns. Split it when it has more than one objective, spans modules, or you are unsure whether one implementer can finish it with its test and implementation commits.

If tasks from the issue plan are too coarse, break them into sub-steps before dispatching.
Violations: break it down further. Do not dispatch coarse tasks.
