import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { IssueSettings, IssueState, IssueSummary } from "@spectron/shared";
import { Button, IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { PageToolbar } from "../../ui/page-shell";
import { PeekFrame } from "../../ui/peek";
import { Segmented } from "../../ui/segmented";
import { StatusDot, statusColor } from "../../ui/status";
import { cn } from "../../ui/cn";
import { QuickSearch } from "../task/quick-search";
import { TaskFiltersSelect, type TaskFilters } from "../task/task-filters";
import type { Project } from "../task/types";
import {
  barDates,
  barLabel,
  barOf,
  dayToDate,
  cancelHold,
  dragBar,
  dropHold,
  ganttHeader,
  ganttRange,
  ganttRows,
  ganttScales,
  isGanttScale,
  keptScroll,
  localToday,
  moveHold,
  newBar,
  parentIds,
  sameBar,
  scaleSpecs,
  startHold,
  type GanttBar,
  type GanttDates,
  type GanttDragMode,
  type GanttRow,
  type GanttScale,
  type Hold,
} from "./gantt-model";

const rowHeight = 34;
const headerHeight = 52;
/** Rows and pixels rendered beyond the visible part, and the step in which that part is tracked. */
const rowStep = 8;
const columnStep = 320;
/** Width a row keeps for its expand control, status dot and title, however deep it is. */
const titleRoom = 100;
/** Lanes narrower than this beside the open issue count as covered. */
const minLanes = 48;

const noRows: ReadonlySet<string> = new Set();

const scaleKey = "spectron:gantt-scale:v1";
const collapsedKey = (projectId: string) => `spectron:gantt-collapsed:v1:${projectId}`;
function stored<T>(key: string, read: (value: unknown) => T | undefined, fallback: T): T {
  try {
    return read(JSON.parse(localStorage.getItem(key) ?? "null")) ?? fallback;
  } catch {
    return fallback;
  }
}
function store(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage may be disabled. */
  }
}

export type IssueGanttProps = {
  project: Project;
  /** The project's issues after search and filters. */
  tasks: IssueSummary[];
  /** Every issue of the project that is not deleted: parents the filters left out come from here. */
  issues: IssueSummary[];
  settings: IssueSettings | undefined;
  loading?: boolean | undefined;
  error?: string | undefined;
  onRetry?: (() => void) | undefined;
  selectedId: string;
  /** Quick search: narrows the rows as it is typed. */
  query: string;
  filter: TaskFilters;
  /** The filters Reset returns to. */
  filterDefaults?: TaskFilters | undefined;
  onQueryChange: (query: string) => void;
  onFilterChange: (filter: TaskFilters) => void;
  onClearFilters: () => void;
  onOpen: (id: string) => void;
  /** Rejects when the dates could not be saved; the bar then returns to where it was. */
  onSchedule: (issue: IssueSummary, dates: GanttDates) => Promise<void>;
  onError?: ((message: string) => void) | undefined;
  /** The open issue, shown over the right side of the chart. */
  peek?: ReactNode;
  onClosePeek?: (() => void) | undefined;
  /** The current day as a day number; the viewer's calendar day when left out. */
  today?: number | undefined;
};

type View = { top: number; left: number; width: number; height: number; pane: number };

/**
 * Gantt view of one project: the issues as a tree by parent on the left, their
 * dates as bars on a timeline on the right. A click on an empty lane gives the
 * issue a week; bars are moved and resized by dragging.
 */
