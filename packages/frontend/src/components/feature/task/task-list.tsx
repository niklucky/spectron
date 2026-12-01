import { useEffect, useRef, useState, type ReactNode } from "react";
import { issueSnoozed, type IssueSettings } from "@spectron/shared";
import { ProjectMark } from "../project";
import { TaskFiltersSelect, type TaskFilters } from "./task-filters";
import { Icon } from "../../ui/icon";
import { IconButton } from "../../ui/button";
import { ListGroup } from "../../ui/list";
import { cn } from "../../ui/cn";
import { Spinner } from "../../ui/status";
import { TaskItem, taskActivityTime } from "./task-item";
import type { Project, TaskListItem } from "./types";
import { CustomSnoozeDialog, type SnoozeActions } from "./snooze";

type TaskListProps = {
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  project: string;
  projects: Project[];
  isFlow: boolean;
  /** Inside a project page: the page header carries the title and actions. */
  embedded?: boolean | undefined;
  headerLeading?: ReactNode;
  tasks: TaskListItem[];
  selectedId: string;
  query: string;
  searchOpen: boolean;
  filter: TaskFilters;
  settings: Record<string, IssueSettings>;
  onSearchToggle: () => void;
  onSearchClear: () => void;
  onQueryChange: (query: string) => void;
  onFilterChange: (filter: TaskFilters) => void;
  onClearFilters: () => void;
  onSelectTask: (id: string, project: string) => void;
  onNewTask: () => void;
  snoozeActions?: SnoozeActions | undefined;
  now?: number | undefined;
};

function groupLabel(value: string, now = new Date()): string {
  const date = new Date(value);
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day(now) - day(date)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "This week";
  return "Earlier";
}

type SnoozedSectionProps = {
  tasks: TaskListItem[];
  workspaceClock: number;
  renderTask: (item: TaskListItem, now: number) => ReactNode;
};

