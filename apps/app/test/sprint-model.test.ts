import assert from "node:assert/strict";
import { test } from "node:test";
import type { IssueSettings, IssueTrigger, Sprint } from "@spectron/shared";
import {
  carriedTo,
  closedSprintIssues,
  estimateLabel,
  hoursLabel,
  issuesBySprint,
  movedSprintIds,
  sortSprintIssues,
  sortUnplanned,
  sprintStats,
  triggersOf,
  unplannedIssues,
  type SprintIssue,
} from "../../../packages/frontend/src/components/feature/sprint/sprint-model";

const sprint = (id: string, state: Sprint["state"], deleted = false): Sprint => ({
  id, projectId: "p", name: id, goal: "", state, startAt: null, endAt: null, completedAt: null, externalId: null,
  deletedAt: deleted ? "2026-12-01T00:00:00.000Z" : null,
});
const sprints = [sprint("closed", "closed"), sprint("active", "active"), sprint("next", "planned"), sprint("later", "planned"), sprint("gone", "planned", true)];
const state = (id: string, trigger: IssueTrigger, position: number) => ({ id, projectId: "p", name: id, trigger, position, color: null, isDefault: false, deletedAt: null });
const settings = {
  states: [state("todo", "opened", 0), state("doing", "in_progress", 1), state("review", "in_progress", 2), state("stuck", "blocked", 3), state("done", "finished", 4), state("dropped", "cancelled", 5)],
  priorities: [{ id: "urgent" }, { id: "high" }, { id: "low" }],
} as unknown as IssueSettings;
const triggerOf = triggersOf(settings);
let number = 0;
const issue = (stateId: string, sprintIds: string[], extra: Partial<SprintIssue> = {}): SprintIssue => {
  number++;
  return {
    id: `i${number}`, projectId: "p", key: `SP-${number}`, number, title: `Issue ${number}`, stateId, priorityId: null, tagIds: [], sprintIds,
    assigneeId: null, assignee: null, estimateTime: null, updatedAt: `2026-12-0${(number % 9) + 1}T00:00:00.000Z`, ...extra,
  };
};
const by = (id: string, name: string) => ({ assigneeId: id, assignee: { name, image: null } });

test("Sprint stats: counts, estimate for capacity, and who works in it", () => {
  const stats = sprintStats(
    [
      issue("done", ["active"], { estimateTime: 2 * 3600, ...by("a", "Ann") }),
      issue("doing", ["active"], { estimateTime: 3 * 3600, ...by("b", "Bob") }),
      issue("todo", ["active"], { estimateTime: 1800, ...by("b", "Bob") }),
      issue("stuck", ["active"], by("c", "Cy")),
      // Dropped work asks nothing of the sprint: not in the estimate, and its assignee isn't counted for it.
      issue("dropped", ["active"], { estimateTime: 40 * 3600, ...by("d", "Dee") }),
      issue("todo", ["active"]),
    ],
    triggerOf,
  );
  assert.deepEqual(
    { total: stats.total, done: stats.done, open: stats.open, cancelled: stats.cancelled, estimate: stats.estimate, estimateDone: stats.estimateDone, estimateOpen: stats.estimateOpen, unestimated: stats.unestimated },
    { total: 6, done: 1, open: 4, cancelled: 1, estimate: 5.5 * 3600, estimateDone: 2 * 3600, estimateOpen: 3.5 * 3600, unestimated: 2 },
  );
  assert.deepEqual(stats.assignees.map((person) => [person.name, person.issues]), [["Bob", 2], ["Ann", 1], ["Cy", 1]]);
  // The issues to estimate before the sum can be trusted: the blocked one and the last one, not the dropped one.
  assert.deepEqual(stats.withoutEstimate.map((item) => item.title), ["Issue 4", "Issue 6"]);
  assert.deepEqual(sprintStats([], triggerOf), { total: 0, done: 0, open: 0, cancelled: 0, estimate: 0, estimateDone: 0, estimateOpen: 0, unestimated: 0, withoutEstimate: [], assignees: [] });
  assert.deepEqual(
    // A day is eight working hours.
    [0, 45 * 60, 3600, 5.5 * 3600, 8 * 3600, 11.5 * 3600, 45 * 3600].map(estimateLabel),
    ["0h", "45m", "1h", "5h 30m", "1d", "1d 3h 30m", "5d 5h"],
  );
  assert.deepEqual([hoursLabel(45 * 60), hoursLabel(27.5 * 3600)], ["45m", "27h 30m"]);
});

test("Sprint lists: an issue is in each of its sprints, and unplanned means in no open one", () => {
  const both = issue("todo", ["closed", "next"]);
  const leftover = issue("doing", ["closed"]);
  const finished = issue("done", []);
  const free = issue("todo", []);
  const orphan = issue("todo", ["gone"]);
  const running = issue("stuck", ["active"]);
  const all = [both, leftover, finished, free, orphan, running];
  const lists = issuesBySprint(all);
  assert.deepEqual(lists.get("closed")!.map((item) => item.id), [both.id, leftover.id]);
  assert.deepEqual(lists.get("next")!.map((item) => item.id), [both.id]);
  // What a closed sprint left unfinished is unplanned again; so is work whose sprint was deleted. Finished work never is.
  assert.deepEqual(unplannedIssues(all, sprints, triggerOf).map((item) => item.id), [leftover.id, free.id, orphan.id]);
});

