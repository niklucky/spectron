/**
 * Dates and rows of the Gantt view, kept free of React so they can be tested.
 *
 * An issue's start and finish are timestamps, but everywhere in Spectron they
 * are read as calendar days in UTC. A "day" here is the number of whole days
 * since 1970-01-01 UTC. The finish day is part of the bar: an issue from the
 * 1st to the 7th covers seven days.
 */

const dayMs = 86_400_000;

export type GanttIssue = {
  id: string;
  parentId: string | null;
  number: number;
  startAt?: string | null | undefined;
  finishAt?: string | null | undefined;
  deletedAt: string | null;
};

export const dayOf = (iso: string) => Math.floor(Date.parse(iso) / dayMs);
export const dayToISO = (day: number) => new Date(day * dayMs).toISOString();
export const dayToDate = (day: number) => new Date(day * dayMs);
/** The viewer's calendar day, as a UTC day number. */
export const localToday = (now = new Date()) =>
  Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / dayMs;
const utcDay = (year: number, month: number, date = 1) => Date.UTC(year, month, date) / dayMs;

/** What an issue shows on the timeline. A missing end draws as a one-day open bar at the other end. */
export type GanttBar = {
  start: number;
  end: number;
  hasStart: boolean;
  hasEnd: boolean;
};

export function barOf(issue: Pick<GanttIssue, "startAt" | "finishAt">): GanttBar | null {
  const start = issue.startAt ? dayOf(issue.startAt) : null;
  const end = issue.finishAt ? dayOf(issue.finishAt) : null;
  if (start === null && end === null) return null;
  const from = start ?? end!;
  // A finish before the start cannot be saved, but old or imported rows are still drawn.
  return { start: from, end: Math.max(from, end ?? start!), hasStart: start !== null, hasEnd: end !== null };
}

/** The bar a click on an empty lane creates: a week from the clicked day, start to due date. */
export const newBarDays = 7;
export const newBar = (day: number): GanttBar => ({ start: day, end: day + newBarDays - 1, hasStart: true, hasEnd: true });

export type GanttDragMode = "move" | "start" | "end";

/**
 * The bar after dragging it `delta` days. Moving keeps the length. An edge
 * stops at the other edge, so a bar is never shorter than a day; dragging the
 * missing edge of an open bar is what gives the issue that date.
 */
export function dragBar(bar: GanttBar, mode: GanttDragMode, delta: number): GanttBar {
  if (mode === "move") return { ...bar, start: bar.start + delta, end: bar.end + delta };
  if (mode === "start") {
    const start = Math.min(bar.start + delta, bar.end);
    return { ...bar, start, hasStart: bar.hasStart || start !== bar.start };
  }
  const end = Math.max(bar.end + delta, bar.start);
  return { ...bar, end, hasEnd: bar.hasEnd || end !== bar.end };
}

/**
 * A bar held by the pointer.
 *
 * A drag is pointer travel and nothing else: the days it moves the bar are the
 * pixels the pointer has travelled since the press, at the step the chart had
 * then. That is only the same as "the day now under the pointer" while the
 * chart stays exactly as it was at the press, so anything else that moves or
 * re-lays it (a scroll, a live update that changes the range, a new step, the
 * window or the open issue changing its width) lets the bar go: the caller
 * calls `cancelHold`, the bar returns and nothing is saved. What is saved is
 * always the preview on screen at the release.
 */
export type Hold = { x: number; dayWidth: number; moved: boolean; delta: number; cancelled: boolean };
/** A press that travels less than this many pixels is a click, not a drag. */
export const dragThreshold = 4;

export const startHold = (x: number, dayWidth: number): Hold => ({ x, dayWidth, moved: false, delta: 0, cancelled: false });

/** The pointer is at `x`. The days to preview, or null while the press is still a click or the bar was let go. */
export function moveHold(hold: Hold, x: number): number | null {
  if (hold.cancelled) return null;
  const travel = x - hold.x;
  if (!hold.moved && Math.abs(travel) < dragThreshold) return null;
  hold.moved = true;
  hold.delta = Math.round(travel / hold.dayWidth);
  return hold.delta;
}

export function cancelHold(hold: Hold) {
  hold.cancelled = true;
}

/**
 * The release: the days to move the bar by, or null when there is nothing to
 * save. `previewed` is the preview on screen (null when none has been drawn):
 * that is what is saved, even if the pointer moved on just before the release.
 */
