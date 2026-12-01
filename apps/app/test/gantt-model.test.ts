import assert from "node:assert/strict";
import { test } from "node:test";
import {
  barDates,
  barLabel,
  barOf,
  dayOf,
  dragBar,
  dragDays,
  formatDayRange,
  ganttHeader,
  ganttRange,
  ganttRows,
  keptScroll,
  localToday,
  newBar,
  parentIds,
  sameBar,
  scaleSpecs,
  settleDrag,
  startDrag,
  type GanttIssue,
} from "../../../packages/frontend/src/components/feature/gantt/gantt-model";

const day = (date: string) => dayOf(`${date}T00:00:00.000Z`);
const iso = (date: string, time = "00:00:00.000") => `${date}T${time}Z`;
let nextNumber = 1;
function issue(id: string, fields: Partial<GanttIssue> = {}): GanttIssue {
  return { id, parentId: null, number: nextNumber++, deletedAt: null, ...fields };
}
const ids = (rows: { issue: GanttIssue }[]) => rows.map((row) => row.issue.id);

test("a bar covers its start and finish days, read in UTC", () => {
  const bar = barOf({ startAt: iso("2026-12-01"), finishAt: iso("2026-12-07", "23:30:00.000") });
  assert.deepEqual(bar, { start: day("2026-12-01"), end: day("2026-12-07"), hasStart: true, hasEnd: true });
  assert.equal(barLabel(bar!), "Dec 1 – 7, 2026 · 7 days");
});

test("an issue with one date is an open one-day bar, and one without dates has no bar", () => {
  assert.equal(barOf({ startAt: null, finishAt: null }), null);
  assert.equal(barOf({}), null);
  const due = barOf({ finishAt: iso("2026-12-07") })!;
  assert.deepEqual(due, { start: day("2026-12-07"), end: day("2026-12-07"), hasStart: false, hasEnd: true });
  assert.equal(barLabel(due), "Due Dec 7, 2026, no start date");
  const started = barOf({ startAt: iso("2026-12-01") })!;
  assert.deepEqual(started, { start: day("2026-12-01"), end: day("2026-12-01"), hasStart: true, hasEnd: false });
  assert.equal(barLabel(started), "Starts Dec 1, 2026, no due date");
});

test("a finish before the start still draws, as one day", () => {
  const bar = barOf({ startAt: iso("2026-12-10"), finishAt: iso("2026-12-01") })!;
  assert.equal(bar.start, day("2026-12-10"));
  assert.equal(bar.end, day("2026-12-10"));
});

test("a click gives the issue a week: the clicked day to the due date six days on", () => {
  const bar = newBar(day("2026-12-01"));
  assert.deepEqual(barDates({}, bar), { startAt: iso("2026-12-01"), finishAt: iso("2026-12-07") });
  assert.equal(barLabel(bar), "Dec 1 – 7, 2026 · 7 days");
});

test("moving keeps the length; an edge stops at the other edge", () => {
  const bar = newBar(day("2026-12-01"));
  assert.deepEqual(dragBar(bar, "move", 3), { ...bar, start: day("2026-12-04"), end: day("2026-12-10") });
  assert.deepEqual(dragBar(bar, "move", -40), { ...bar, start: day("2026-10-22"), end: day("2026-10-28") });
  assert.equal(dragBar(bar, "start", -2).start, day("2026-11-29"));
  assert.equal(dragBar(bar, "start", 30).start, bar.end, "the start cannot pass the due date");
  assert.equal(dragBar(bar, "end", 5).end, day("2026-12-12"));
  assert.equal(dragBar(bar, "end", -30).end, bar.start, "the due date cannot pass the start");
});

