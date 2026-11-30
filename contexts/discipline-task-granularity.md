# Task Granularity Iron Law

Each task dispatched to an implementing agent MUST be:
- What one implementer finishes in one context window, with its test commit and its implementation commit. A bigger task is split.
- Exact file paths (never "add validation" — always name the specific file and change)
- One clear objective

If tasks from the issue plan are too coarse, break them into sub-steps before dispatching.
Violations: break it down further. Do not dispatch coarse tasks.
