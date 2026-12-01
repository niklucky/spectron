/** Rows rendered per step; the issue list grows as its end scrolls into view. */
export const taskListPageSize = 50;

/**
 * How much of an issue list is rendered.
 *
 * `key` names the list (view, project, search, filters); a new list starts again
 * at one page. `revealedId` marks the open issue whose row has already been
 * brought into the page, and `shownId` the open issue whose row the last render
 * showed.
 */
export type TaskListPaging = {
  key: string;
  limit: number;
  revealedId: string;
  shownId: string;
};

export const initialTaskListPaging = (key: string): TaskListPaging => ({
  key,
  limit: taskListPageSize,
  revealedId: "",
  shownId: "",
});

const pagesThrough = (index: number) => Math.ceil((index + 1) / taskListPageSize) * taskListPageSize;

/**
 * The paging for this render, or `previous` itself when nothing changed.
 * `selectedIndex` is the open issue's row in the list, or -1.
 *
 * - The window only grows until the list changes; then it starts again at one page.
 * - An issue opened by a link further down brings its row into the page once,
 *   when it first appears in the list.
 * - An issue that stays open while the list changes does not undo the reset.
 * - Closing the issue clears its mark, so reopening it reveals the row again.
 * - A live update that pushes the shown open row past the page keeps it on the page.
 */
export function nextTaskListPaging(
  previous: TaskListPaging,
  key: string,
  selectedId: string,
  selectedIndex: number,
): TaskListPaging {
  const sameList = previous.key === key;
  const found = selectedIndex >= 0;
  const kept = sameList && found && previous.shownId === selectedId;
  const reveal = found && (selectedId !== previous.revealedId || kept);
  const limit = Math.max(sameList ? previous.limit : taskListPageSize, reveal ? pagesThrough(selectedIndex) : 0);
  const revealedId = found || previous.revealedId === selectedId ? selectedId : "";
  const shownId = found && selectedIndex < limit ? selectedId : "";
  if (sameList && previous.limit === limit && previous.revealedId === revealedId && previous.shownId === shownId)
    return previous;
  return { key, limit, revealedId, shownId };
}

/** One more page of the same list. */
export const showMoreTaskListPaging = (paging: TaskListPaging): TaskListPaging => ({
  ...paging,
  limit: paging.limit + taskListPageSize,
});
