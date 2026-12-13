import assert from "node:assert/strict";
import { test } from "node:test";
import type { IssueSettings, IssueSummary } from "@spectron/shared";
import { SUGGESTED, descendantsOf, likelyParents, parentMatches } from "../../../packages/frontend/src/components/feature/task/parent-model";

const settings = {
  states: [
    { id: "todo", trigger: "opened" },
    { id: "done", trigger: "finished" },
  ],
  issueTypes: [
    { id: "epic", name: "Epic", deletedAt: null },
    { id: "story", name: "Story", deletedAt: null },
    { id: "task", name: "Task", deletedAt: null },
  ],
} as unknown as IssueSettings;
let number = 0;
/** Later issues are the more recently active ones. */
const issue = (id: string, title: string, extra: Partial<IssueSummary> = {}): IssueSummary => {
  number++;
  return {
    id, projectId: "p", parentId: null, number, key: `SPC-${number}`, title, description: "", authorId: "u", assigneeId: null,
    stateId: "todo", priorityId: null, createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: new Date(Date.UTC(2026, 11, 1) + number * 60_000).toISOString(), deletedAt: null, ...extra,
  };
};
const ids = (matches: { issue: IssueSummary }[]) => matches.map((match) => match.issue.id);
const child = { id: "", projectId: "p", parentId: null };

test("descendants of an issue include the issue itself", () => {
  const issues = [issue("a", "A"), issue("b", "B", { parentId: "a" }), issue("c", "C", { parentId: "b" }), issue("d", "D")];
  assert.deepEqual([...descendantsOf("a", issues)].sort(), ["a", "b", "c"]);
});

test("a likely parent has sub-issues, shares a type with one that does, or is an epic by name", () => {
  const issues = [
    issue("epic", "Epic without sub-issues", { issueTypeId: "epic" }),
    issue("story", "Story with a sub-issue", { issueTypeId: "story" }),
    issue("story2", "Another story", { issueTypeId: "story" }),
    issue("plain", "Untyped with a sub-issue"),
    issue("task", "A task", { issueTypeId: "task", parentId: "story" }),
    issue("task2", "Under the untyped one", { issueTypeId: "task", parentId: "plain" }),
    issue("gone", "Deleted sub-issue", { issueTypeId: "task", parentId: "task", deletedAt: "2026-12-02T00:00:00.000Z" }),
  ];
  const likely = likelyParents(issues, settings);
  assert.deepEqual(issues.filter(likely).map((item) => item.id), ["epic", "story", "story2", "plain"]);
});

test("before a search: open likely parents, then the most recent of the rest", () => {
  const issues = [
    issue("old-epic", "Old epic", { issueTypeId: "epic" }),
    issue("done-epic", "Finished epic", { issueTypeId: "epic", stateId: "done" }),
    issue("t1", "Task one", { issueTypeId: "task" }),
    issue("new-epic", "New epic", { issueTypeId: "epic" }),
    issue("t2", "Task two", { issueTypeId: "task" }),
    issue("other", "Other project", { issueTypeId: "epic", projectId: "q" }),
    issue("deleted", "Deleted epic", { issueTypeId: "epic", deletedAt: "2026-12-02T00:00:00.000Z" }),
  ];
  const matches = parentMatches(child, issues, settings, "  ");
  assert.deepEqual(matches.map((match) => `${match.group}:${match.issue.id}`), [
    "suggested:new-epic", "suggested:old-epic", "recent:t2", "recent:t1", "recent:done-epic",
  ]);
});

test("with more likely parents than fit, the recent ones are still other issues", () => {
  const issues = [
    issue("t1", "Task one", { issueTypeId: "task" }),
    ...Array.from({ length: SUGGESTED + 3 }, (_, index) => issue(`e${index}`, `Epic ${index}`, { issueTypeId: "epic" })),
    issue("t2", "Task two", { issueTypeId: "task" }),
  ];
  const matches = parentMatches(child, issues, settings, "");
  assert.equal(matches.filter((match) => match.group === "suggested").length, SUGGESTED);
  assert.deepEqual(ids(matches.filter((match) => match.group === "recent")), ["t2", "t1"]);
});

test("the issue and its descendants are never offered", () => {
  const issues = [issue("a", "Epic A", { issueTypeId: "epic" }), issue("b", "B", { parentId: "a" }), issue("c", "Epic C", { issueTypeId: "epic" })];
  assert.deepEqual(ids(parentMatches({ id: "a", projectId: "p", parentId: null }, issues, settings, "")), ["c"]);
  assert.deepEqual(ids(parentMatches({ id: "a", projectId: "p", parentId: null }, issues, settings, "epic")), ["c"]);
});

test("a search ranks an exact key first, then titles, then descriptions, likely parents ahead in each", () => {
  const issues = [
    issue("described", "Something else", { issueTypeId: "epic", description: "All about the billing flow" }),
    issue("epic", "Billing", { issueTypeId: "epic" }),
    issue("task", "Billing page", { issueTypeId: "task" }),
    issue("described-task", "Unrelated", { issueTypeId: "task", description: "Mentions billing once" }),
  ];
  const matches = parentMatches(child, issues, settings, "billing");
  assert.deepEqual(ids(matches), ["epic", "task", "described", "described-task"]);
  assert.equal(matches[0]!.snippet, null);
  assert.equal(matches[2]!.snippet, "All about the billing flow");
  // The key that was typed wins over a likely parent that only mentions it.
  const byKey = parentMatches(child, [...issues, issue("mention", `Follows ${issues[2]!.key}`, { issueTypeId: "epic" })], settings, issues[2]!.key);
  assert.equal(byKey[0]!.issue.id, "task");
});
