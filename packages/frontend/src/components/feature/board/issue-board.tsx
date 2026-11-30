import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { IssueSettings, IssueState, IssueTrigger } from "@spectron/shared";
import { IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { PageToolbar } from "../../ui/page-shell";
import { StatusDot } from "../../ui/status";
import { cn } from "../../ui/cn";
import { TaskFiltersSelect, type TaskFilters } from "../task/task-filters";
import type { Project, TaskListItem } from "../task/types";
import { BoardCard } from "./board-card";

/** Columns follow the workflow, not the order states were created in. */
const triggerOrder: Record<IssueTrigger, number> = {
  opened: 0,
  in_progress: 1,
  blocked: 2,
  finished: 3,
  cancelled: 4,
};
const closedTrigger = (trigger: IssueTrigger) => trigger === "finished" || trigger === "cancelled";
const dragType = "application/x-spectron-issue";
/** Width of the open issue's panel; it takes the whole board when the board is narrower. */
const peekWidth = 680;

export type IssueBoardProps = {
  project: Project;
  /** The project's issues after search and filters, most recent activity first. */
  tasks: TaskListItem[];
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
  onNewIssue: (stateId: string) => void;
  onError?: ((message: string) => void) | undefined;
  /** The open issue, shown over the right side of the board. */
  peek?: ReactNode;
  onClosePeek?: (() => void) | undefined;
};

/**
 * Kanban view of one project: a column per state, cards moved between columns
 * by dragging. Finished and cancelled columns only show their latest issues.
 */
export function IssueBoard({
  project,
  tasks,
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
  onNewIssue,
  onError,
  peek,
  onClosePeek,
}: IssueBoardProps) {
  // Cards move at once; the saved issue replaces the override when it arrives.
  const [moves, setMoves] = useState<Record<string, string>>({});
  const [drag, setDrag] = useState<{ id: string; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, number>>({});
  useEffect(() => setRevealed({}), [project.id, doneLimit]);

  const filtered =
    !!query ||
    filter.values.length > 0 ||
    !!filter.typeIds?.length ||
    filter.deleted ||
    !!filter.dateFrom ||
    !!filter.dateTo;

  const columns = useMemo(() => {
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
      .sort((a, b) => triggerOrder[a.trigger] - triggerOrder[b.trigger] || a.position - b.position)
      // A card that was just dropped lands on top, where its new activity will keep it.
      .map((state) => ({ state, items: [...(moved.get(state.id) ?? []), ...(byState.get(state.id) ?? [])] }))
      // A search is about finding cards: columns without a match step aside so the matches sit together.
      .filter((column) => !query || column.items.length > 0);
  }, [tasks, moves, settings?.states, filter.field, filter.values, query]);

  const move = (id: string, stateId: string) => {
    const item = tasks.find((task) => task.id === id);
    if (!item || item.deletedAt || (moves[id] ?? item.stateId) === stateId) return;
    setMoves((previous) => ({ ...previous, [id]: stateId }));
    onMove(item, stateId)
      .catch((cause: unknown) => onError?.(cause instanceof Error ? cause.message : "Could not move the issue."))
      .finally(() =>
        setMoves((previous) => {
          if (previous[id] !== stateId) return previous;
          const { [id]: _done, ...rest } = previous;
          return rest;
        }),
      );
  };

  const open = !!peek;
  useEffect(() => {
    if (!open || !onClosePeek) return;
    // Menus, dialogs and the attachment viewer take Escape first. They may close
    // before the event reaches the window, so look for them on the way down.
    let layered = false;
    const capture = (event: KeyboardEvent) => {
      if (event.key === "Escape") layered = !!document.querySelector("dialog[open], [aria-modal='true'], :popover-open");
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || layered) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']")) return;
      onClosePeek();
    };
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", keydown);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", keydown);
    };
  }, [open, onClosePeek]);

  const body = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The control used last outside the panel: a card, a column's "+", the header's New issue.
  // Focus returns to it when the panel closes.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const track = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // Asked of the DOM, not the ref: a field that takes focus as the panel mounts does so before the ref is set.
      if (target.closest("[data-board-panel]")) return;
      // Safari doesn't focus a button on click, so a press counts as well as focus.
      const control = event.type === "focusin" ? target : target.closest("button, a[href], input, select, textarea, [tabindex]");
      if (control instanceof HTMLElement) opener.current = control;
    };
    document.addEventListener("focusin", track);
    document.addEventListener("pointerdown", track, true);
    return () => {
      document.removeEventListener("focusin", track);
      document.removeEventListener("pointerdown", track, true);
    };
  }, []);
  // Keyboard focus follows the issue into the panel, so Tab doesn't walk the cards under it.
  useEffect(() => {
    if (open && !panel.current?.contains(document.activeElement)) panel.current?.focus();
  }, [open, selectedId]);
  useEffect(() => {
    if (!open) return;
    // Runs after the commit that closed the panel, when the board is no longer inert.
    return () => {
      if (opener.current?.isConnected) opener.current.focus();
    };
  }, [open]);
  // On a narrow board the panel covers everything behind it, which is then out of reach, not just out of sight.
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const element = body.current;
    if (!open || !element) return;
    const measure = () => setNarrow(element.clientWidth <= peekWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open]);
  const covered = open && narrow;

  const shown = columns.reduce((sum, column) => sum + column.items.length, 0);
  return (
    <>
      <PageToolbar
        trailing={
          <span className="px-1 text-sm text-ink-3 tabular-nums">
            {shown} {shown === 1 ? "issue" : "issues"}
          </span>
        }
      >
        <TaskFiltersSelect
          isFlow={false}
          emptyLabel="Filter"
          value={filter}
          onChange={onFilterChange}
          projects={[project]}
          settings={settings ? { [project.id]: settings } : {}}
        />
        <label
          className={cn(
            "flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-0.5 pl-2 text-ink-3 transition-[width,background-color] hover:bg-surface-2 focus-within:bg-surface-2 focus-within:text-ink-2",
            // Quiet until used: it widens on focus and stays wide while it holds a query.
            query ? "w-[min(260px,45vw)] bg-surface-2" : "w-[min(150px,32vw)] focus-within:w-[min(260px,45vw)]",
          )}
        >
          <Icon name="search" size={13} />
          <input
            type="search"
            placeholder="Quick search"
            aria-label="Search issues on the board"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              // First Escape clears the query, the next one leaves the field.
              if (query) onQueryChange("");
              else event.currentTarget.blur();
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
          />
          {query && <IconButton icon="close" label="Clear search" size="sm" onClick={() => onQueryChange("")} />}
        </label>
      </PageToolbar>
      <div ref={body} className="relative flex min-h-0 min-w-0 flex-1">
        {/* Everything the open issue can cover, so it goes inert as one. */}
        <div inert={covered} className="relative flex min-h-0 min-w-0 flex-1">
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
          <div
            className="flex min-h-0 min-w-0 flex-1 snap-x scroll-px-3 gap-3 overflow-x-auto overflow-y-hidden p-3 max-[700px]:snap-mandatory"
            onClick={(event) => {
              // A click on the board itself, not on a card or control, puts the open issue away.
              if (peek && !(event.target as Element).closest("[data-board-card], button, a, input")) onClosePeek?.();
            }}
          >
            {columns.map(({ state, items }) => (
              <BoardColumn
                key={state.id}
                state={state}
                items={items}
                settings={settings}
                limit={closedTrigger(state.trigger) ? doneLimit + (revealed[state.id] ?? 0) : Infinity}
                step={doneLimit}
                selectedId={selectedId}
                dragId={drag?.id ?? null}
                target={over === state.id && drag?.from !== state.id}
                pending={moves}
                onShowMore={(count) => setRevealed((previous) => ({ ...previous, [state.id]: (previous[state.id] ?? 0) + count }))}
                onOpen={onOpen}
                onNewIssue={() => onNewIssue(state.id)}
                onDragStart={(item, event) => {
                  event.dataTransfer.setData(dragType, item.id);
                  event.dataTransfer.effectAllowed = "move";
                  setDrag({ id: item.id, from: moves[item.id] ?? item.stateId });
                }}
                onDragEnd={() => {
                  setDrag(null);
                  setOver(null);
                }}
                onDragOver={(event) => {
                  if (!drag || state.deletedAt || !event.dataTransfer.types.includes(dragType)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (over !== state.id) setOver(state.id);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver((current) => (current === state.id ? null : current));
                }}
                onDrop={(event) => {
                  const id = event.dataTransfer.getData(dragType);
                  setDrag(null);
                  setOver(null);
                  if (!id || state.deletedAt) return;
                  event.preventDefault();
                  move(id, state.id);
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
            {/* Keeps the last column clear of the open issue when scrolled to the end. */}
            {peek && <div aria-hidden="true" className="w-[min(680px,100%)] shrink-0 max-[700px]:hidden" />}
          </div>
        )}
        {!loading && !error && filtered && !shown && columns.length > 0 && (
          <p className="pointer-events-none absolute inset-x-0 bottom-6 text-center text-sm text-ink-3">
            Nothing matches.{" "}
            <button type="button" className="pointer-events-auto underline" onClick={onClearFilters}>
              Clear filters
            </button>
          </p>
        )}
        </div>
        {peek && (
          <div ref={panel} data-board-panel tabIndex={-1} className="absolute inset-y-0 right-0 z-20 flex w-[min(680px,100%)] border-l border-line bg-surface shadow-pop outline-none [&>*]:min-w-0 [&>*]:flex-1">
            {peek}
          </div>
        )}
      </div>
    </>
  );
}

function BoardColumn({
  state,
  items,
  settings,
  limit,
  step,
  selectedId,
  dragId,
  target,
  pending,
  onShowMore,
  onOpen,
  onNewIssue,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  state: IssueState;
  items: TaskListItem[];
  settings: IssueSettings | undefined;
  limit: number;
  step: number;
  selectedId: string;
  dragId: string | null;
  /** A card from another column is over this one. */
  target: boolean;
  pending: Record<string, string>;
  onShowMore: (count: number) => void;
  onOpen: (id: string) => void;
  onNewIssue: () => void;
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
      aria-label={`${state.name}, ${items.length} ${items.length === 1 ? "issue" : "issues"}`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        "group/column flex h-full w-[min(288px,calc(100vw-96px))] shrink-0 snap-start flex-col rounded-xl transition-[box-shadow,background-color]",
        target ? "bg-accent-soft shadow-[inset_0_0_0_1.5px_var(--sp-accent)]" : "bg-surface-2",
      )}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 pr-1.5 pl-3">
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
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2 [&>*]:shrink-0">
        {visible.map((item) => (
          <BoardCard
            key={item.id}
            item={item}
            settings={settings}
            closed={closed}
            selected={selectedId === item.id}
            dragging={dragId === item.id}
            // A card waits for its last move to be saved before it can move again.
            draggable={!item.deletedAt && !(item.id in pending)}
            onOpen={() => onOpen(item.id)}
            onDragStart={(event) => onDragStart(item, event)}
            onDragEnd={onDragEnd}
          />
        ))}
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