function SnoozedRows({ tasks, renderTask, workspaceClock }: SnoozedSectionProps) {
  const [countdownClock, setCountdownClock] = useState(Date.now);
  const now = Math.max(workspaceClock, countdownClock);
  useEffect(() => {
    const minute = 60_000;
    const hour = 60 * minute;
    let next = Infinity;
    for (const task of tasks) {
      if (!task.snooze?.until) continue;
      const until = Date.parse(task.snooze.until);
      const remaining = until - now;
      if (remaining <= minute) continue; // The workspace handles expiry after the final minute.
      const nextChange = remaining > hour
        ? until - hour
        : until - (Math.ceil(remaining / minute) - 1) * minute;
      next = Math.min(next, nextChange);
    }
    // The workspace clock already refreshes timed snoozes at least once an hour.
    if (next > now + hour) return;
    const timer = window.setTimeout(() => setCountdownClock(Date.now()), Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [tasks, now]);
  return tasks.map((item) => renderTask(item, now));
}

/** Rows rendered per step; the list grows as its end scrolls into view. */
export const taskListPageSize = 50;
const formatCount = new Intl.NumberFormat();

type ListProgressProps = {
  shown: number;
  total: number;
  root: HTMLElement | null;
  onMore: () => void;
};

/** End of a paged list: how much is shown, and the trigger that shows the next page. */
function ListProgress({ shown, total, root, onMore }: ListProgressProps) {
  const sentinel = useRef<HTMLParagraphElement>(null);
  const more = useRef(onMore);
  more.current = onMore;
  const remaining = total - shown;
  useEffect(() => {
    const node = sentinel.current;
    if (!node || remaining <= 0) return;
    // A fresh observer per page: it reports at once, so a screen taller than a page keeps filling.
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => { if (active && entries.some((entry) => entry.isIntersecting)) more.current(); },
      { root, rootMargin: "0px 0px 400px 0px" },
    );
    observer.observe(node);
    // Entries queued before disconnect must not page a list that has since changed.
    return () => { active = false; observer.disconnect(); };
  }, [root, shown, remaining]);
  if (total <= taskListPageSize) return null;
  return (
    <p ref={sentinel} className="flex items-center justify-center gap-2 px-4 pt-3 pb-1 text-sm text-ink-3 tabular-nums" role="status">
      {remaining > 0 ? (
        <>
          <span aria-hidden className="flex"><Spinner size={12} /></span>
          {formatCount.format(shown)} of {formatCount.format(total)}. Loading{" "}
          {formatCount.format(Math.min(taskListPageSize, remaining))} more…
        </>
      ) : (
        <>All {formatCount.format(total)} loaded</>
      )}
    </p>
  );
}

type SnoozedDisclosureProps = SnoozedSectionProps & {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
};

/** The open state lives with the list: a new list remounts its scroller, Snoozed included. */
function SnoozedSection({ expanded, onExpandedChange, ...props }: SnoozedDisclosureProps) {
  return (
    <details
      open={expanded}
      onToggle={(event) => onExpandedChange(event.currentTarget.open)}
      className="group/snoozed mt-auto pt-2"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-ink-2 hover:bg-surface-2 [&::-webkit-details-marker]:hidden">
        Snoozed
        <span className="ml-auto font-normal tabular-nums">{props.tasks.length}</span>
        <Icon name="chevron-right" size={12} className="group-open/snoozed:rotate-90" />
      </summary>
      {expanded && <SnoozedRows {...props} />}
    </details>
  );
}

export function TaskList({
  loading = false,
  error = "",
  onRetry,
  project,
  projects,
  isFlow,
  embedded = false,
  headerLeading,
  tasks,
  selectedId,
  query,
  searchOpen,
  filter,
  settings,
  onSearchToggle,
  onSearchClear,
  onQueryChange,
  onFilterChange,
  onClearFilters,
  onSelectTask,
  onNewTask,
  snoozeActions,
  now = Date.now(),
}: TaskListProps) {
  const current = projects.find((p) => p.id === project);
  const projectName = current?.name || "Project";
  const filtered =
    !!query ||
    filter.values.length > 0 ||
    !!filter.typeIds?.length ||
    filter.deleted ||
    !!filter.projectIds?.length ||
    !!filter.dateFrom ||
    !!filter.dateTo;
  // Lives here, not in the row: a row can leave the list (its snooze ends) while the form is open.
  const [customSnooze, setCustomSnooze] = useState<TaskListItem | null>(null);
  const activeTasks: TaskListItem[] = [];
  const snoozedTasks: TaskListItem[] = [];
  for (const item of tasks) {
    if (isFlow && issueSnoozed(item, now)) snoozedTasks.push(item);
    else activeTasks.push(item);
  }
  const renderTask = (item: TaskListItem, rowClock = now) => (
    <TaskItem
      key={item.id}
      isFlow={isFlow}
      item={item}
      project={projects.find((p) => p.id === item.project)!}
      selectedId={selectedId}
      onSelect={onSelectTask}
      now={rowClock}
      snoozeActions={isFlow ? snoozeActions : undefined}
      onCustomSnooze={() => setCustomSnooze(item)}
    />
  );
  // Start over from the first page whenever the list is narrowed or swapped.
  // Flow spans projects: opening an issue moves `project` without changing the list.
  const listKey = JSON.stringify([isFlow, isFlow ? "" : project, query, filter]);
  const [paging, setPaging] = useState({ key: listKey, limit: taskListPageSize, revealedId: "" });
  const sameList = paging.key === listKey;
  // An issue opened by a link further down shows its row once, when it first
  // appears in the list. One that stays open while the list changes doesn't undo the reset.
  const selectedIndex = activeTasks.findIndex((item) => item.id === selectedId);
  const reveal = selectedIndex >= 0 && selectedId !== paging.revealedId;
  const revealed = reveal ? Math.ceil((selectedIndex + 1) / taskListPageSize) * taskListPageSize : 0;
  const limit = Math.max(sameList ? paging.limit : taskListPageSize, revealed);
  // The mark belongs to the open issue: closing it lets a reopen reveal the row again.
  const revealedId = selectedIndex >= 0 || paging.revealedId === selectedId ? selectedId : "";
  // Store resets and revealed pages, so the window only grows until the list changes.
  if (!sameList || paging.limit !== limit || paging.revealedId !== revealedId)
    setPaging({ key: listKey, limit, revealedId });
  const shownTasks = activeTasks.slice(0, limit);
  const showMore = () => setPaging({ key: listKey, limit: limit + taskListPageSize, revealedId });
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  let lastGroup = "";
  return (
    <section
      className="task-panel flex min-w-0 flex-col border-r border-line bg-surface"
      aria-label={isFlow ? "Flow tasks" : `${projectName} tasks`}
    >
      {!embedded && <header className="flex items-center gap-2 px-3.5 pt-3.5 pb-2 pl-4">
        {headerLeading}
        <h1 className="flex min-w-0 flex-1 items-center gap-2 text-base font-semibold tracking-[-0.015em]">
          {!isFlow && current && <ProjectMark project={current} size="md" />}
          <span className="truncate">{isFlow ? "Flow" : projectName}</span>
        </h1>
        <IconButton
          icon="search"
          label="Search tasks"
          aria-expanded={searchOpen}
          active={searchOpen}
          onClick={onSearchToggle}
        />
        <IconButton
          icon="plus"
          label="New task"
          onClick={onNewTask}
          className="bg-ink text-surface hover:not-disabled:bg-ink hover:not-disabled:text-surface hover:not-disabled:opacity-90"
        />
      </header>}
      {searchOpen && (
        <div className={cn("mx-3.5 mb-2.5 flex h-8 items-center gap-2 rounded-md bg-surface-2 px-2.5 text-ink-2 focus-within:bg-surface focus-within:shadow-[inset_0_0_0_1px_var(--sp-line)]", embedded && "mt-2.5")}>
          <Icon name="search" size={14} />
          <input
            autoFocus
            placeholder="Search tasks…"
            aria-label="Search tasks"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-3"
          />
          <IconButton icon="close" label="Clear search" size="sm" onClick={onSearchClear} />
        </div>
      )}
      <div className={cn("flex items-center gap-1 px-3.5 pb-2.5 pl-4", embedded && !searchOpen && "pt-2.5")}>
        <TaskFiltersSelect
          isFlow={isFlow}
          value={filter}
          onChange={onFilterChange}
          projects={isFlow ? projects : projects.filter((p) => p.id === project)}
          settings={settings}
        />
        <span className="ml-auto text-sm text-ink-3 tabular-nums">{activeTasks.length}</span>
      </div>
      {/* A new list gets a new scroller: it starts at the top, even while hidden on mobile. */}
      <div key={listKey} ref={setScroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-4 [&>*]:shrink-0">
        {loading && (
          <p className="px-4 py-10 text-center text-base text-ink-2" role="status">
            Loading issues…
          </p>
        )}
        {error && (
          <p className="px-4 py-10 text-center text-base text-ink-2" role="alert">
            {error}{" "}
            <button type="button" className="underline" onClick={onRetry}>
              Retry
            </button>
          </p>
        )}
        {shownTasks.map((item) => {
          const group = groupLabel(taskActivityTime(item));
          const showGroup = group !== lastGroup;
          lastGroup = group;
          return (
            <div key={item.id}>
              {showGroup && <ListGroup>{group}</ListGroup>}
              {renderTask(item)}
            </div>
          );
        })}
        <ListProgress shown={shownTasks.length} total={activeTasks.length} root={scroller} onMore={showMore} />
        {snoozedTasks.length > 0 && (
          <SnoozedSection
            workspaceClock={now}
            tasks={snoozedTasks}
            renderTask={renderTask}
            expanded={snoozedOpen}
            onExpandedChange={setSnoozedOpen}
          />
        )}
        {!loading && !error && !tasks.length && (
          <div className="px-4 py-10 text-center text-base text-ink-2">
            {filtered ? (
              <>
                No tasks found.
                <button type="button" className="mx-auto mt-3 block underline" onClick={onClearFilters}>
                  Clear filters
                </button>
              </>
            ) : (
              <>
                No tasks yet.
                <button type="button" className="mx-auto mt-3 block underline" onClick={onNewTask}>
                  Create a task
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {customSnooze && snoozeActions && (
        <CustomSnoozeDialog
          onClose={() => setCustomSnooze(null)}
          onSnooze={(until) => {
            setCustomSnooze(null);
            void snoozeActions.snooze(customSnooze.projectId, customSnooze.id, until);
          }}
        />
      )}
    </section>
  );
}