export const dropHold = (hold: Hold, previewed: number | null): number | null => (hold.moved && !hold.cancelled ? previewed : null);

export const sameBar = (a: GanttBar | null, b: GanttBar | null) =>
  a === b || (!!a && !!b && a.start === b.start && a.end === b.end && a.hasStart === b.hasStart && a.hasEnd === b.hasEnd);

export type GanttDates = { startAt: string | null; finishAt: string | null };

/**
 * The dates to save for a bar. A date that keeps its day keeps its time of
 * day too, and a date moved by whole days moves by exactly that much, so times
 * set elsewhere (the issue form, Jira) survive a drag.
 */
export function barDates(issue: Pick<GanttIssue, "startAt" | "finishAt">, bar: GanttBar | null): GanttDates {
  if (!bar) return { startAt: null, finishAt: null };
  const shift = (iso: string | null | undefined, day: number) =>
    iso ? new Date(Date.parse(iso) + (day - dayOf(iso)) * dayMs).toISOString() : dayToISO(day);
  let startAt = bar.hasStart ? shift(issue.startAt, bar.start) : null;
  let finishAt = bar.hasEnd ? shift(issue.finishAt, bar.end) : null;
  // Same day, but the finish has an earlier time of day than the start. The
  // date that was dragged gives way, so the one left alone is never rewritten.
  if (startAt && finishAt && finishAt < startAt) {
    const startMoved = !issue.startAt || dayOf(issue.startAt) !== bar.start;
    const endMoved = !issue.finishAt || dayOf(issue.finishAt) !== bar.end;
    if (startMoved && !endMoved) startAt = finishAt;
    else finishAt = startAt;
  }
  return { startAt, finishAt };
}

/* ---------- tree ---------- */

export type GanttRow<T extends GanttIssue = GanttIssue> = {
  issue: T;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  /** False for a parent shown only to keep its matching children in place. */
  matched: boolean;
  /** First and last day covered by the issues under this one, whether or not they are shown. */
  span: { start: number; end: number } | null;
};

/**
 * Rows of the tree, top to bottom.
 *
 * `matching` is what search and filters left; `all` is every issue of the
 * project. A matching issue brings its parents along, so the tree keeps its
 * shape under a filter. Children of a collapsed row are left out. Siblings
 * keep their creation order: a row never jumps when its dates change.
 */
export function ganttRows<T extends GanttIssue>(matching: T[], all: T[], collapsed: ReadonlySet<string>): GanttRow<T>[] {
  const byId = new Map(all.map((issue) => [issue.id, issue]));
  for (const issue of matching) byId.set(issue.id, issue);
  const matched = new Set(matching.map((issue) => issue.id));
  // The parent a row hangs under: missing and deleted parents leave it at the top.
  // Matching rows may themselves be deleted (the "Only deleted" filter).
  const parentOf = (issue: T) => {
    const parent = issue.parentId ? byId.get(issue.parentId) : undefined;
    return parent && parent.id !== issue.id && (!parent.deletedAt || matched.has(parent.id)) ? parent : undefined;
  };

  const shown = new Map<string, T>();
  for (const issue of matching) {
    // `seen` guards against a parent loop in bad data.
    const seen = new Set<string>();
    for (let current: T | undefined = issue; current && !seen.has(current.id); current = parentOf(current)) {
      seen.add(current.id);
      shown.set(current.id, current);
    }
  }

  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const issue of shown.values()) {
    const parent = parentOf(issue);
    if (!parent) roots.push(issue);
    else {
      const list = children.get(parent.id);
      if (list) list.push(issue);
      else children.set(parent.id, [issue]);
    }
  }

  const spans = descendantSpans(all);
  const order = (a: T, b: T) => a.number - b.number || a.id.localeCompare(b.id);
  const rows: GanttRow<T>[] = [];
  const placed = new Set<string>();
  const place = (issue: T, depth: number, visible: boolean) => {
    if (placed.has(issue.id)) return;
    placed.add(issue.id);
    const kids = children.get(issue.id) ?? [];
    const expanded = !collapsed.has(issue.id);
    if (visible) rows.push({ issue, depth, hasChildren: kids.length > 0, expanded, matched: matched.has(issue.id), span: spans.get(issue.id) ?? null });
    for (const kid of [...kids].sort(order)) place(kid, depth + 1, visible && expanded);
  };
  for (const root of roots.sort(order)) place(root, 0, true);
  // Issues caught in a parent loop hang under no root; they still get a row.
  for (const issue of [...shown.values()].sort(order)) place(issue, 0, true);
  return rows;
}