test("dragging the missing edge of an open bar sets that date", () => {
  const due = barOf({ finishAt: iso("2026-12-07") })!;
  assert.equal(sameBar(dragBar(due, "start", 0), due), true, "a press without a move changes nothing");
  const planned = dragBar(due, "start", -4);
  assert.deepEqual(planned, { start: day("2026-12-03"), end: day("2026-12-07"), hasStart: true, hasEnd: true });
  assert.deepEqual(barDates({ finishAt: iso("2026-12-07") }, planned), { startAt: iso("2026-12-03"), finishAt: iso("2026-12-07") });

  const started = barOf({ startAt: iso("2026-12-01") })!;
  assert.deepEqual(barDates({ startAt: iso("2026-12-01") }, dragBar(started, "end", 2)), { startAt: iso("2026-12-01"), finishAt: iso("2026-12-03") });
  // Moving an open bar moves the date it has and does not invent the other one.
  assert.deepEqual(barDates({ startAt: iso("2026-12-01") }, dragBar(started, "move", 1)), { startAt: iso("2026-12-02"), finishAt: null });
});

test("saved dates keep their time of day through a drag", () => {
  const stored = { startAt: iso("2026-12-01", "09:00:00.000"), finishAt: iso("2026-12-07", "18:30:00.000") };
  const bar = barOf(stored)!;
  assert.deepEqual(barDates(stored, dragBar(bar, "move", 2)), { startAt: iso("2026-12-03", "09:00:00.000"), finishAt: iso("2026-12-09", "18:30:00.000") });
  // Only the dragged edge changes.
  assert.deepEqual(barDates(stored, dragBar(bar, "end", -1)), { startAt: stored.startAt, finishAt: iso("2026-12-06", "18:30:00.000") });
});

test("a bar shrunk to one day never saves a finish before its start", () => {
  const stored = { startAt: iso("2026-12-01", "15:00:00.000"), finishAt: iso("2026-12-07", "09:00:00.000") };
  const dates = barDates(stored, dragBar(barOf(stored)!, "end", -6));
  assert.equal(dates.startAt, stored.startAt);
  assert.equal(dates.finishAt, stored.startAt);
});

test("a start dragged onto the due day gives way to the finish, which is left alone", () => {
  const stored = { startAt: iso("2026-12-01", "17:00:00.000"), finishAt: iso("2026-12-02", "09:00:00.000") };
  const dates = barDates(stored, dragBar(barOf(stored)!, "start", 1));
  assert.equal(dates.finishAt, stored.finishAt, "the finish was not dragged");
  assert.equal(dates.startAt, stored.finishAt);
  // A new start set on the due day of a due-only issue does the same.
  const due = { finishAt: iso("2026-12-07", "09:00:00.000") };
  const moved = barDates({ ...due, startAt: iso("2026-12-05", "17:00:00.000") }, { start: day("2026-12-07"), end: day("2026-12-07"), hasStart: true, hasEnd: true });
  assert.deepEqual(moved, { startAt: due.finishAt, finishAt: due.finishAt });
});

test("a move never reorders the two dates", () => {
  const stored = { startAt: iso("2026-12-01", "17:00:00.000"), finishAt: iso("2026-12-01", "18:00:00.000") };
  assert.deepEqual(barDates(stored, dragBar(barOf(stored)!, "move", 5)), { startAt: iso("2026-12-06", "17:00:00.000"), finishAt: iso("2026-12-06", "18:00:00.000") });
});

test("the days in view stay put when the step or the range changes", () => {
  // Week step (36px a day), 1000px of lanes, left edge at day 1300 of a chart starting at day 0.
  const center = 1300 + 500 / 36;
  const year = keptScroll(1300, 36, 0, 1.5, 1000);
  assert.ok(Math.abs((year + 500) / 1.5 - center) < 1e-9, "the middle day stays in the middle");
  // Back again lands where it started.
  assert.ok(Math.abs(keptScroll(year / 1.5, 1.5, 0, 36, 1000) - 1300 * 36) < 1e-6);
  // The range grows 70 days to the left: the same day stays at the left edge.
  assert.equal(keptScroll(1300, 36, -70, 36, 1000), 1370 * 36);
  // The range now starts after the day that was in view: the browser clamps the negative value to the start.
  assert.ok(keptScroll(1300, 36, 1400, 36, 1000) < 0);
});