test("Dragging an issue: moved between open sprints, carried out of a closed one, never into one", () => {
  const moved = (current: string[], from: string | null, to: string | null) => movedSprintIds(current, from, to, sprints)?.sort() ?? null;
  // In from the unplanned list, and back out.
  assert.deepEqual(moved([], null, "next"), ["next"]);
  assert.deepEqual(moved(["next"], "next", null), []);
  // Between open sprints the issue moves; history in a closed sprint stays.
  assert.deepEqual(moved(["next"], "next", "active"), ["active"]);
  assert.deepEqual(moved(["closed", "active"], "active", "later"), ["closed", "later"]);
  // Already in the target as well: it only leaves the source.
  assert.deepEqual(moved(["next", "later"], "next", "later"), ["later"]);
  // Out of a closed sprint it is carried over, and the closed sprint keeps it.
  assert.deepEqual(moved(["closed"], "closed", "next"), ["closed", "next"]);
  // Nothing changes: the same list, a closed or deleted target, a closed sprint's issue dropped on the unplanned list, or a sprint it is already in.
  for (const [current, from, to] of [
    [["next"], "next", "next"], [[], null, null], [["next"], "next", "closed"], [[], null, "gone"], [[], null, "missing"],
    [["closed"], "closed", null], [["closed", "next"], "closed", "next"], [["next"], null, "next"],
  ] as const)
    assert.equal(moved([...current], from, to), null, JSON.stringify([current, from, to]));
  assert.deepEqual(movedSprintIds(undefined, null, "active", sprints), ["active"]);
});

test("Order: a sprint reads work in hand first, the unplanned list by priority", () => {
  const todo = issue("todo", []), review = issue("review", []), done = issue("done", []), doing = issue("doing", []),
    stuck = issue("stuck", []), dropped = issue("dropped", []), doingToo = issue("doing", []), unknown = issue("removed-state", []);
  assert.deepEqual(
    sortSprintIssues([todo, review, done, doing, stuck, dropped, doingToo, unknown], settings).map((item) => item.id),
    [doing, doingToo, review, stuck, todo, done, dropped, unknown].map((item) => item.id),
  );
  const low = issue("todo", [], { priorityId: "low", updatedAt: "2026-12-09T00:00:00.000Z" });
  const none = issue("todo", [], { updatedAt: "2026-12-09T00:00:00.000Z" });
  const urgentOld = issue("todo", [], { priorityId: "urgent", updatedAt: "2026-12-01T00:00:00.000Z" });
  const urgentNew = issue("todo", [], { priorityId: "urgent", updatedAt: "2026-12-05T00:00:00.000Z" });
  const removed = issue("todo", [], { priorityId: "removed-priority", updatedAt: "2026-12-09T00:00:00.000Z" });
  assert.deepEqual(
    sortUnplanned([low, none, urgentOld, removed, urgentNew], settings).map((item) => item.id),
    [urgentNew, urgentOld, low, removed, none].map((item) => item.id),
  );
});

test("A closed sprint counts and lists its issues as they stood when it was closed", () => {
  const closed = (outcome: "done" | "open" | "cancelled", hours: number | null) => ({ sprintResults: { closed: { outcome, estimate: hours && hours * 3600 } } });
  // Finished in the next sprint, where its estimate also grew.
  const carried = issue("done", ["closed", "active"], { estimateTime: 9 * 3600, ...closed("open", 3) });
  const dropped = issue("dropped", ["closed"], closed("cancelled", 5));
  const reopened = issue("doing", ["closed", "next"], { estimateTime: 3600, ...closed("done", 1) });
  const waiting = issue("todo", ["closed"], closed("open", null));
  const all = [carried, dropped, reopened, waiting];
  const pick = ({ total, done, open, cancelled, estimate, estimateDone, estimateOpen, unestimated }: ReturnType<typeof sprintStats>) =>
    ({ total, done, open, cancelled, estimate, estimateDone, estimateOpen, unestimated });
  assert.deepEqual(pick(sprintStats(all, triggerOf, "closed")), {
    total: 4, done: 1, open: 2, cancelled: 1, estimate: 4 * 3600, estimateDone: 3600, estimateOpen: 3 * 3600, unestimated: 1,
  });
  // The sprint it is in now counts it as it is now.
  assert.deepEqual(pick(sprintStats([carried], triggerOf, "active")), {
    total: 1, done: 1, open: 0, cancelled: 0, estimate: 9 * 3600, estimateDone: 9 * 3600, estimateOpen: 0, unestimated: 0,
  });
  const lists = closedSprintIssues(all, "closed", triggerOf);
  assert.deepEqual([lists.done, lists.notDone].map((list) => list.map((item) => item.id)), [[reopened.id], [carried.id, waiting.id, dropped.id]]);

  const at = (id: string, day: number): Sprint => ({ ...sprint(id, "closed"), completedAt: `2026-12-${day}T00:00:00.000Z` });
  const history = [at("w1", 10), at("w3", 24), at("w2", 17), ...sprints];
  const to = (from: string, ids: string[]) => carriedTo(issue("todo", ids), history.find((item) => item.id === from)!, history)?.id;
  assert.equal(to("w1", ["w1", "w3", "w2", "next"]), "w2");
  assert.equal(to("w3", ["w1", "w3", "next"]), "next");
  assert.equal(to("closed", ["closed", "w1"]), undefined, "an undated sprint has no later one");
  // A deleted sprint, or one before it, is not where the work went.
  assert.equal(to("w3", ["w1", "w3", "gone"]), undefined);
});
