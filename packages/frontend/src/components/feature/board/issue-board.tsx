import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  BOARD_RANK_STEP,
  boardRankBetween,
  compareSprints,
  currentSprint,
  type BoardPlace,
  type IssueSettings,
  type IssueState,
  type IssueTrigger,
  type Sprint,
} from "@spectron/shared";
import { IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { PageToolbar } from "../../ui/page-shell";
import { PeekFrame } from "../../ui/peek";
import { Segmented } from "../../ui/segmented";
import { Sheet, SheetItem, SheetSeparator } from "../../ui/sheet";
import { StatusDot } from "../../ui/status";
import { cn } from "../../ui/cn";
import { usePhone } from "../../../hooks/use-phone";
import { sprintPeriod } from "../sprint/sprint-format";
import type { ParentRef } from "../task/issue-parent";
import { QuickSearch } from "../task/quick-search";
import { TaskFiltersSelect, type TaskFilters } from "../task/task-filters";
import type { Project, TaskListItem } from "../task/types";
import { BoardCard } from "./board-card";

/**
 * Columns follow the order set in the project's settings. A removed state's position is stale, since moves
 * renumber only live states, so the column it keeps while issues are in it goes after the live ones.
 */
const byPosition = (a: IssueState, b: IssueState) =>
  Number(!!a.deletedAt) - Number(!!b.deletedAt) || a.position - b.position;
const closedTrigger = (trigger: IssueTrigger) => trigger === "finished" || trigger === "cancelled";
const dragType = "application/x-spectron-issue";

export type IssueBoardProps = {
  project: Project;
  /** The project's issues after search and filters, most recent activity first. */
  tasks: TaskListItem[];
  /** Every issue of the project, whatever the filters hide: a card names its parent from here. */
  issues?: ParentRef[] | undefined;
  settings: IssueSettings | undefined;
  /** How many issues a finished or cancelled column shows before "Show more". */
  doneLimit: number;
  loading?: boolean | undefined;
  error?: string | undefined;
  onRetry?: (() => void) | undefined;
  selectedId: string;
  /** Quick search: narrows the cards as it is typed. */
  query: string;
  filter: TaskFilters;
  onQueryChange: (query: string) => void;
  onFilterChange: (filter: TaskFilters) => void;
  onClearFilters: () => void;
  onOpen: (id: string) => void;
  /** Rejects when the state could not be saved; the card then returns to its column. */
  onMove: (item: TaskListItem, stateId: string) => Promise<void>;
  /**
   * Saves a card's new place in its column, after any move to that column has
   * been saved; rejects when it could not be saved. Without it cards keep the
   * order they come in and only move between columns.
   */
  onReorder?: ((item: TaskListItem, place: BoardPlace) => Promise<void>) | undefined;
  /** Saves a type or priority picked on a card; rejects when it could not be saved. */
  onUpdate?: ((item: TaskListItem, fields: { issueTypeId?: string | null; priorityId?: string | null }) => Promise<void>) | undefined;
  onNewIssue: (stateId: string) => void;
  /** On a phone, where one column fills the screen: the state in view, or null when there is none. */
  onVisibleStateChange?: ((stateId: string | null) => void) | undefined;
  onError?: ((message: string) => void) | undefined;
  /** The open issue, shown over the right side of the board. */
  peek?: ReactNode;
  onClosePeek?: (() => void) | undefined;
};

/**
 * Kanban view of one project: a column per state, cards moved between columns
 * by dragging. Finished and cancelled columns only show their latest issues,
 * newest first. The other columns keep the order people give them: a card
 * dropped between two others stays there, whatever happens to the issues
 * later, and one that comes from another column without a place goes on top.
 *
 * On a phone one column fills the screen. The states sit in the toolbar as
 * chips that follow the swipe and jump to a column; a card is moved by holding
 * a finger on it, which asks where it should go, or whether to send it to the
 * top or bottom of its column.
 *
 * A project that plans in sprints gets a switch: all issues, or only those of
 * the running sprint. Cards carry the sprint's name, except where the board
 * already shows that one sprint.
 *
 * A sub-issue's card sits on a plate that names its parent, also when the
 * parent itself is filtered out or in another column.
 */
export function IssueBoard({
  project,
  tasks,
  issues,
  settings,
  doneLimit,
  loading = false,
  error = "",
  onRetry,
  selectedId,
  query,
  filter,
  onQueryChange,
  onFilterChange,
  onClearFilters,
  onOpen,
  onMove,
  onReorder,
  onUpdate,
  onNewIssue,
  onVisibleStateChange,
  onError,
  peek,
  onClosePeek,
}: IssueBoardProps) {
  const phone = usePhone();
  const scroller = useRef<HTMLDivElement>(null);
  const chips = useRef<HTMLDivElement>(null);
  // The column in view on a phone, and the card being asked where to go.
  const [inView, setInView] = useState<string | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  // Read from the list each time: the issue can change, or go, under an open sheet.
  const moving = (movingId && tasks.find((task) => task.id === movingId && !task.deletedAt)) || null;
  useEffect(() => {
    if (movingId && !moving) setMovingId(null);
  }, [movingId, moving]);
  // The phone's toolbar shows the search box in place of the chips while it is in use.
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    // Opened by its button and only there: a wider window has its own search box, and coming back starts with the chips.
    if (!phone) setSearching(false);
  }, [phone]);
  const searchShown = searching || !!query;
  // Cards move at once; the saved issue replaces the override when it arrives.
  const [moves, setMoves] = useState<Record<string, string>>({});
  // New places in a column the same way, until the saved issue comes back with its rank.
  const [ranks, setRanks] = useState<Record<string, number>>({});
  const [drag, setDrag] = useState<{ id: string; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  // Where the card being dragged would land: before this card, or at the end of the column (null).
  const [dropAt, setDropAt] = useState<{ stateId: string; before: string | null } | null>(null);
  const [revealed, setRevealed] = useState<Record<string, number>>({});
  useEffect(() => setRevealed({}), [project.id, doneLimit]);

  const filtered =
    !!query ||
    filter.values.length > 0 ||
    !!filter.typeIds?.length ||
    filter.deleted ||
    !!filter.sprint ||
    !!filter.dateFrom ||
    !!filter.dateTo;
  const sprints = settings?.sprints;
  const openSprints = useMemo(
    () => (sprints ?? []).filter((sprint) => !sprint.deletedAt && sprint.state !== "closed").sort(compareSprints),
    [sprints],
  );
  const running = openSprints.find((sprint) => sprint.state === "active");
  const sprintOnly = filter.sprint === "active";
  // Offered once the project plans in sprints, and for as long as the board is narrowed to one.
  const hasScope = openSprints.length > 0 || sprintOnly;
  const { sprint: _sprint, ...filterBesidesSprint } = filter;
  const setSprintOnly = (on: boolean) => onFilterChange(on ? { ...filterBesidesSprint, sprint: "active" } : filterBesidesSprint);
  // The one sprint every card on the board is in: naming it on each would only repeat it.
  const shownSprintId = sprintOnly ? running?.id : openSprints.find((sprint) => sprint.id === filter.sprint)?.id;
  const sprintOf = (item: TaskListItem) => {
    const sprint = currentSprint(openSprints, item.sprintIds);
    return sprint && sprint.id !== shownSprintId ? sprint : undefined;
  };

  const parents = useMemo(() => new Map((issues ?? []).map((issue) => [issue.id, issue])), [issues]);
  const parentOf = (item: TaskListItem) => (item.parentId ? parents.get(item.parentId) : undefined);

  const columns = useMemo(() => {
    const rankOf = (item: TaskListItem) => ranks[item.id] ?? item.boardRank ?? 0;
    const byRank = (a: TaskListItem, b: TaskListItem) => rankOf(a) - rankOf(b) || b.number - a.number;
    const byState = new Map<string, TaskListItem[]>();
    const moved = new Map<string, TaskListItem[]>();
    for (const item of tasks) {
      const override = moves[item.id];
      const target = override && override !== item.stateId ? moved : byState;
      const stateId = override ?? item.stateId;
      const group = target.get(stateId);
      if (group) group.push(item);
      else target.set(stateId, [item]);
    }
    const statusFilter = filter.values.length > 0;
    return (settings?.states ?? [])
      .filter((state) => {
        const used = byState.has(state.id) || moved.has(state.id);
        // A removed state keeps its column while issues are still in it.
        if (state.deletedAt) return used;
        if (!statusFilter) return true;
        return filter.field === "trigger" ? filter.values.includes(state.trigger) : filter.values.includes(state.id);
      })
      .sort(byPosition)
      .map((state) => {
        const arrived = moved.get(state.id) ?? [];
        const staying = byState.get(state.id) ?? [];
        // A card that was just dropped in a done column lands on top, where its new activity will keep it.
        if (closedTrigger(state.trigger)) return { state, items: [...arrived, ...staying] };
        // Elsewhere a card goes where it was dropped, or on top, where the server also puts it.
        const placed = arrived.filter((item) => item.id in ranks);
        return { state, items: [...arrived.filter((item) => !(item.id in ranks)), ...[...placed, ...staying].sort(byRank)] };
      })
      // A search is about finding cards: columns without a match step aside so the matches sit together.
      .filter((column) => !query || column.items.length > 0);
  }, [tasks, moves, ranks, settings?.states, filter.field, filter.values, query]);

  /** Moves a card to another column; resolves to whether the move was saved. */
  const move = (id: string, stateId: string): Promise<boolean> => {
    const item = tasks.find((task) => task.id === id);
    if (!item || item.deletedAt || (moves[id] ?? item.stateId) === stateId) return Promise.resolve(false);
    setMoves((previous) => ({ ...previous, [id]: stateId }));
    return onMove(item, stateId)
      .then(
        () => true,
        (cause: unknown) => {
          onError?.(cause instanceof Error ? cause.message : "Could not move the issue.");
          return false;
        },
      )
      .finally(() =>
        setMoves((previous) => {
          if (previous[id] !== stateId) return previous;
          const { [id]: _done, ...rest } = previous;
          return rest;
        }),
      );
  };

  /** Whether cards of this column can be put in an order: not in a done column, and only with somewhere to save it. */
  const sortable = (state: IssueState) => !!onReorder && !state.deletedAt && !closedTrigger(state.trigger);
  /**
   * Puts a card in a column, before `before` (null: at the end), moving it
   * there first when it comes from another column. Neighbours are the cards
   * shown now; a search or filter may hide others between them.
   */
  const place = (id: string, stateId: string, before: string | null | BoardPlace["edge"]) => {
    const item = tasks.find((task) => task.id === id);
    const column = columns.find((candidate) => candidate.state.id === stateId);
    if (!item || item.deletedAt || !column || !onReorder) return;
    const others = column.items.filter((other) => other.id !== id);
    const index = before === "top" ? 0 : before === "bottom" || before === null ? others.length : others.findIndex((other) => other.id === before);
    if (index < 0) return;
    const above = others[index - 1];
    const below = others[index];
    const from = moves[id] ?? item.stateId;
    const at = column.items.findIndex((other) => other.id === id);
    // Dropped where it already is.
    if (from === stateId && at >= 0 && column.items[at - 1]?.id === above?.id && column.items[at + 1]?.id === below?.id) return;
    const rankOf = (other: TaskListItem) => ranks[other.id] ?? other.boardRank ?? 0;
    const between = boardRankBetween(above && rankOf(above), below && rankOf(below));
    // Too close to split here: the server spaces the column out, and so does the board until it has.
    const shown: Record<string, number> =
      between === null
        ? Object.fromEntries([...others.slice(0, index), item, ...others.slice(index)].map((card, at) => [card.id, (at + 1) * BOARD_RANK_STEP]))
        : { [id]: between };
    setRanks((previous) => ({ ...previous, ...shown }));
    const placeIt: BoardPlace | null =
      before === "top" || before === "bottom"
        ? { edge: before }
        : above || below
          ? { after: above?.id ?? null, before: below?.id ?? null }
          : // Nothing shown in the column: the move alone puts the card on top, where it shows.
            null;
    void (async () => {
      try {
        if (from !== stateId && !(await move(id, stateId))) return;
        if (placeIt) await onReorder(item, placeIt);
      } catch (cause) {
        onError?.(cause instanceof Error ? cause.message : "Could not move the issue.");
      } finally {
        // Fresh ranks come with the saved issue; a later move's own ranks stay.
        setRanks((previous) => {
          const rest = { ...previous };
          for (const [card, value] of Object.entries(shown)) if (rest[card] === value) delete rest[card];
          return rest;
        });
      }
    })();
  };
  const busy = (id: string) => id in moves || id in ranks;

  const shown = columns.reduce((sum, column) => sum + column.items.length, 0);
  const showsColumns = !error && !(loading && !tasks.length);
  const columnIds = columns.map((column) => column.state.id).join(" ");
  /** Where a column starts, measured from the left padding of the board as it is scrolled now. */
  const columnOffset = (section: HTMLElement) =>
    section.getBoundingClientRect().left - scroller.current!.getBoundingClientRect().left - 12;
  useEffect(() => {
    const element = scroller.current;
    if (!phone || !showsColumns || !element) {
      setInView(null);
      return;
    }
    let frame = 0;
    const read = () => {
      frame = 0;
      const sections = [...element.querySelectorAll<HTMLElement>("[data-board-column]")];
      const last = sections[sections.length - 1];
      if (!last) return setInView(null);
      // The last column cannot reach the left edge on a wide phone: the end of the board is its place.
      const atEnd = element.scrollLeft > 0 && element.scrollLeft >= element.scrollWidth - element.clientWidth - 2;
      const nearest = atEnd
        ? last
        : sections.reduce((best, section) => (Math.abs(columnOffset(section)) < Math.abs(columnOffset(best)) ? section : best));
      setInView(nearest.dataset.boardColumn ?? null);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [phone, showsColumns, columnIds]);
  const reportInView = useRef(onVisibleStateChange);
  reportInView.current = onVisibleStateChange;
  // A removed state takes no new issues, so its column is no destination: New issue falls back to the default state.
  const destination = inView && columns.some((column) => column.state.id === inView && !column.state.deletedAt) ? inView : null;
  useEffect(() => {
    reportInView.current?.(destination);
    return () => reportInView.current?.(null);
  }, [destination]);
  useEffect(() => {
    // Keep the chip of the column in view on screen. The row is scrolled itself: scrollIntoView would move the page too.
    const row = chips.current;
    const chip = inView ? row?.querySelector<HTMLElement>(`[data-state-chip="${CSS.escape(inView)}"]`) : null;
    if (row && chip) row.scrollTo({ left: chip.offsetLeft - (row.clientWidth - chip.offsetWidth) / 2, behavior: "smooth" });
    // Also when the row comes back from behind the search box: it returns scrolled to its start.
  }, [inView, searchShown]);
  const showColumn = (stateId: string) => {
    const section = scroller.current?.querySelector<HTMLElement>(`[data-board-column="${CSS.escape(stateId)}"]`);
    if (section) scroller.current!.scrollTo({ left: scroller.current!.scrollLeft + columnOffset(section), behavior: "smooth" });
  };
  const moveTargets = (settings?.states ?? [])
    .filter((state) => !state.deletedAt)
    .sort(byPosition);
  const filters = (compact: boolean) => (
    <TaskFiltersSelect
      isFlow={false}
      emptyLabel="Filter"
      compact={compact}
      // The switch already says "current sprint": the filters neither count it nor drop it, unless another sprint is picked there.
      value={sprintOnly ? filterBesidesSprint : filter}
      onChange={(next) => onFilterChange(sprintOnly && !next.sprint ? { ...next, sprint: "active" } : next)}
      projects={[project]}
      settings={settings ? { [project.id]: settings } : {}}
    />
  );
  return (
    <>
      {phone ? (
        <div className="flex h-11 shrink-0 items-center gap-1 pl-2 hairline-b">
          {filters(true)}
          {hasScope && (
            <IconButton
              icon="refresh"
              label={sprintOnly ? "Show all issues" : "Show only the current sprint"}
              active={sprintOnly}
              onClick={() => setSprintOnly(!sprintOnly)}
            />
          )}
          {searchShown ? (
            <label className="mr-2 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md bg-surface-2 pr-0.5 pl-2.5 text-ink-3">
              <Icon name="search" size={15} />
              <input
                type="search"
                // Opened by its button: the keyboard comes up with it. A search left from a wider window just shows.
                autoFocus={searching}
                placeholder="Search this board"
                aria-label="Search issues on the board"
                value={query}
                onChange={(event) => onQueryChange(event.target.value)}
                className="h-full min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
              />
              <IconButton
                icon="close"
                size="sm"
                label="Close search"
                onClick={() => {
                  onQueryChange("");
                  setSearching(false);
                }}
              />
            </label>
          ) : (
          <>
          <IconButton icon="search" label="Search issues on the board" onClick={() => setSearching(true)} />
          <div ref={chips} role="group" aria-label="States" className="relative flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pr-2 [scrollbar-width:none]">
            {showsColumns && columns.map(({ state, items }) => (
              <button
                key={state.id}
                type="button"
                data-state-chip={state.id}
                aria-current={inView === state.id || undefined}
                onClick={() => showColumn(state.id)}
                className={cn(
                  "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm",
                  inView === state.id ? "bg-surface-3 font-medium text-ink" : "text-ink-2",
                )}
              >
                <StatusDot trigger={state.trigger} color={state.color} />
                {state.name}
                {state.deletedAt ? " (removed)" : ""}
                <span className="font-normal text-ink-3 tabular-nums">{items.length}</span>
              </button>
            ))}
          </div>
          </>
          )}
        </div>
      ) : (
      <PageToolbar
        trailing={
          <span className="flex min-w-0 items-center gap-3 px-1 text-sm text-ink-3 tabular-nums">
            {sprintOnly && running && (
              <span className="min-w-0 truncate @max-[900px]/page:hidden">
                <span className="text-ink-2">{running.name}</span>
                {sprintPeriod(running) ? ` · ${sprintPeriod(running)}` : ""}
              </span>
            )}
            <span className="shrink-0">
              {shown} {shown === 1 ? "issue" : "issues"}
            </span>
          </span>
        }
      >
        {hasScope && (
          <Segmented
            label="Issues on the board"
            size="sm"
            className="mr-1"
            // A sprint picked by name in the filters is neither of the two.
            value={sprintOnly ? "sprint" : filter.sprint ? "other" : "all"}
            onChange={(value) => setSprintOnly(value === "sprint")}
            options={[
              { value: "all", label: "All issues" },
              { value: "sprint", label: "Current sprint", title: running ? [running.name, sprintPeriod(running)].filter(Boolean).join(" · ") : "No sprint is running" },
            ]}
          />
        )}
        {filters(false)}
        <QuickSearch value={query} onChange={onQueryChange} label="Search issues on the board" />
      </PageToolbar>
      )}
      <PeekFrame peek={peek} peekKey={selectedId} onClose={onClosePeek}>
        {error ? (
          <p className="m-auto px-6 text-center text-base text-ink-2" role="alert">
            {error}{" "}
            <button type="button" className="underline" onClick={onRetry}>
              Retry
            </button>
          </p>
        ) : loading && !tasks.length ? (
          <p className="m-auto text-base text-ink-2" role="status">
            Loading issues…
          </p>
        ) : (
          // Measured for snapping: the board's whole width, whatever the open issue covers.
          <div className="@container flex min-h-0 min-w-0 flex-1">
            <div
              ref={scroller}
              // Keep the board's scrollbar beside an issue docked to the side.
              // Columns snap only on a board an open issue covers whole (up to peekMinWidth + peekViewRemainder,
              // 580px), which never changes size. A browser re-snaps a board that does, so its columns would jump as
              // the issue opens or closes. The query is strict: WebKit rounds the width it compares, and a board a
              // fraction over 580px already has the issue beside it. A phone's board is covered at any width.
              // On a phone the board moves only sideways; each column scrolls down by itself.
              className="mr-[var(--peek-beside)] min-h-0 min-w-0 flex-1 scroll-px-3 scroll-pt-12 scroll-pb-2 overflow-auto @max-[580px]:snap-x @max-[580px]:snap-mandatory max-[700px]:snap-x max-[700px]:snap-mandatory max-[700px]:overflow-y-hidden"
              onClick={(event) => {
                // A click on the board itself, not on a card or control, puts the open issue away.
                if (peek && !(event.target as Element).closest("[data-board-card], button, a, input")) onClosePeek?.();
              }}
            >
              <div className="flex min-h-full w-max min-w-full gap-3 p-3 max-[700px]:h-full">
                {columns.map(({ state, items }) => (
                  <BoardColumn
                    key={state.id}
                    state={state}
                    items={items}
                    settings={settings}
                    sprintOf={sprintOf}
                    parentOf={parentOf}
                    limit={closedTrigger(state.trigger) ? doneLimit + (revealed[state.id] ?? 0) : Infinity}
                    step={doneLimit}
                    selectedId={selectedId}
                    dragId={drag?.id ?? null}
                    target={over === state.id && drag?.from !== state.id}
                    dropBefore={dropAt?.stateId === state.id ? dropAt.before : undefined}
                    busy={busy}
                    onShowMore={(count) => setRevealed((previous) => ({ ...previous, [state.id]: (previous[state.id] ?? 0) + count }))}
                    onOpen={onOpen}
                    onUpdate={
                      onUpdate &&
                      ((item, fields) =>
                        onUpdate(item, fields).catch((cause: unknown) => {
                          onError?.(cause instanceof Error ? cause.message : "Could not update the issue.");
                          throw cause;
                        }))
                    }
                    onNewIssue={() => onNewIssue(state.id)}
                    onLongPress={phone ? (item) => setMovingId(item.id) : undefined}
                    onDragStart={(item, event) => {
                      event.dataTransfer.setData(dragType, item.id);
                      event.dataTransfer.effectAllowed = "move";
                      setDrag({ id: item.id, from: moves[item.id] ?? item.stateId });
                    }}
                    onDragEnd={() => {
                      setDrag(null);
                      setOver(null);
                      setDropAt(null);
                    }}
                    onDragOver={(event) => {
                      if (!drag || state.deletedAt || !event.dataTransfer.types.includes(dragType)) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      if (over !== state.id) setOver(state.id);
                      if (!sortable(state)) return setDropAt(null);
                      const before = dropTarget(event.currentTarget, event.clientY, drag.id);
                      // No line where the card already is: dropping there changes nothing.
                      const items = columns.find((column) => column.state.id === state.id)?.items ?? [];
                      const at = items.findIndex((item) => item.id === drag.id);
                      const stays = drag.from === state.id && at >= 0 && (items[at + 1]?.id ?? null) === before;
                      const next = stays ? null : { stateId: state.id, before };
                      setDropAt((current) => (current?.stateId === next?.stateId && current?.before === next?.before ? current : next));
                    }}
                    onDragLeave={(event) => {
                      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                      setOver((current) => (current === state.id ? null : current));
                      setDropAt((current) => (current?.stateId === state.id ? null : current));
                    }}
                    onDrop={(event) => {
                      const id = event.dataTransfer.getData(dragType);
                      const from = drag?.from;
                      setDrag(null);
                      setOver(null);
                      setDropAt(null);
                      if (!id || state.deletedAt) return;
                      event.preventDefault();
                      if (sortable(state)) place(id, state.id, dropTarget(event.currentTarget, event.clientY, id));
                      else if (from !== state.id) void move(id, state.id);
                    }}
                  />
                ))}
                {!columns.length && (
                  <p className="m-auto text-base text-ink-2">
                    {query ? `Nothing matches “${query}”.` : "No states match these filters."}{" "}
                    <button type="button" className="underline" onClick={query ? () => onQueryChange("") : onClearFilters}>
                      {query ? "Clear search" : "Clear filters"}
                    </button>
                  </p>
                )}
              </div>
          </div>
          </div>
        )}
        {!loading && !error && filtered && !shown && columns.length > 0 && (
          <p className="pointer-events-none absolute inset-x-0 bottom-6 text-center text-sm text-ink-3">
            {sprintOnly && !running ? "No sprint is running." : "Nothing matches."}{" "}
            {sprintOnly && !running ? (
              <button type="button" className="pointer-events-auto underline" onClick={() => setSprintOnly(false)}>
                Show all issues
              </button>
            ) : (
              <button type="button" className="pointer-events-auto underline" onClick={onClearFilters}>
                Clear filters
              </button>
            )}
          </p>
        )}
      </PeekFrame>
      {moving && (
        <Sheet
          title={<>Move <span className="mono text-sm font-normal text-ink-3">{moving.key}</span> to</>}
          onClose={() => setMovingId(null)}
        >
          {moveTargets.map((state) => (
            <SheetItem
              key={state.id}
              label={state.name}
              mark={<StatusDot trigger={state.trigger} color={state.color} />}
              checked={(moves[moving.id] ?? moving.stateId) === state.id}
              onSelect={() => {
                void move(moving.id, state.id);
                setMovingId(null);
              }}
            />
          ))}
          {(() => {
            const state = settings?.states.find((candidate) => candidate.id === (moves[moving.id] ?? moving.stateId));
            if (!state || !sortable(state)) return null;
            return (
              <>
                <SheetSeparator />
                {(["top", "bottom"] as const).map((edge) => (
                  <SheetItem
                    key={edge}
                    label={edge === "top" ? `Top of ${state.name}` : `Bottom of ${state.name}`}
                    onSelect={() => {
                      place(moving.id, state.id, edge);
                      setMovingId(null);
                    }}
                  />
                ))}
              </>
            );
          })()}
        </Sheet>
      )}
    </>
  );
}

function BoardColumn({
  state,
  items,
  settings,
  sprintOf,
  parentOf,
  limit,
  step,
  selectedId,
  dragId,
  target,
  dropBefore,
  busy,
  onShowMore,
  onOpen,
  onUpdate,
  onNewIssue,
  onLongPress,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  state: IssueState;
  items: TaskListItem[];
  settings: IssueSettings | undefined;
  /** The sprint a card is marked with, if any. */
  sprintOf: (item: TaskListItem) => Sprint | undefined;
  /** The issue a card is a sub-issue of, if any. */
  parentOf: (item: TaskListItem) => ParentRef | undefined;
  limit: number;
  step: number;
  selectedId: string;
  dragId: string | null;
  /** A card from another column is over this one. */
  target: boolean;
  /** Where a dragged card would land: before this card, at the end (null), or nowhere marked (undefined). */
  dropBefore: string | null | undefined;
  /** A card whose last move is still being saved. */
  busy: (id: string) => boolean;
  onShowMore: (count: number) => void;
  onOpen: (id: string) => void;
  onUpdate?: IssueBoardProps["onUpdate"];
  onNewIssue: () => void;
  onLongPress?: ((item: TaskListItem) => void) | undefined;
  onDragStart: (item: TaskListItem, event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
}) {
  const closed = closedTrigger(state.trigger);
  const visible = items.length > limit ? items.slice(0, limit) : items;
  const hidden = items.length - visible.length;
  const more = Math.min(step, hidden);
  return (
    <section
      data-board-column={state.id}
      aria-label={`${state.name}, ${items.length} ${items.length === 1 ? "issue" : "issues"}`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        "group/column relative isolate flex w-[min(288px,calc(100vw-96px))] shrink-0 snap-start flex-col rounded-xl transition-colors",
        // On a phone a column is the screen, less a strip of the next one. It scrolls by itself there: with one
        // scroll for the whole board, a short column reached from deep inside a long one would look empty.
        "max-[700px]:w-[calc(100vw-46px)] max-[700px]:overflow-y-auto",
        "after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-[inherit] after:transition-shadow",
        target ? "bg-accent-soft after:shadow-[inset_0_0_0_1.5px_var(--sp-accent)]" : "bg-surface-2",
      )}
    >
      {/* On a phone the toolbar's chips name the columns, and the bottom bar adds an issue to the one in view. */}
      <header className="sticky top-0 z-10 flex h-10 shrink-0 items-center gap-2 rounded-t-xl bg-inherit pr-1.5 pl-3 max-[700px]:hidden">
        <StatusDot trigger={state.trigger} color={state.color} />
        <h3 className="min-w-0 truncate text-sm font-medium text-ink">
          {state.name}
          {state.deletedAt ? " (removed)" : ""}
        </h3>
        <span className="text-sm text-ink-3 tabular-nums">{items.length}</span>
        {!state.deletedAt && (
          <IconButton
            icon="plus"
            size="sm"
            label={`New issue in ${state.name}`}
            onClick={onNewIssue}
            className="ml-auto opacity-0 transition-opacity group-hover/column:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          />
        )}
      </header>
      <div className="flex flex-col gap-2 px-2 pb-2 max-[700px]:pt-2">
        {!items.length && <p className="hidden py-6 text-center text-sm text-ink-3 max-[700px]:block">No issues</p>}
        {visible.map((item) => (
          <Fragment key={item.id}>
            {dropBefore === item.id && <DropLine />}
            <BoardCard
              item={item}
              settings={settings}
              sprint={sprintOf(item)}
              parent={parentOf(item)}
              onOpenParent={() => onOpen(item.parentId!)}
              closed={closed}
              selected={selectedId === item.id}
              dragging={dragId === item.id}
              // A card waits for its last move to be saved before it can move again.
              draggable={!item.deletedAt && !busy(item.id)}
              onOpen={() => onOpen(item.id)}
              onUpdate={onUpdate && ((fields) => onUpdate(item, fields))}
              onLongPress={onLongPress && !item.deletedAt && !busy(item.id) ? () => onLongPress(item) : undefined}
              onDragStart={(event) => onDragStart(item, event)}
              onDragEnd={onDragEnd}
            />
          </Fragment>
        ))}
        {dropBefore === null && <DropLine />}
        {hidden > 0 && (
          <p className="px-1 py-1.5 text-xs text-ink-3">
            <span className="tabular-nums">
              {visible.length} of {items.length} shown
            </span>
            <span aria-hidden="true"> · </span>
            <button type="button" className="font-medium text-ink-2 hover:text-ink hover:underline" onClick={() => onShowMore(more)}>
              Show {more} more
            </button>
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * The card a drop at `y` goes before: the first one, the dragged card aside,
 * whose middle is below the pointer. Null past the last one.
 */
function dropTarget(column: HTMLElement, y: number, draggedId: string): string | null {
  for (const card of column.querySelectorAll<HTMLElement>("[data-board-card]")) {
    if (card.dataset.boardCard === draggedId) continue;
    const box = card.getBoundingClientRect();
    if (y < box.top + box.height / 2) return card.dataset.boardCard ?? null;
  }
  return null;
}

/** Marks where a dragged card would land, in the gap between two cards; it takes no room of its own. */
function DropLine() {
  return (
    <div aria-hidden="true" className="pointer-events-none relative -my-1 h-0">
      <div className="absolute inset-x-1 -top-px h-0.5 rounded-full bg-accent" />
    </div>
  );
}