test("a drag is the days between the press and the pointer, scrolling included", () => {
  // Week step: 36px a day. The lane's left edge is at x=300 on screen and shows day 1000.
  const lane = { laneLeft: 300, rangeStart: 1000, dayWidth: 36 };
  const track = startDrag(500, lane);
  assert.ok(Math.abs(dragDays(track, lane, 505) * 36 - 5) < 1e-9, "5px of travel");
  assert.equal(Math.round(dragDays(track, lane, 536)), 1);
  // The chart scrolls a week to the left under a still pointer: the bar goes with the pointer.
  const scrolled = { ...lane, laneLeft: 300 - 7 * 36 };
  assert.equal(Math.round(dragDays(track, scrolled)), 8);
  // The release reads the pointer once more.
  assert.equal(Math.round(dragDays(track, scrolled, 536 - 36)), 7);
});

test("a chart laid out again under a held bar does not drag it", () => {
  const lane = { laneLeft: 300, rangeStart: 1000, dayWidth: 36 };
  const px = (days: number) => Math.round(days * 36 * 1e6) / 1e6;

  // The range grows a week to the left and the scroll makes up for it: the same day stays under the pointer.
  const grown = startDrag(500, lane);
  dragDays(grown, lane, 536);
  const kept = { laneLeft: 300 - 7 * 36, rangeStart: 993, dayWidth: 36 };
  assert.equal(px(settleDrag(grown, kept)), 0);
  assert.equal(Math.round(dragDays(grown, kept, 572)), 2);

  // The range loses its first week and the scroll, already at the start, cannot make up for it:
  // every day jumps a week on screen. That is reported, and is not a drag.
  const shrunk = startDrag(500, lane);
  const clamped = { laneLeft: 300, rangeStart: 1007, dayWidth: 36 };
  assert.equal(px(settleDrag(shrunk, clamped)), 7 * 36);
  assert.equal(px(dragDays(shrunk, clamped)), 0, "held still: nothing dragged");
  assert.equal(px(dragDays(shrunk, clamped, 505)), 5);

  // The range loses days at its far end and the scroll is clamped back 108px: the lanes move right under the pointer.
  const tail = startDrag(500, lane);
  dragDays(tail, lane, 536);
  const pulled = { ...lane, laneLeft: 300 + 108 };
  assert.equal(px(settleDrag(tail, pulled)), -108);
  assert.equal(Math.round(dragDays(tail, pulled)), 1, "the day dragged before stays, no more");
  // A real scroll after that counts in full.
  assert.equal(Math.round(dragDays(tail, { ...pulled, laneLeft: pulled.laneLeft - 7 * 36 })), 8);

  // A change of step keeps the days dragged so far and counts on in the new step.
  const zoomed = startDrag(500, lane);
  dragDays(zoomed, lane, 572);
  const month = { laneLeft: 120, rangeStart: 1000, dayWidth: 10 };
  settleDrag(zoomed, month);
  assert.equal(Math.round(dragDays(zoomed, month)), 2);
  assert.equal(Math.round(dragDays(zoomed, month, 602)), 5);
});

test("clearing a bar clears both dates", () => {
  assert.deepEqual(barDates({ startAt: iso("2026-12-01"), finishAt: iso("2026-12-07") }, null), { startAt: null, finishAt: null });
});

test("rows follow the parents, children in creation order under each", () => {
  const epic = issue("epic");
  const other = issue("other");
  const b = issue("b", { parentId: "epic" });
  const a = issue("a", { parentId: "epic" });
  const deep = issue("deep", { parentId: "b" });
  const all = [deep, a, other, b, epic];
  const rows = ganttRows(all, all, new Set());
  assert.deepEqual(ids(rows), ["epic", "b", "deep", "a", "other"]);
  assert.deepEqual(rows.map((row) => row.depth), [0, 1, 2, 1, 0]);
  assert.deepEqual(rows.map((row) => row.hasChildren), [true, true, false, false, false]);
  assert.deepEqual(parentIds(rows), ["epic", "b"]);
});