/** For each parent, the days its descendants cover. Deleted issues don't count. */
export function descendantSpans(all: GanttIssue[]): Map<string, { start: number; end: number }> {
  const byId = new Map(all.map((issue) => [issue.id, issue]));
  const spans = new Map<string, { start: number; end: number }>();
  for (const issue of all) {
    if (issue.deletedAt) continue;
    const bar = barOf(issue);
    if (!bar) continue;
    const seen = new Set([issue.id]);
    for (let parent = issue.parentId ? byId.get(issue.parentId) : undefined; parent && !seen.has(parent.id); parent = parent.parentId ? byId.get(parent.parentId) : undefined) {
      seen.add(parent.id);
      const span = spans.get(parent.id);
      if (span) {
        span.start = Math.min(span.start, bar.start);
        span.end = Math.max(span.end, bar.end);
      } else spans.set(parent.id, { start: bar.start, end: bar.end });
    }
  }
  return spans;
}

/** Ids of every row that has children, for "collapse all". */
export const parentIds = (rows: GanttRow[]) => rows.filter((row) => row.hasChildren).map((row) => row.issue.id);

/* ---------- time scale ---------- */

export const ganttScales = ["week", "month", "quarter", "year"] as const;
export type GanttScale = (typeof ganttScales)[number];
export const isGanttScale = (value: unknown): value is GanttScale => ganttScales.includes(value as GanttScale);

type ScaleSpec = {
  /** Pixels per day. */
  dayWidth: number;
  /** Days kept before the first and after the last date on the chart. */
  before: number;
  after: number;
};
export const scaleSpecs: Record<GanttScale, ScaleSpec> = {
  week: { dayWidth: 36, before: 14, after: 60 },
  month: { dayWidth: 10, before: 30, after: 180 },
  quarter: { dayWidth: 4, before: 90, after: 365 },
  year: { dayWidth: 1.5, before: 180, after: 730 },
};

const mondayOf = (day: number) => day - ((dayToDate(day).getUTCDay() + 6) % 7);
const monthStart = (day: number) => {
  const date = dayToDate(day);
  return utcDay(date.getUTCFullYear(), date.getUTCMonth());
};
const quarterStart = (day: number) => {
  const date = dayToDate(day);
  return utcDay(date.getUTCFullYear(), Math.floor(date.getUTCMonth() / 3) * 3);
};
const yearStart = (day: number) => utcDay(dayToDate(day).getUTCFullYear(), 0);
const addMonths = (day: number, months: number) => {
  const date = dayToDate(day);
  return utcDay(date.getUTCFullYear(), date.getUTCMonth() + months);
};

/** `[start, end)` in days. */
export type GanttRange = { start: number; end: number };

/**
 * The days the chart covers: every bar and today, with room on both sides,
 * starting on a Monday. `minDays` keeps the chart at least as wide as the
 * window.
 */
export function ganttRange(bars: Iterable<{ start: number; end: number }>, scale: GanttScale, today: number, minDays = 0): GanttRange {
  let first = today;
  let last = today;
  for (const bar of bars) {
    first = Math.min(first, bar.start);
    last = Math.max(last, bar.end);
  }
  const spec = scaleSpecs[scale];
  const start = mondayOf(first - spec.before);
  return { start, end: Math.max(last + spec.after, start + Math.ceil(minDays)) + 1 };
}

/**
 * Where the chart scrolls to after its range or step changed, so the days in
 * view stay put. `leftDay` is the day (with its fraction) that was at the left
 * edge of the lanes, `lanes` their visible width. A new step keeps the middle
 * day in the middle; a moved range keeps the left day on the left.
 */
export function keptScroll(leftDay: number, previousDayWidth: number, start: number, dayWidth: number, lanes: number): number {
  if (previousDayWidth === dayWidth) return (leftDay - start) * dayWidth;
  const center = leftDay + lanes / 2 / previousDayWidth;
  return (center - start) * dayWidth - lanes / 2;
}

