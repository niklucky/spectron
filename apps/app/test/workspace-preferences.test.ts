import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Project } from "@spectron/frontend/components/feature/task";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

const url = new URL("https://example.test/");
let compact = false;
Object.assign(globalThis, {
  location: url,
  window: { location: url, matchMedia: () => ({ matches: compact }) },
  history: { state: { spectron: 0 }, pushState() {} },
});
const { useWorkspace } = await import("../src/hooks/use-workspace");
const { SprintsPage } = await import("@spectron/frontend/components/feature/sprint");

beforeEach(() => {
  compact = false;
  Object.defineProperties(globalThis, {
    localStorage: { configurable: true, value: storage() },
    sessionStorage: { configurable: true, value: storage() },
  });
});

const projects: Project[] = ["a", "b"].map(id => ({
  id, name: id, key: id, initial: id, role: "owner", logo: null, url: null,
}));

// Mount a fresh workspace with the same browser storage, without running network effects.
function reload(hash: string, user = "me") {
  url.hash = hash;
  let workspace!: ReturnType<typeof useWorkspace>;
  function Probe() {
    workspace = useWorkspace(projects, user);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return workspace;
}

test("filters survive reloads and edits in other tabs, independently per account, project and view", () => {
  const board = reload("#project/a/board");
  const flow = reload("#flow");
  const filter = {
    ...board.filter, field: "state" as const, values: ["review"], typeIds: ["bug"],
    tagIds: ["ui"], priorityIds: ["high"], sprint: "active", datePreset: "custom" as const,
    dateField: "createdAt" as const, dateFrom: "2026-03-01", dateTo: "2026-03-31",
  };
  board.setFilter(filter);
  flow.setFilter({ ...flow.filter, projectIds: ["b"], deleted: true });
  assert.deepEqual(reload("#project/a/board/123").filter, filter);
  assert.deepEqual(reload("#project/a/issues").filter, board.filter);
  assert.deepEqual(reload("#project/b/board").filter, board.filter);
  assert.deepEqual(reload("#project/a/board", "other").filter, board.filter);
  const gantt = reload("#project/a/gantt");
  gantt.setFilter({ ...gantt.filter, values: [] });
  assert.deepEqual(reload("#project/a/gantt").filter.values, []);
  board.setFilter(board.filter);
  assert.deepEqual(reload("#project/a/board").filter, board.filter);
  assert.deepEqual(reload("#flow").filter, { ...flow.filter, projectIds: ["b"], deleted: true });
});

test("search stays visible on reload in its own view and clears with the search control", () => {
  reload("#project/a/issues").setQuery("missing icon");
  assert.equal(reload("#flow").query, "");
  assert.equal(reload("#project/a/board").query, "");
  assert.equal(reload("#project/a/issues", "other").query, "");
  const restored = reload("#project/a/issues/123");
  assert.equal(restored.searchOpen, true);
  assert.equal(restored.query, "missing icon");
  restored.toggleSearch();
  assert.equal(reload("#project/a/issues").searchOpen, false);
  reload("#project/a/board").setQuery("new search");
  assert.equal(reload("#project/a/board").query, "new search");
  Object.defineProperty(globalThis, "sessionStorage", { value: storage() });
  assert.equal(reload("#project/a/board").query, "");
});

test("a restored search can still be cleared after all unplanned issues move to a sprint", () => {
  reload("#project/a/sprints").setQuery("icon");
  const restored = reload("#project/a/sprints");
  const unused = async () => { throw new Error("Unexpected sprint action"); };
  const html = renderToStaticMarkup(createElement(SprintsPage, {
    query: restored.query,
    onQueryChange: restored.setQuery,
    sprints: [{
      id: "s1", projectId: "a", name: "Sprint 1", state: "planned", goal: "",
      startAt: null, endAt: null, completedAt: null, externalId: null, deletedAt: null,
    }],
    issues: [], settings: undefined, loading: false,
    actions: { save: unused, start: unused, close: unused, remove: unused, burndown: unused },
    onOpen: unused, onOpenIssue: unused, onMoveIssue: unused, onNotice: unused,
  }));
  assert.match(html, /aria-label="Search issues in no sprint"/);
  assert.match(html, /value="icon"/);
  assert.match(html, /aria-label="Clear search"/);
});

test("opening a sprint saves the Issues filter and clears the unplanned search", () => {
  reload("#project/a/sprints").setQuery("unplanned");
  const sprints = reload("#project/a/sprints");
  assert.equal(sprints.query, "unplanned");
  sprints.showSprint("sprint-1");
  assert.equal(reload("#project/a/issues").filter.sprint, "sprint-1");
  assert.equal(reload("#project/a/board").filter.sprint, undefined);
  assert.equal(reload("#project/a/sprints").query, "");
});

test("only a manual sidebar toggle changes the desktop preference", () => {
  reload("#flow").toggleSidebar();
  assert.equal(reload("#project/a/board").collapsed, true);
  assert.equal(reload("#flow", "other").collapsed, false);
  reload("#project/a/issues").toggleSidebar();
  compact = true;
  assert.equal(reload("#flow").collapsed, true);
  assert.equal(reload("#flow").canToggleSidebar, false);
  compact = false;
  assert.equal(reload("#flow").collapsed, false);
});

test("older filters still load alongside malformed entries, and storage can be disabled", () => {
  localStorage.setItem("spectron:issue-filters:v1:me", JSON.stringify({
    a: { field: "type", values: ["bug"], deleted: false },
    flow: { field: "state", values: [], deleted: false, projectIds: [null] },
  }));
  assert.deepEqual(reload("#project/a/issues").filter.typeIds, ["bug"]);
  assert.deepEqual(reload("#flow").filter, reload("#flow", "other").filter);
  const blocked = { get() { throw new Error("blocked"); }, configurable: true };
  Object.defineProperties(globalThis, { localStorage: blocked, sessionStorage: blocked });
  const workspace = reload("#flow");
  assert.equal(workspace.collapsed, false);
  assert.equal(workspace.query, "");
  workspace.toggleSidebar();
  workspace.setFilter(workspace.filter);
  workspace.setQuery("test");
});
