import assert from "node:assert/strict";
import { test } from "node:test";
import type { IssueSettings, IssueState } from "@spectron/shared";
import { createIssueClassificationFilter, createSprintFilter } from "../src/lib/issue-classification-filter";

function option(projectId: string, id: string) {
  return { id, projectId, name: id, position: 0, color: null, isDefault: false, deletedAt: null };
}

function state(projectId: string, id: string, trigger: IssueState["trigger"]) {
  return { ...option(projectId, id), trigger };
}

const settings: Record<string, IssueSettings> = {
  first: {
    issueTypes: [option("first", "bug"), option("first", "story")],
    states: [state("first", "todo", "opened"), state("first", "done", "finished")],
    priorities: [option("first", "urgent"), option("first", "low")],
    tags: [option("first", "ui"), option("first", "api")],
  },
  second: {
    issueTypes: [option("second", "task")],
    states: [state("second", "ready", "opened"), state("second", "shipped", "finished")],
    priorities: [option("second", "high")],
    tags: [option("second", "mobile")],
  },
  third: {
    states: [state("third", "queue", "opened")],
    priorities: [],
  },
};

const first = { projectId: "first", issueTypeId: "bug", stateId: "todo", statusTrigger: "opened", priorityId: null } as const;
const second = { projectId: "second", stateId: "ready", statusTrigger: "opened", priorityId: null } as const;
const third = { projectId: "third", issueTypeId: null, stateId: "queue", statusTrigger: "opened", priorityId: null } as const;

test("Flow includes issues from projects with no selected types, including untyped issues", () => {
  const matches = createIssueClassificationFilter({ field: "trigger", values: ["opened"], typeIds: ["bug"] }, settings);

  assert.ok(matches(first));
  assert.ok(!matches({ ...first, issueTypeId: "story" }));
  assert.ok(!matches({ ...first, issueTypeId: null }));
  assert.ok(matches(second));
  assert.ok(matches({ ...second, issueTypeId: "task" }));
  assert.ok(matches(third));
  assert.ok(!matches({ ...second, stateId: "shipped", statusTrigger: "finished" }));
});

test("Flow applies type and state selections independently per project", () => {
  const matches = createIssueClassificationFilter({ field: "state", values: ["todo"], typeIds: ["task"] }, settings);

  assert.ok(matches({ ...first, issueTypeId: null }));
  assert.ok(!matches({ ...first, stateId: "done", statusTrigger: "finished" }));
  assert.ok(matches({ ...second, issueTypeId: "task", stateId: "shipped", statusTrigger: "finished" }));
  assert.ok(!matches(second));
  assert.ok(matches(third));
});

test("Flow can require different states and types in multiple projects", () => {
  const matches = createIssueClassificationFilter({ field: "state", values: ["todo", "shipped"], typeIds: ["bug", "task"] }, settings);

  assert.ok(matches(first));
  assert.ok(matches({ ...second, issueTypeId: "task", stateId: "shipped", statusTrigger: "finished" }));
  assert.ok(!matches({ ...second, issueTypeId: "task" }));
  assert.ok(!matches({ ...second, stateId: "shipped", statusTrigger: "finished" }));
});

test("Without Flow settings, explicit type and state selections still restrict the issue list", () => {
  const matches = createIssueClassificationFilter({ field: "state", values: ["todo"], typeIds: ["bug"] });

  assert.ok(matches(first));
  assert.ok(!matches({ ...first, issueTypeId: null }));
  assert.ok(!matches({ ...first, stateId: "done", statusTrigger: "finished" }));
});

test("Board matches any selected tag and any selected priority, requiring both groups", () => {
  const matches = createIssueClassificationFilter({
    field: "trigger", values: ["opened"], priorityIds: ["urgent", "low"], tagIds: ["ui", "api"],
  });
  const tagged = { ...first, priorityId: "urgent", tagIds: ["other", "api"] };

  assert.ok(matches(tagged));
  assert.ok(matches({ ...tagged, priorityId: "low", tagIds: ["ui"] }));
  assert.ok(!matches({ ...tagged, priorityId: null }));
  assert.ok(!matches({ ...tagged, priorityId: "medium" }));
  assert.ok(!matches({ ...tagged, tagIds: ["other"] }));
  assert.ok(!matches({ ...first, priorityId: "urgent" }));
  assert.ok(!matches({ ...tagged, statusTrigger: "finished" }));
});

test("Flow scopes priorities and tags independently to their projects", () => {
  const matches = createIssueClassificationFilter({
    field: "trigger", values: [], priorityIds: ["urgent"], tagIds: ["mobile"],
  }, settings);

  assert.ok(matches({ ...first, priorityId: "urgent" }));
  assert.ok(!matches({ ...first, priorityId: "low" }));
  assert.ok(matches({ ...second, tagIds: ["mobile"] }));
  assert.ok(!matches({ ...second, tagIds: [] }));
  assert.ok(matches(third));
});

test("The sprint filter treats closed sprints as history", () => {
  const sprint = (id: string, state: "planned" | "active" | "closed", deletedAt: string | null = null) =>
    ({ id, projectId: "first", name: id, goal: "", state, startAt: null, endAt: null, completedAt: null, externalId: null, deletedAt });
  const withSprints: Record<string, IssueSettings> = {
    ...settings,
    first: { ...settings.first!, sprints: [sprint("now", "active"), sprint("next", "planned"), sprint("old", "closed"), sprint("gone", "active", "2026-12-01T00:00:00.000Z")] },
  };
  const issues = [
    { id: "running", sprintIds: ["old", "now"] },
    { id: "queued", sprintIds: ["next"] },
    { id: "left-over", sprintIds: ["old"] },
    { id: "in-deleted", sprintIds: ["gone"] },
    { id: "never", sprintIds: [] },
    { id: "legacy" },
  ];
  const matching = (value: string | undefined) => issues.filter(createSprintFilter(value, withSprints)).map((issue) => issue.id);
  assert.equal(matching(undefined).length, issues.length);
  assert.deepEqual(matching("active"), ["running"]);
  assert.deepEqual(matching("none"), ["left-over", "in-deleted", "never", "legacy"]);
  assert.deepEqual(matching("old"), ["running", "left-over"]);
  assert.deepEqual(matching("unknown"), []);
});