export type GanttCell = { start: number; end: number; label: string };
export type GanttHeader = {
  /** Upper row: the period that names the lower one. */
  groups: GanttCell[];
  /** Lower row: one cell per step. */
  cells: GanttCell[];
  /** Days that start a lower cell worth a grid line. */
  lines: number[];
};

const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const shortMonth = (day: number) => monthNames[dayToDate(day).getUTCMonth()]!.slice(0, 3);

type Unit = { floor: (day: number) => number; next: (start: number) => number };
const units = {
  day: { floor: (day) => day, next: (start) => start + 1 },
  week: { floor: mondayOf, next: (start) => start + 7 },
  month: { floor: monthStart, next: (start) => addMonths(start, 1) },
  quarter: { floor: quarterStart, next: (start) => addMonths(start, 3) },
  year: { floor: yearStart, next: (start) => addMonths(start, 12) },
} satisfies Record<string, Unit>;

/** The unit's periods that touch `window`. A period is cut by the range only, so its cell stays put as the chart scrolls. */
function cellsOf(unit: Unit, range: GanttRange, window: GanttRange, label: (start: number) => string): GanttCell[] {
  const cells: GanttCell[] = [];
  const to = Math.min(range.end, window.end);
  for (let start = unit.floor(Math.max(range.start, window.start)); start < to; start = unit.next(start))
    cells.push({ start: Math.max(start, range.start), end: Math.min(unit.next(start), range.end), label: label(start) });
  return cells;
}

const dateOfMonth = (day: number) => String(dayToDate(day).getUTCDate());
const monthYear = (day: number) => `${monthNames[dayToDate(day).getUTCMonth()]} ${dayToDate(day).getUTCFullYear()}`;
const quarterYear = (day: number) => `Q${Math.floor(dayToDate(day).getUTCMonth() / 3) + 1} ${dayToDate(day).getUTCFullYear()}`;
const yearLabel = (day: number) => String(dayToDate(day).getUTCFullYear());

/**
 * Header cells for the part of the chart in `window` (the whole range when
 * omitted): days under months, weeks under months, months under quarters,
 * months under years.
 */
export function ganttHeader(scale: GanttScale, range: GanttRange, window: GanttRange = range): GanttHeader {
  const row = (unit: Unit, label: (start: number) => string) => cellsOf(unit, range, window, label);
  if (scale === "week") {
    const cells = row(units.day, dateOfMonth);
    return { groups: row(units.month, monthYear), cells, lines: cells.map((cell) => cell.start).filter((day) => mondayOf(day) === day) };
  }
  if (scale === "month") {
    const cells = row(units.week, dateOfMonth);
    return { groups: row(units.month, monthYear), cells, lines: cells.map((cell) => cell.start) };
  }
  const cells = row(units.month, shortMonth);
  if (scale === "quarter") return { groups: row(units.quarter, quarterYear), cells, lines: cells.map((cell) => cell.start) };
  return { groups: row(units.year, yearLabel), cells, lines: cells.map((cell) => cell.start).filter((day) => quarterStart(day) === day) };
}

/** "Dec 1 – 7, 2026", "Nov 28 – Dec 4, 2026", "Dec 30, 2026 – Jan 5, 2027", or one day. */
export function formatDayRange(start: number, end: number): string {
  const a = dayToDate(start);
  const b = dayToDate(end);
  const md = (date: Date) => `${monthNames[date.getUTCMonth()]!.slice(0, 3)} ${date.getUTCDate()}`;
  if (start === end) return `${md(a)}, ${a.getUTCFullYear()}`;
  if (a.getUTCFullYear() !== b.getUTCFullYear()) return `${md(a)}, ${a.getUTCFullYear()} – ${md(b)}, ${b.getUTCFullYear()}`;
  if (a.getUTCMonth() !== b.getUTCMonth()) return `${md(a)} – ${md(b)}, ${b.getUTCFullYear()}`;
  return `${md(a)} – ${b.getUTCDate()}, ${b.getUTCFullYear()}`;
}

/** What a bar says about itself: its days and how long it is. */
export function barLabel(bar: GanttBar): string {
  if (!bar.hasEnd) return `Starts ${formatDayRange(bar.start, bar.start)}, no due date`;
  if (!bar.hasStart) return `Due ${formatDayRange(bar.end, bar.end)}, no start date`;
  const days = bar.end - bar.start + 1;
  return `${formatDayRange(bar.start, bar.end)} · ${days} ${days === 1 ? "day" : "days"}`;
}