export function IssueGantt({
  project,
  tasks,
  issues,
  settings,
  loading = false,
  error = "",
  onRetry,
  selectedId,
  query,
  filter,
  filterDefaults,
  onQueryChange,
  onFilterChange,
  onClearFilters,
  onOpen,
  onSchedule,
  onError,
  peek,
  onClosePeek,
  today: todayProp,
}: IssueGanttProps) {
  // How much of the chart's right side an issue docked to the side covers; 0 when it floats.
  const [cover, setCover] = useState(0);
  const [scale, setScale] = useState<GanttScale>(() => stored(scaleKey, (value) => (isGanttScale(value) ? value : undefined), "month"));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(stored(collapsedKey(project.id), (value) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined), [])),
  );
  useEffect(() => store(scaleKey, scale), [scale]);
  useEffect(() => store(collapsedKey(project.id), [...collapsed]), [collapsed, project.id]);

  const [clock, setClock] = useState(() => localToday());
  useEffect(() => {
    // The today line moves on at midnight, or when the window is next looked at.
    const refresh = () => setClock(localToday());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const today = todayProp ?? clock;

  // Every search starts with every parent open, so a collapsed parent never hides a result.
  // Rows collapsed while searching last until the query changes in any way; the saved ones return when it is cleared.
  const [searchFolded, setSearchFolded] = useState<ReadonlySet<string>>(noRows);
  const [foldedFor, setFoldedFor] = useState(query);
  if (foldedFor !== query) {
    setFoldedFor(query);
    setSearchFolded(noRows);
  }
  const searching = !!query;
  const folded = searching ? (foldedFor === query ? searchFolded : noRows) : collapsed;
  const setFolded = searching ? setSearchFolded : setCollapsed;
  const rows = useMemo(() => ganttRows(tasks, issues, folded), [tasks, issues, folded]);
  const parents = useMemo(() => parentIds(rows), [rows]);
  const states = useMemo(() => new Map((settings?.states ?? []).map((state) => [state.id, state])), [settings?.states]);

  // Bars move at once; the saved issue replaces the override when it arrives.
  const [pending, setPending] = useState<Record<string, GanttBar | null>>({});
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const schedule = useRef(onSchedule);
  schedule.current = onSchedule;
  const fail = useRef(onError);
  fail.current = onError;
  const commit = useCallback((issue: IssueSummary, bar: GanttBar | null) => {
    // An issue waits for its last change to be saved before it can change again.
    if (issue.deletedAt || issue.id in pendingRef.current || sameBar(barOf(issue), bar)) return;
    setPending((previous) => ({ ...previous, [issue.id]: bar }));
    schedule
      .current(issue, barDates(issue, bar))
      .catch((cause: unknown) => fail.current?.(cause instanceof Error ? cause.message : "Could not save the dates."))
      .finally(() =>
        setPending((previous) => {
          const { [issue.id]: _done, ...rest } = previous;
          return rest;
        }),
      );
  }, []);

  const scroller = useRef<HTMLDivElement>(null);
  const corner = useRef<HTMLDivElement>(null);
  /** The range and step the chart was last laid out with, and the day at the left edge of its lanes. */
  const anchor = useRef<{ start: number; dayWidth: number } | null>(null);
  const leftDay = useRef(0);
  const [view, setView] = useState<View>({ top: 0, left: 0, width: 0, height: 0, pane: 0 });
  const hasChart = !error && rows.length > 0;
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const next: View = {
        top: Math.floor(element.scrollTop / (rowHeight * rowStep)),
        left: Math.floor(element.scrollLeft / columnStep),
        width: element.clientWidth,
        height: element.clientHeight,
        pane: corner.current?.offsetWidth ?? 0,
      };
      setView((previous) =>
        previous.top === next.top && previous.left === next.left && previous.width === next.width && previous.height === next.height && previous.pane === next.pane
          ? previous
          : next,
      );
    };
    const request = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // Where the chart was last scrolled to, as a day: read here, while the canvas still has the size it was scrolled at.
    const scrolled = () => {
      if (anchor.current) leftDay.current = anchor.current.start + element.scrollLeft / anchor.current.dayWidth;
      request();
    };
    measure();
    element.addEventListener("scroll", scrolled, { passive: true });
    const observer = new ResizeObserver(request);
    observer.observe(element);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      element.removeEventListener("scroll", scrolled);
      observer.disconnect();
    };
  }, [hasChart]);

  const { dayWidth } = scaleSpecs[scale];
  const range = useMemo(() => {
    const bars = rows.flatMap((row) => [barOf(row.issue), row.span].filter((bar) => !!bar));
    return ganttRange(bars, scale, today, Math.max(0, view.width - view.pane) / dayWidth);
  }, [rows, scale, today, view.width, view.pane, dayWidth]);
  const width = (range.end - range.start) * dayWidth;

  // Keep the same days in view when the range moves or the step changes. The
  // browser has already clamped scrollLeft to the new canvas by now, so the
  // day comes from the last scroll, not from the element.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) {
      anchor.current = null;
      return;
    }
    const lanes = element.clientWidth - (corner.current?.offsetWidth ?? 0);
    const previous = anchor.current;
    if (!previous) element.scrollLeft = (today - range.start) * dayWidth - lanes * 0.25;
    else if (previous.dayWidth !== dayWidth || previous.start !== range.start)
      element.scrollLeft = keptScroll(leftDay.current, previous.dayWidth, range.start, dayWidth, lanes);
    anchor.current = { start: range.start, dayWidth };
    leftDay.current = range.start + element.scrollLeft / dayWidth;
    // `today` only places the first view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range.start, dayWidth, hasChart]);

  const showToday = () => {
    const element = scroller.current;
    if (!element) return;
    const lanes = element.clientWidth - (corner.current?.offsetWidth ?? 0);
    element.scrollTo({ left: (today - range.start) * dayWidth - lanes * 0.25, behavior: "smooth" });
  };

  // Only the rows and days near the window are rendered.
  const firstRow = Math.max(0, (view.top - 1) * rowStep);
  const lastRow = Math.min(rows.length, (view.top + 2) * rowStep + Math.ceil(view.height / rowHeight));
  const visible = useMemo(() => {
    const from = (view.left - 1) * columnStep;
    return { start: range.start + Math.floor(from / dayWidth), end: range.start + Math.ceil((from + view.width + 3 * columnStep) / dayWidth) };
  }, [view.left, view.width, range.start, dayWidth]);
  const header = useMemo(() => ganttHeader(scale, range, visible), [scale, range, visible]);
  const x = (day: number) => (day - range.start) * dayWidth;

  const toggle = useCallback(
    (id: string) => {
      setFolded((previous) => {
        const next = new Set(previous);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    },
    [setFolded],
  );
  const allCollapsed = parents.length > 0 && parents.every((id) => folded.has(id));
  const open = useRef(onOpen);
  open.current = onOpen;
  const openIssue = useCallback((id: string) => open.current(id), []);

  // A focused row can leave the chart (its dates cleared under a date filter, a
  // live update, scrolling far away). Focus then stays in the chart instead of
  // falling back to the page.
  const focused = useRef<Element | null>(null);
  /** What stands in for the chart when there is nothing to show. */
  const message = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const last = focused.current;
    if (!last || last.isConnected) return;
    focused.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    // The last row may take the whole chart with it; the message that replaces it, or its action, is next.
    const next = scroller.current ?? message.current?.querySelector("button") ?? message.current;
    next?.focus({ preventScroll: true });
  });
  // A bar or row reached with the keyboard is brought out from under the issue
  // column, the header and the open issue, which all sit over the scrolled chart.
  const reveal = (target: Element) => {
    const element = scroller.current;
    const row = target.closest("[data-gantt-row]");
    if (!element || !row || !target.matches(":focus-visible")) return;
    const frame = element.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const top = frame.top + headerHeight;
    if (box.top < top) element.scrollTop -= top - box.top;
    if (!target.matches("[data-gantt-bar]")) return;
    const margin = 12;
    const left = frame.left + (corner.current?.offsetWidth ?? 0) + margin;
    const right = frame.left + element.clientWidth - Math.min(cover, element.clientWidth) - margin;
    if (box.left < left) element.scrollLeft -= left - box.left;
    // A bar wider than the lanes shows its start.
    else if (box.right > right) element.scrollLeft += Math.min(box.right - right, box.left - left);
  };

  // Next to the open issue a chart may have its issue column left and no lanes at all.
  const lanesCovered = cover > 0 && view.width - view.pane - Math.min(cover, view.width) < minLanes;
  useEffect(() => {
    // A bar that was focused before its lane was covered hands focus to its row, which is still in sight.
    const active = document.activeElement;
    if (lanesCovered && active?.matches("[data-gantt-bar]") && scroller.current?.contains(active))
      active.closest("[data-gantt-row]")?.querySelector<HTMLElement>("[data-gantt-title]")?.focus();
  }, [lanesCovered]);

  // The bars held by a pointer (one, or one per finger), as functions that let
  // them go. A drag is only pointer travel (see `Hold`), so it ends, unsaved,
  // whenever the chart is laid out differently: its range, its step, its
  // width or the issue column's, the issue opening or closing over it.
  const held = useRef(new Set<() => void>());
  const covered = !!peek;
  useLayoutEffect(() => {
    for (const letGo of [...held.current]) letGo();
  }, [range.start, range.end, dayWidth, view.width, view.pane, covered, cover]);

  const anyBar = rows.some((row) => barOf(row.issue) || row.issue.id in pending);
  // Collapsing a parent hides rows, not issues: the count is what the filters left.
  const shown = tasks.length;
  return (
    <>
      <PageToolbar
        trailing={
          <>
            <span className="px-1 text-sm text-ink-3 tabular-nums max-[700px]:hidden">
              {shown} {shown === 1 ? "issue" : "issues"}
            </span>
            <Button variant="ghost" onClick={showToday} disabled={!hasChart}>
              Today
            </Button>
            <Segmented
              label="Timeline step"
              size="sm"
              value={scale}
              onChange={setScale}
              options={ganttScales.map((value) => ({
                value,
                title: `Step: ${value}`,
                // One letter on a phone: W M Q Y.
                label: (
                  <span>
                    {value[0]!.toUpperCase()}
                    <span className="max-[700px]:hidden">{value.slice(1)}</span>
                  </span>
                ),
              }))}
            />
          </>
        }
      >
        <TaskFiltersSelect
          isFlow={false}
          emptyLabel="Filter"
          value={filter}
          defaults={filterDefaults}
          onChange={onFilterChange}
          projects={[project]}
          settings={settings ? { [project.id]: settings } : {}}
        />
        <QuickSearch value={query} onChange={onQueryChange} label="Search issues on the Gantt chart" />
      </PageToolbar>
      <PeekFrame peek={peek} peekKey={selectedId} onClose={onClosePeek} onCover={setCover}>
        {error ? (
          <p ref={message} tabIndex={-1} className="m-auto px-6 text-center text-base text-ink-2 outline-none" role="alert">
            {error}{" "}
            <button type="button" className="underline" onClick={onRetry}>
              Retry
            </button>
          </p>
        ) : loading && !rows.length ? (
          <p ref={message} tabIndex={-1} className="m-auto text-base text-ink-2 outline-none" role="status">
            Loading issues…
          </p>
        ) : !rows.length ? (
          <p ref={message} tabIndex={-1} className="m-auto px-6 text-center text-base text-ink-2 outline-none">
            {issues.length ? (
              <>
                {query ? `Nothing matches “${query}”.` : "No issues match these filters."}{" "}
                <button type="button" className="underline" onClick={query ? () => onQueryChange("") : onClearFilters}>
                  {query ? "Clear search" : "Clear filters"}
                </button>
              </>
            ) : (
              "No issues yet. Create one to plan it here."
            )}
          </p>
        ) : (
          <div
            ref={scroller}
            tabIndex={-1}
            onFocus={(event) => {
              focused.current = event.target;
              reveal(event.target);
            }}
            // Its own stacking context: the sticky header and column stay under the open issue.
            className="isolate min-h-0 min-w-0 flex-1 overflow-auto overscroll-x-contain -outline-offset-2 [--gantt-pane:clamp(136px,34vw,340px)]"
            onClick={(event) => {
              // A click on the chart itself, not on a row's controls, puts the open issue away.
              if (peek && !(event.target as Element).closest("button, a, input, [data-gantt-lane='empty']")) onClosePeek?.();
            }}
          >
            <div
              className="flex min-h-full flex-col"
              // --gantt-cover: how much of the right side the open issue covers.
              style={{ width: `calc(var(--gantt-pane) + ${width}px + var(--gantt-cover))`, "--gantt-cover": `${cover}px` } as CSSProperties}
            >
              <div className="sticky top-0 z-20 flex shrink-0 bg-surface hairline-b" style={{ height: headerHeight }}>
                <div ref={corner} className="sticky left-0 z-10 flex w-[var(--gantt-pane)] shrink-0 items-end border-r border-line-soft bg-surface px-2 pb-1">
                  {parents.length > 0 && (
                    <IconButton
                      icon={allCollapsed ? "chevron-right" : "chevron"}
                      size="sm"
                      label={allCollapsed ? "Expand all" : "Collapse all"}
                      onClick={() => setFolded(allCollapsed ? new Set() : new Set(parents))}
                    />
                  )}
                </div>
                <div className="relative shrink-0 text-xs text-ink-3" style={{ width }}>
                  {header.groups.map((cell) => (
                    <div key={cell.start} className="absolute top-0 h-[26px] border-l border-line-soft" style={{ left: x(cell.start), width: x(cell.end) - x(cell.start) }}>
                      {/* The label stays in view while any of its period is. */}
                      <span className="sticky left-[var(--gantt-pane)] inline-block px-2 leading-[26px] font-medium whitespace-nowrap text-ink-2">{cell.label}</span>
                    </div>
                  ))}
                  {header.cells.map((cell) => {
                    const current = today >= cell.start && today < cell.end;
                    return (
                      <div
                        key={cell.start}
                        className={cn(
                          "absolute top-[26px] h-[26px] overflow-hidden leading-[26px] whitespace-nowrap tabular-nums",
                          scale === "week" ? "text-center" : "border-l border-line-soft px-2",
                          current && "font-semibold text-accent-ink",
                        )}
                        style={{ left: x(cell.start), width: x(cell.end) - x(cell.start) }}
                      >
                        {cell.label}
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="relative flex flex-1" style={{ minHeight: rows.length * rowHeight + 48 }}>
                {/* Keeps the issue column solid below the last row. */}
                <div className="sticky left-0 z-[6] w-[var(--gantt-pane)] shrink-0 border-r border-line-soft bg-surface" />
                <div aria-hidden="true" className="pointer-events-none relative shrink-0" style={{ width }}>
                  {scale === "week" &&
                    header.cells
                      .filter((cell) => dayToDate(cell.start).getUTCDay() % 6 === 0)
                      .map((cell) => <div key={cell.start} className="absolute inset-y-0 bg-surface-2/70" style={{ left: x(cell.start), width: dayWidth }} />)}
                  {header.lines.map((day) => (
                    <div key={day} className="absolute inset-y-0 w-px bg-line-soft" style={{ left: x(day) }} />
                  ))}
                  {today >= range.start && today < range.end && (
                    <div className="absolute inset-y-0 w-px bg-accent" style={{ left: x(today) + dayWidth / 2 }}>
                      <span className="absolute top-0 left-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent" />
                    </div>
                  )}
                </div>
                {rows.slice(firstRow, lastRow).map((row, index) => (
                  <Row
                    key={row.issue.id}
                    row={row}
                    top={(firstRow + index) * rowHeight}
                    width={width}
                    saving={row.issue.id in pending}
                    override={pending[row.issue.id] ?? null}
                    state={states.get(row.issue.stateId)}
                    selected={selectedId === row.issue.id}
                    rangeStart={range.start}
                    dayWidth={dayWidth}
                    today={today}
                    barsTabbable={!lanesCovered}
                    held={held}
                    onOpen={openIssue}
                    onToggle={toggle}
                    onCommit={commit}
                  />
                ))}
              </div>
            </div>
          </div>
        )}
        {hasChart && !anyBar && (
          <p className="pointer-events-none absolute inset-x-0 bottom-6 px-6 text-center text-sm text-ink-3">
            Click a row’s lane to give the issue a week, then drag the bar to move or resize it.
          </p>
        )}
      </PeekFrame>
    </>
  );
}

type RowProps = {
  row: GanttRow<IssueSummary>;
  top: number;
  width: number;
  /** A change is being saved; `override` is the bar it will leave, or null when it clears the dates. */
  saving: boolean;
  override: GanttBar | null;
  state: IssueState | undefined;
  selected: boolean;
  rangeStart: number;
  dayWidth: number;
  today: number;
  /** False while the open issue leaves no lane in sight: a bar nobody can see is not a Tab stop. */
  barsTabbable: boolean;
  held: RefObject<Set<() => void>>;
  onOpen: (id: string) => void;
  onToggle: (id: string) => void;
  onCommit: (issue: IssueSummary, bar: GanttBar | null) => void;
};

const Row = memo(function Row({ row, top, width, saving, override, state, selected, rangeStart, dayWidth, today, barsTabbable, held, onOpen, onToggle, onCommit }: RowProps) {
  const { issue, depth, span } = row;
  const bar = saving ? override : barOf(issue);
  const editable = !issue.deletedAt && !saving;
  // Where a click would put a new bar: follows the pointer over an empty lane.
  const [ghost, setGhost] = useState<number | null>(null);
  const empty = !bar && editable;
  const dayAt = (event: { clientX: number; currentTarget: Element }) =>
    rangeStart + Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left) / dayWidth);
  const x = (day: number) => (day - rangeStart) * dayWidth;
  const trigger = state?.trigger ?? "opened";
  const closed = trigger === "finished" || trigger === "cancelled";
  return (
    <div data-gantt-row className="group/row absolute left-0 flex" style={{ top, height: rowHeight }}>
      <div
        className={cn(
          "sticky left-0 z-10 flex w-[var(--gantt-pane)] shrink-0 items-center gap-1 border-r border-line-soft pr-2",
          selected ? "bg-surface-3" : "bg-surface group-hover/row:bg-surface-2",
        )}
        // Deep rows stop indenting where the column would have no room left for the title.
        style={{ paddingLeft: `min(${6 + depth * 14}px, calc(var(--gantt-pane) - ${titleRoom}px))` }}
      >
        {row.hasChildren ? (
          <button
            type="button"
            aria-expanded={row.expanded}
            aria-label={`${row.expanded ? "Collapse" : "Expand"} ${issue.key}`}
            onClick={() => onToggle(issue.id)}
            className="grid size-5 shrink-0 place-items-center rounded-sm text-ink-3 hover:bg-surface-3 hover:text-ink"
          >
            <Icon name={row.expanded ? "chevron" : "chevron-right"} size={12} />
          </button>
        ) : (
          <span className="w-5 shrink-0" />
        )}
        <button type="button" data-gantt-title onClick={() => onOpen(issue.id)} title={`${issue.key} ${issue.title}`} className="flex h-full min-w-0 flex-1 items-center gap-2 text-left">
          <StatusDot trigger={trigger} color={state?.color} />
          <span className="shrink-0 text-xs text-ink-3 tabular-nums max-[900px]:hidden">{issue.key}</span>
          <span className={cn("truncate text-sm", row.matched && !closed ? "text-ink" : "text-ink-3", row.hasChildren && "font-medium", issue.deletedAt && "line-through")}>
            {issue.title}
          </span>
        </button>
      </div>
      <div
        data-gantt-lane={empty ? "empty" : "set"}
        className={cn("relative shrink-0", selected ? "bg-surface-2/70" : "group-hover/row:bg-surface-2/50", empty && "cursor-copy")}
        style={{ width }}
        onPointerMove={empty ? (event) => event.pointerType === "mouse" && setGhost(dayAt(event)) : undefined}
        onPointerLeave={empty ? () => setGhost(null) : undefined}
        onClick={
          empty
            ? (event) => {
                setGhost(null);
                onCommit(issue, newBar(dayAt(event)));
              }
            : undefined
        }
      >
        {span && (
          // The days the issues under this one cover.
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 h-[3px] rounded-full bg-ink-3/35"
            style={{ left: x(span.start), width: Math.max(x(span.end + 1) - x(span.start), 3) }}
          />
        )}
        {empty && ghost !== null && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-[7px] h-5 rounded-md border border-dashed border-ink-3/60 bg-surface-3/60"
            style={{ left: x(ghost), width: x(newBar(ghost).end + 1) - x(ghost) }}
          />
        )}
        {bar && (
          <Bar
            issue={issue}
            bar={bar}
            color={state?.color ?? statusColor(trigger)}
            closed={closed}
            dimmed={!row.matched}
            editable={editable}
            saving={saving}
            selected={selected}
            overdue={!closed && bar.hasEnd && bar.end < today}
            rangeStart={rangeStart}
            dayWidth={dayWidth}
            tabbable={barsTabbable}
            held={held}
            onOpen={onOpen}
            onCommit={onCommit}
          />
        )}
      </div>
    </div>
  );
});

