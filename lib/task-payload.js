/**
 * Task Payload — slim per-agent prompt slices
 *
 * Pickup's Step 13 dispatches implementer/reviewer agents once per task.
 * Historically each agent only ever received its own task's full spec —
 * but agents had zero visibility into sibling tasks, which made it easy
 * to duplicate work or step on a neighboring task's files.
 *
 * These are pure functions:
 * - buildSiblingIndex: a one-line-per-task index of siblings (id + title
 *   only — never a full spec) so agents get sibling awareness without
 *   the token cost of every task's complete text.
 * - buildTaskSlice: formats a single task's structured fields
 *   (intent/behavior/files/acceptance/contracts/outOfScope) per the
 *   canonical shape in lib/schemas/tasks.json — not an ad-hoc format.
 * - orderByDependencies: a stable topological order over `dependsOn`.
 * - readyTasks: the unfinished tasks whose `dependsOn` are all done — the
 *   only tasks a parallel wave or batch may dispatch.
 */

'use strict';

/**
 * Build a one-line-per-task index of sibling tasks.
 *
 * @param {Array<{id: string, title: string}>} allTasks - Full task list
 * @param {string} currentTaskId - The task currently being worked
 * @param {Object} [options]
 * @param {boolean} [options.includeCurrent] - Include current task, marked "(current)"
 * @returns {string} One line per task, e.g. "- T1: Add login form"
 */
function buildSiblingIndex(allTasks, currentTaskId, options = {}) {
  const { includeCurrent = false } = options;

  if (!Array.isArray(allTasks) || allTasks.length === 0) return '';

  const lines = allTasks
    .filter(task => includeCurrent || task.id !== currentTaskId)
    .map(task => {
      const marker = task.id === currentTaskId ? ' (current)' : '';
      return `- ${task.id}: ${task.title}${marker}`;
    });

  return lines.join('\n');
}

/**
 * Build a single task's slice using only the structured schema fields
 * (lib/schemas/tasks.json): intent, behavior, files, acceptance,
 * contracts, outOfScope. Ignores ad-hoc fields like `description`.
 *
 * When the whole payload is passed, its issue-wide `constraints` are
 * appended; the task's own `reviewFocus` is appended whenever present.
 * The one-argument form is unchanged for existing callers.
 *
 * @param {Object} task - A task object conforming to lib/schemas/tasks.json
 * @param {Object} [payload] - The full tasks payload (for `constraints`)
 * @returns {string} Formatted task slice
 */
function buildTaskSlice(task, payload) {
  const lines = [];

  lines.push(`Task ${task.id}: ${task.title}`);

  if (task.intent) {
    lines.push('', 'Intent:', task.intent);
  }

  if (Array.isArray(task.behavior) && task.behavior.length > 0) {
    lines.push('', 'Behavior:', ...task.behavior.map(b => `- ${b}`));
  }

  if (Array.isArray(task.files) && task.files.length > 0) {
    lines.push('', 'Files:', ...task.files.map(f => `- ${f}`));
  }

  if (Array.isArray(task.acceptance) && task.acceptance.length > 0) {
    lines.push('', 'Acceptance:', ...task.acceptance.map(a => `- ${a}`));
  }

  if (Array.isArray(task.contracts) && task.contracts.length > 0) {
    lines.push('', 'Contracts:', ...task.contracts.map(c => `- ${c}`));
  }

  if (Array.isArray(task.outOfScope) && task.outOfScope.length > 0) {
    lines.push('', 'Out of scope:', ...task.outOfScope.map(o => `- ${o}`));
  }

  const constraints = payload && payload.constraints;
  if (Array.isArray(constraints) && constraints.length > 0) {
    lines.push('', 'Constraints:', ...constraints.map(c => `- ${c}`));
  }

  if (Array.isArray(task.reviewFocus) && task.reviewFocus.length > 0) {
    lines.push('', 'Review focus:', ...task.reviewFocus.map(r => `- ${r}`));
  }

  return lines.join('\n');
}

/**
 * Order tasks so every task comes after the tasks it `dependsOn`.
 * Stable: Kahn's algorithm that always takes the earliest ready task in
 * the original order, so a list already in order is returned unchanged.
 * Does not mutate the input.
 *
 * @param {Array<{id: string, dependsOn?: string[]}>} tasks
 * @returns {Array} A new array in dependency order
 * @throws {Error} naming repeated ids, the unknown id(s) in dependsOn, or
 *   the ids on a cycle
 */
function orderByDependencies(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const seen = new Set();
  const duplicates = new Set();
  for (const t of list) {
    if (seen.has(t.id)) duplicates.add(t.id);
    seen.add(t.id);
  }
  if (duplicates.size > 0) {
    throw new Error(`duplicate task id(s): ${[...duplicates].join(', ')}`);
  }

  const known = seen;
  const deps = list.map(t => (Array.isArray(t.dependsOn) ? t.dependsOn : []));

  const unknown = [];
  list.forEach((t, i) => {
    for (const d of deps[i]) {
      if (!known.has(d)) unknown.push(`${t.id} -> ${d}`);
    }
  });
  if (unknown.length > 0) {
    throw new Error(`dependsOn names unknown task id(s): ${unknown.join(', ')}`);
  }

  const placed = new Set();
  const placedIds = new Set();
  const ordered = [];
  while (ordered.length < list.length) {
    const next = list.findIndex((t, i) => !placed.has(i) && deps[i].every(d => placedIds.has(d)));
    if (next === -1) {
      const stuck = list.filter((_, i) => !placed.has(i));
      throw new Error(`dependsOn has a cycle: ${findCycle(stuck).join(' -> ')}`);
    }
    placed.add(next);
    placedIds.add(list[next].id);
    ordered.push(list[next]);
  }
  return ordered;
}

/**
 * The tasks that may start now: not done, and every `dependsOn` id is both a
 * known task id and in `doneIds`. A topological order alone does not survive
 * parallel or batch scheduling, so pickup dispatches only these and
 * recomputes after each wave. Stable (input order kept); does not mutate.
 * An unknown dependency is never ready, even if `doneIds` names it.
 *
 * @param {Array<{id: string, dependsOn?: string[]}>} tasks
 * @param {Iterable<string>} [doneIds] - Ids of finished tasks (array or Set)
 * @returns {Array} The ready tasks, in input order
 */
function readyTasks(tasks, doneIds) {
  const list = Array.isArray(tasks) ? tasks : [];
  const done = new Set(doneIds || []);
  const known = new Set(list.map(t => t.id));
  return list.filter(t => {
    if (done.has(t.id)) return false;
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    return deps.every(d => known.has(d) && done.has(d));
  });
}

// Walk dependsOn edges among the unplaceable tasks until an id repeats;
// return just the ids on that loop (tasks that merely depend on a cycle
// are left out).
function findCycle(stuck) {
  const byId = new Map(stuck.map(t => [t.id, t]));
  const path = [];
  let current = stuck[0];
  while (current && !path.includes(current.id)) {
    path.push(current.id);
    const nextId = (Array.isArray(current.dependsOn) ? current.dependsOn : []).find(d => byId.has(d));
    current = byId.get(nextId);
  }
  if (!current) return stuck.map(t => t.id);
  const loop = path.slice(path.indexOf(current.id));
  return [...loop, current.id];
}

module.exports = {
  buildSiblingIndex,
  buildTaskSlice,
  orderByDependencies,
  readyTasks,
};