test("a collapsed row hides everything under it", () => {
  const all = [issue("epic"), issue("child", { parentId: "epic" }), issue("grandchild", { parentId: "child" }), issue("other")];
  const rows = ganttRows(all, all, new Set(["epic"]));
  assert.deepEqual(ids(rows), ["epic", "other"]);
  assert.equal(rows[0]!.hasChildren, true);
  assert.equal(rows[0]!.expanded, false);
  // Collapsing the child alone keeps it under its parent.
  assert.deepEqual(ids(ganttRows(all, all, new Set(["child"]))), ["epic", "child", "other"]);
});

test("a row never moves when its dates change", () => {
  const first = issue("first");
  const second = issue("second");
  const before = ganttRows([first, second], [first, second], new Set());
  const dated = { ...second, startAt: iso("2020-01-01"), finishAt: iso("2020-01-07") };
  assert.deepEqual(ids(ganttRows([first, dated], [first, dated], new Set())), ids(before));
});

test("a filter keeps the parents of what matches, marked as context", () => {
  const epic = issue("epic");
  const done = issue("done", { parentId: "epic" });
  const open = issue("open", { parentId: "epic" });
  const unrelated = issue("unrelated");
  const rows = ganttRows([open], [epic, done, open, unrelated], new Set());
  assert.deepEqual(ids(rows), ["epic", "open"]);
  assert.deepEqual(rows.map((row) => row.matched), [false, true]);
});

test("a deleted or missing parent leaves its children at the top", () => {
  const gone = issue("gone", { deletedAt: iso("2026-11-01") });
  const orphan = issue("orphan", { parentId: "gone" });
  const stray = issue("stray", { parentId: "not-loaded" });
  const rows = ganttRows([orphan, stray], [gone, orphan, stray], new Set());
  assert.deepEqual(ids(rows), ["orphan", "stray"]);
  assert.deepEqual(rows.map((row) => row.depth), [0, 0]);
  // With "Only deleted" the deleted parent is itself a match and keeps its place.
  const deletedChild = { ...orphan, deletedAt: iso("2026-11-02") };
  assert.deepEqual(ids(ganttRows([gone, deletedChild], [], new Set())), ["gone", "orphan"]);
});

test("a parent loop in bad data still gets its rows, once each", () => {
  const a = issue("a", { parentId: "b" });
  const b = issue("b", { parentId: "a" });
  const rows = ganttRows([a, b], [a, b], new Set());
  assert.deepEqual(ids(rows).sort(), ["a", "b"]);
});

test("a parent shows the days its descendants cover, shown or not", () => {
  const epic = issue("epic");
  const story = issue("story", { parentId: "epic", startAt: iso("2026-12-01"), finishAt: iso("2026-12-05") });
  const task = issue("task", { parentId: "story", startAt: iso("2026-12-10"), finishAt: iso("2026-12-20") });
  const due = issue("due", { parentId: "epic", finishAt: iso("2026-11-20") });
  const deleted = issue("deleted", { parentId: "epic", startAt: iso("2020-01-01"), finishAt: iso("2030-01-01"), deletedAt: iso("2026-11-01") });
  const all = [epic, story, task, due, deleted];
  const rows = ganttRows([epic], all, new Set(["epic"]));
  assert.deepEqual(rows[0]!.span, { start: day("2026-11-20"), end: day("2026-12-20") });
  const tree = ganttRows(all.filter((item) => !item.deletedAt), all, new Set());
  assert.deepEqual(tree.find((row) => row.issue.id === "story")!.span, { start: day("2026-12-10"), end: day("2026-12-20") });
  assert.equal(tree.find((row) => row.issue.id === "task")!.span, null);
});

test("the chart covers every bar and today, starts on a Monday and fills the window", () => {
  const today = day("2026-12-01");
  const empty = ganttRange([], "month", today);
  assert.equal(new Date(empty.start * 86_400_000).getUTCDay(), 1);
  assert.ok(empty.start <= today - scaleSpecs.month.before);
  assert.ok(empty.end > today + scaleSpecs.month.after);

  const wide = ganttRange([{ start: day("2023-04-03"), end: day("2023-04-07") }, { start: day("2027-06-01"), end: day("2027-08-01") }], "week", today);
  assert.ok(wide.start <= day("2023-04-03") - scaleSpecs.week.before);
  assert.ok(wide.end > day("2027-08-01") + scaleSpecs.week.after);

  const filled = ganttRange([], "year", today, 5000);
  assert.ok(filled.end - filled.start >= 5000);
  assert.equal(filled.start, ganttRange([], "year", today).start, "a wider window never moves the start");
});