function Bar({
  issue,
  bar,
  color,
  closed,
  dimmed,
  editable,
  saving,
  selected,
  overdue,
  rangeStart,
  dayWidth,
  tabbable,
  held,
  onOpen,
  onCommit,
}: {
  issue: IssueSummary;
  bar: GanttBar;
  color: string;
  closed: boolean;
  dimmed: boolean;
  editable: boolean;
  saving: boolean;
  selected: boolean;
  overdue: boolean;
  rangeStart: number;
  dayWidth: number;
  tabbable: boolean;
  held: RefObject<Set<() => void>>;
  onOpen: (id: string) => void;
  onCommit: (issue: IssueSummary, bar: GanttBar | null) => void;
}) {
  // A drag works from the issue and the bar as they were when it started. A
  // live update that arrives mid-drag changes neither the preview nor what is
  // saved: the save then carries the old version and the server refuses it,
  // instead of quietly replacing someone else's dates.
  const [drag, setDrag] = useState<{ mode: GanttDragMode; delta: number; origin: GanttBar } | null>(null);
  const gesture = useRef<{
    pointerId: number;
    mode: GanttDragMode;
    hold: Hold;
    /** Whether the lane has left the place on screen it had at the press. */
    displaced: () => boolean;
    /** Ends the watch for the chart moving under the held bar. */
    stop: () => void;
    issue: IssueSummary;
    bar: GanttBar;
  } | null>(null);
  // The click that ends a drag must not open the issue.
  const dragged = useRef(false);
  const shown = drag ? dragBar(drag.origin, drag.mode, drag.delta) : bar;
  const dragging = !!drag;
  /** The days of the preview React has put on screen, or null when there is none. */
  const previewed = useRef<number | null>(null);
  useLayoutEffect(() => {
    previewed.current = drag ? drag.delta : null;
  }, [drag]);
  // The bar returns to where it was and nothing will be saved. The button may
  // still be held: its release then ends the gesture without a click. It reads
  // only refs, so the one handed out at the press stays good for the whole hold.
  const letGo = () => {
    const current = gesture.current;
    if (!current || current.hold.cancelled) return;
    cancelHold(current.hold);
    setDrag(null);
  };
  useEffect(() => () => gesture.current?.stop(), []);

  const down = (event: PointerEvent<HTMLButtonElement>) => {
    // One pointer at a time: a second finger must not take over a drag in progress.
    if (!editable || event.button !== 0 || gesture.current) return;
    const edge = (event.target as Element).closest("[data-edge]")?.getAttribute("data-edge");
    const self = event.currentTarget;
    const lane = self.parentElement!;
    const pressed = lane.getBoundingClientRect();
    self.setPointerCapture(event.pointerId);
    // The chart, or anything it sits in, scrolling: the bar is no longer where the
    // pointer took it. Scroll events don't bubble; they are caught on the way down.
    const scrolled = (scroll: Event) => {
      if (scroll.target instanceof Node && scroll.target.contains(self)) letGo();
    };
    window.addEventListener("scroll", scrolled, true);
    // Escape puts a dragged bar back. Listened for from the press, so it cannot come too
    // early, and taken on the way down, before it can close the open issue. A press that
    // has not become a drag leaves the key alone.
    const escape = (key: KeyboardEvent) => {
      const current = gesture.current;
      if (key.key !== "Escape" || !current?.hold.moved || current.hold.cancelled) return;
      key.preventDefault();
      key.stopPropagation();
      letGo();
    };
    window.addEventListener("keydown", escape, true);
    held.current.add(letGo);
    gesture.current = {
      pointerId: event.pointerId,
      mode: edge === "start" || edge === "end" ? edge : "move",
      hold: startHold(event.clientX, dayWidth),
      // The last word, whatever moved the chart and whether or not anything above noticed.
      // Up and down count too: rows collapsed or removed above carry the bar away from the pointer.
      displaced: () => {
        const now = lane.getBoundingClientRect();
        return Math.abs(now.left - pressed.left) > 0.5 || Math.abs(now.top - pressed.top) > 0.5;
      },
      stop: () => {
        window.removeEventListener("scroll", scrolled, true);
        window.removeEventListener("keydown", escape, true);
        held.current.delete(letGo);
      },
      issue,
      bar,
    };
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (current.displaced()) letGo();
    const delta = moveHold(current.hold, event.clientX);
    if (delta === null) return;
    setDrag((previous) => (previous && previous.delta === delta ? previous : { mode: current.mode, delta, origin: current.bar }));
  };
  const up = (event: PointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (current.displaced()) letGo();
    current.stop();
    gesture.current = null;
    if (!current.hold.moved) return;
    dragged.current = true;
    window.setTimeout(() => (dragged.current = false));
    setDrag(null);
    // What is saved is the preview on screen: not a position worked out at the release,
    // and not a move that came so close to the release that it was never drawn.
    const delta = dropHold(current.hold, previewed.current);
    if (delta !== null) onCommit(current.issue, dragBar(current.bar, current.mode, delta));
  };
  // The pointer was taken away (a system gesture, the capture lost): nothing is saved.
  const cancel = (event: PointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    current.stop();
    gesture.current = null;
    setDrag(null);
  };

  const open = !shown.hasStart || !shown.hasEnd;
  const left = (shown.start - rangeStart) * dayWidth;
  const width = Math.max((shown.end - shown.start + 1) * dayWidth, 6);
  // Short bars keep their whole body for moving: the handles sit outside them.
  const outside = width < 28;
  const handle = (edge: "start" | "end") => (
    <span
      data-edge={edge}
      className={cn(
        "absolute inset-y-0 w-2 cursor-ew-resize",
        edge === "start" ? (outside ? "right-full" : "left-0") : outside ? "left-full" : "right-0",
        // A grip line appears with the pointer.
        "after:absolute after:inset-y-1 after:w-0.5 after:rounded-full after:bg-[var(--bar)] after:opacity-0 group-hover/bar:after:opacity-70",
        edge === "start" ? (outside ? "after:right-0.5" : "after:left-[3px]") : outside ? "after:left-0.5" : "after:right-[3px]",
      )}
    />
  );
  const label = barLabel(shown);
  return (
    <>
    {dragging && (
      // The dates being set, under the bar. It stays in the exposed lanes when the bar is dragged
      // behind the issue column or the open issue, so what a release will save is always in sight.
      // The spacer puts it at the bar; a margin would stop it from sticking on the right.
      <div aria-hidden="true" className="pointer-events-none flex h-0">
        <div className="shrink-0" style={{ width: left }} />
        <div data-gantt-drag-label className="sticky right-[calc(var(--gantt-cover,0px)+8px)] left-[calc(var(--gantt-pane)+8px)] z-[7] h-0 w-max shrink-0">
          <span className="relative top-[29px] inline-block rounded-sm bg-ink px-1.5 py-0.5 text-2xs font-medium whitespace-nowrap text-surface tabular-nums">
            {label}
          </span>
        </div>
      </div>
    )}
    <button
      type="button"
      tabIndex={tabbable ? undefined : -1}
      aria-label={`${issue.key} ${issue.title}, ${label}`}
      title={dragging ? undefined : editable ? `${label}\nDrag to move, drag an edge to resize, Delete to clear` : label}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={() => {
        if (!dragged.current) onOpen(issue.id);
      }}
      onKeyDown={(event) => {
        // A bar out of the tab order is one nobody can see: it takes no keys.
        if (!editable || !tabbable || dragging || (event.key !== "Delete" && event.key !== "Backspace")) return;
        event.preventDefault();
        // The bar is about to go: focus moves to the issue's row first, so the keyboard keeps its place.
        event.currentTarget.closest("[data-gantt-row]")?.querySelector<HTMLElement>("[data-gantt-title]")?.focus();
        onCommit(issue, null);
      }}
      data-gantt-bar
      className={cn(
        "group/bar absolute top-[7px] h-5 touch-none rounded-md outline-offset-1 select-none",
        open
          ? "border border-dashed border-[color-mix(in_srgb,var(--bar)_75%,transparent)] bg-[color-mix(in_srgb,var(--bar)_10%,transparent)]"
          : "bg-[color-mix(in_srgb,var(--bar)_30%,var(--sp-surface))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--bar)_55%,transparent)]",
        (closed || dimmed) && "opacity-55",
        saving && "cursor-progress opacity-60",
        editable && (drag ? (drag.mode === "move" ? "cursor-grabbing" : "cursor-ew-resize") : "cursor-grab"),
        dragging && "z-[5] shadow-pop",
        selected && "outline-2 outline-accent",
      )}
      style={{ left, width, "--bar": color } as CSSProperties}
    >
      {overdue && !open && <span aria-hidden="true" className="absolute inset-y-0 right-0 w-[3px] rounded-r-md bg-bad" />}
      {editable && shown.hasEnd && handle("start")}
      {editable && shown.hasStart && handle("end")}
    </button>
    </>
  );
}
