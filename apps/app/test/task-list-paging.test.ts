import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initialTaskListPaging,
  nextTaskListPaging,
  showMoreTaskListPaging,
  type TaskListPaging,
} from "../../../packages/frontend/src/components/feature/task/task-list-paging";

/** Renders until the paging settles, as the list does with setState during render. */
function settle(paging: TaskListPaging, key: string, selectedId = "", selectedIndex = -1): TaskListPaging {
  for (let renders = 0; renders < 5; renders++) {
    const next = nextTaskListPaging(paging, key, selectedId, selectedIndex);
    if (next === paging) return paging;
    paging = next;
  }
  assert.fail("paging did not settle");
}

test("a list starts at one page and grows one page at a time", () => {
  let paging = settle(initialTaskListPaging("all"), "all");
  assert.equal(paging.limit, 50);
  paging = settle(showMoreTaskListPaging(paging), "all");
  paging = settle(showMoreTaskListPaging(paging), "all");
  assert.equal(paging.limit, 150);
});

test("a changed list starts again at one page, and returning does not restore the old page", () => {
  let paging = initialTaskListPaging("all");
  for (let page = 0; page < 3; page++) paging = settle(showMoreTaskListPaging(paging), "all");
  assert.equal(paging.limit, 200);
  paging = settle(paging, "search:MOS-12");
  assert.equal(paging.limit, 50);
  paging = settle(paging, "all");
  assert.equal(paging.limit, 50);
});

test("a deep link reveals its row once the issues arrive", () => {
  // The list renders empty while issues load, then with the issue at row 900.
  let paging = settle(initialTaskListPaging("all"), "all", "mos-5", -1);
  assert.equal(paging.limit, 50);
  paging = settle(paging, "all", "mos-5", 899);
  assert.equal(paging.limit, 900);
});

test("pages revealed by the open issue stay while another issue is opened", () => {
  let paging = settle(initialTaskListPaging("all"), "all", "mos-1", 928);
  assert.equal(paging.limit, 950);
  paging = settle(paging, "all", "mos-54", 875);
  assert.equal(paging.limit, 950);
});

test("an issue that stays open while a search clears does not undo the reset", () => {
  // Opened from search results, then the search is cleared; the issue is row 700 of all issues.
  let paging = settle(initialTaskListPaging("search:MOS-229"), "search:MOS-229", "mos-229", 0);
  paging = settle(paging, "all", "mos-229", 699);
  assert.equal(paging.limit, 50);
});

test("closing and reopening an issue reveals its row again", () => {
  let paging = settle(initialTaskListPaging("search:MOS-229"), "search:MOS-229", "mos-229", 0);
  paging = settle(paging, "all", "mos-229", 699); // Back: the search clears first…
  paging = settle(paging, "all", "", -1); // …then the issue closes.
  paging = settle(paging, "all", "mos-229", 699); // Forward reopens it.
  assert.equal(paging.limit, 700);
});

test("an open issue hidden by a filter keeps its mark", () => {
  let paging = settle(initialTaskListPaging("all"), "all", "mos-300", 299);
  paging = settle(paging, "done", "mos-300", -1);
  paging = settle(paging, "all", "mos-300", 299);
  assert.equal(paging.limit, 50);
});

test("a live update that pushes the open row past the page keeps it on the page", () => {
  let paging = settle(initialTaskListPaging("all"), "all", "mos-880", 49);
  assert.equal(paging.limit, 50);
  paging = settle(paging, "all", "mos-880", 50); // A newer issue arrived above it.
  assert.equal(paging.limit, 100);
});

test("an open row that was off the page is not pulled in by a live update", () => {
  let paging = settle(initialTaskListPaging("search:MOS-229"), "search:MOS-229", "mos-229", 0);
  paging = settle(paging, "all", "mos-229", 699);
  paging = settle(paging, "all", "mos-229", 700);
  assert.equal(paging.limit, 50);
});

test("an unchanged render keeps the same paging object", () => {
  const paging = settle(initialTaskListPaging("all"), "all", "mos-5", 10);
  assert.equal(nextTaskListPaging(paging, "all", "mos-5", 10), paging);
});