test("week step: days under months, a line at every Monday", () => {
  const range = { start: day("2026-11-30"), end: day("2026-12-14") };
  const header = ganttHeader("week", range);
  assert.deepEqual(header.groups, [
    { start: day("2026-11-30"), end: day("2026-12-01"), label: "November 2026" },
    { start: day("2026-12-01"), end: day("2026-12-14"), label: "December 2026" },
  ]);
  assert.equal(header.cells.length, 14);
  assert.deepEqual(header.cells.slice(0, 3).map((cell) => cell.label), ["30", "1", "2"]);
  assert.deepEqual(header.lines, [day("2026-11-30"), day("2026-12-07")]);
});

test("month step: weeks under months", () => {
  const header = ganttHeader("month", { start: day("2026-11-30"), end: day("2027-01-11") });
  assert.deepEqual(header.groups.map((cell) => cell.label), ["November 2026", "December 2026", "January 2027"]);
  assert.deepEqual(header.cells.map((cell) => cell.label), ["30", "7", "14", "21", "28", "4"]);
  assert.ok(header.cells.every((cell) => cell.end - cell.start === 7));
});

test("quarter and year steps: months under quarters and under years", () => {
  const range = { start: day("2026-11-30"), end: day("2027-05-01") };
  const quarter = ganttHeader("quarter", range);
  assert.deepEqual(quarter.groups.map((cell) => cell.label), ["Q4 2026", "Q1 2027", "Q2 2027"]);
  assert.deepEqual(quarter.cells.map((cell) => cell.label), ["Nov", "Dec", "Jan", "Feb", "Mar", "Apr"]);
  assert.equal(quarter.cells[0]!.start, range.start, "the first month is cut at the start of the chart");
  assert.equal(quarter.cells[1]!.start, day("2026-12-01"));

  const year = ganttHeader("year", range);
  assert.deepEqual(year.groups.map((cell) => cell.label), ["2026", "2027"]);
  assert.deepEqual(year.lines, [day("2027-01-01"), day("2027-04-01")], "a line at every quarter");
});

test("a windowed header is the same cells, only fewer", () => {
  const range = { start: day("2026-01-05"), end: day("2027-01-04") };
  for (const scale of ["week", "month", "quarter", "year"] as const) {
    const whole = ganttHeader(scale, range);
    const part = ganttHeader(scale, range, { start: day("2026-06-10"), end: day("2026-07-20") });
    assert.ok(part.cells.length > 0 && part.cells.length < whole.cells.length, scale);
    for (const cell of [...part.cells, ...part.groups]) {
      const row = part.cells.includes(cell) ? whole.cells : whole.groups;
      assert.deepEqual(row.find((other) => other.start === cell.start), cell, scale);
    }
    // Every day of the window is under a cell.
    assert.ok(part.cells[0]!.start <= day("2026-06-10") && part.cells.at(-1)!.end >= day("2026-07-20"), scale);
  }
});

test("day ranges read without repeating the month or the year", () => {
  assert.equal(formatDayRange(day("2026-12-01"), day("2026-12-01")), "Dec 1, 2026");
  assert.equal(formatDayRange(day("2026-12-01"), day("2026-12-07")), "Dec 1 – 7, 2026");
  assert.equal(formatDayRange(day("2026-11-28"), day("2026-12-04")), "Nov 28 – Dec 4, 2026");
  assert.equal(formatDayRange(day("2026-12-30"), day("2027-01-05")), "Dec 30, 2026 – Jan 5, 2027");
});

test("today is the viewer's calendar day", () => {
  // 23:30 on Dec 1 local time is Dec 1, whatever the UTC date is by then.
  assert.equal(localToday(new Date(2026, 11, 1, 23, 30)), day("2026-12-01"));
  assert.equal(localToday(new Date(2026, 11, 1, 0, 10)), day("2026-12-01"));
});
