import { useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import {
  SPRINT_GOAL_MAX_LENGTH,
  SPRINT_NAME_MAX_LENGTH,
  compareSprints,
  type IssueSettings,
  type Sprint,
  type SprintBurndown,
} from "@spectron/shared";
import { Button } from "../../ui/button";
import { Dialog, DialogFooter } from "../../ui/dialog";
import { Icon } from "../../ui/icon";
import { Field, Input, Select, Textarea } from "../../ui/input";
import { Menu } from "../../ui/menu";
import { EmptyState } from "../../ui/page-shell";
import { PeekFrame } from "../../ui/peek";
import { cn } from "../../ui/cn";
import { SprintDot } from "../task/issue-sprints";
import { QuickSearch } from "../task/quick-search";
import { SprintBurndownPanel } from "./sprint-burndown";
import { sprintDateInput, sprintDateValue, sprintPeriod } from "./sprint-format";
import { AssigneeStack, SprintIssueList, issueDragType } from "./sprint-issues";
import {
  carriedTo,
  closedSprintIssues,
  estimateLabel,
  hoursLabel,
  issuesBySprint,
  movedSprintIds,
  sortSprintIssues,
  sortUnplanned,
  sprintResult,
  sprintStats,
  triggersOf,
  unplannedIssues,
  type SprintIssue,
  type SprintStats,
} from "./sprint-model";

export type SprintActions = {
  save: (input: { id?: string; name: string; goal: string; startAt: string | null; endAt: string | null }) => Promise<void>;
  start: (id: string) => Promise<void>;
  /** Resolves with how many unfinished issues were carried over. */
  close: (id: string, moveOpenTo: string | null) => Promise<number>;
  remove: (id: string) => Promise<void>;
  /** Null for a sprint that hasn't started. */
  burndown: (id: string) => Promise<SprintBurndown | null>;
};

/** Closed sprints shown before "Show all": a long-lived project has hundreds. */
const CLOSED_SHOWN = 8;
/** Unplanned issues shown at a time: a backlog can run to hundreds. */
const UNPLANNED_STEP = 50;
/** The page is this wide before the unplanned issues get a column of their own. */
const TWO_COLUMNS_FROM = 1500;
/** Names the list of unplanned issues as a place to drop an issue. */
const UNPLANNED = "unplanned";
type Progress = Pick<SprintStats, "total" | "done" | "open" | "estimate" | "estimateDone">;
type Editing = { sprint: Sprint | null };
const noStats = sprintStats([], () => undefined);

/**
 * A project's sprints as a planning view: the running one, what is planned
 * next, the closed ones, and the open issues that are in no sprint yet.
 *
 * A sprint's row shows who works in it, how much is estimated and how far it
 * is; opened, it shows its totals, its burndown and its issues. A closed sprint
 * is a record: it counts what was done by the time it was closed, lists that
 * first, and what was not done after it, stepped back. Issues are dragged from
 * one sprint to another, into a sprint from the unplanned ones, and back. On a
 * wide page the unplanned issues stand beside the sprints. An issue opens over
 * the page.
 */
export function SprintsPage({
  query,
  onQueryChange,
  sprints,
  issues,
  settings,
  loading,
  actions,
  selectedId = "",
  onOpen,
  onOpenIssue,
  onMoveIssue,
  onNotice,
  peek,
  onClosePeek,
}: {
  /** Quick search within issues that have no sprint. */
  query: string;
  onQueryChange: (value: string) => void;
  sprints: Sprint[];
  /** The project's issues that are not deleted. */
  issues: SprintIssue[];
  settings: IssueSettings | undefined;
  loading: boolean;
  actions: SprintActions;
  selectedId?: string | undefined;
  /** Shows the sprint in the issue list. */
  onOpen: (sprint: Sprint) => void;
  onOpenIssue: (id: string) => void;
  /** Saves the issue's sprints after a drag; rejects when it could not, and the issue returns to where it was. */
  onMoveIssue: (issue: SprintIssue, sprintIds: string[]) => Promise<void>;
  onNotice: (message: string) => void;
  /** The open issue, shown over the right side of the page. */
  peek?: ReactNode;
  onClosePeek?: (() => void) | undefined;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [closing, setClosing] = useState<Sprint | null>(null);
  const [deleting, setDeleting] = useState<Sprint | null>(null);
  const [allClosed, setAllClosed] = useState(false);
  const [busy, setBusy] = useState("");
  // Which sprints are open; the running one is until it is folded.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // Issues move at once; the saved issue replaces the override when it arrives.
  const [moves, setMoves] = useState<Record<string, string[]>>({});
  const [drag, setDrag] = useState<{ id: string; from: string | null } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [unplannedShown, setUnplannedShown] = useState(UNPLANNED_STEP);
  const view = useRef<HTMLDivElement>(null);
  const [twoColumns, setTwoColumns] = useState(false);
  useLayoutEffect(() => {
    const element = view.current;
    if (!element) return;
    const measure = () => setTwoColumns(element.clientWidth >= TWO_COLUMNS_FROM);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const live = useMemo(() => sprints.filter((sprint) => !sprint.deletedAt).sort(compareSprints), [sprints]);
  const current = useMemo(
    () => issues.map((issue) => (moves[issue.id] ? { ...issue, sprintIds: moves[issue.id]! } : issue)),
    [issues, moves],
  );
  const triggerOf = useMemo(() => triggersOf(settings), [settings]);
  // A line names its parent, which may be in another sprint or in none.
  const parents = useMemo(() => new Map(issues.map((issue) => [issue.id, issue])), [issues]);
  const bySprint = useMemo(() => {
    const lists = issuesBySprint(current);
    for (const [id, list] of lists) lists.set(id, sortSprintIssues(list, settings));
    return lists;
  }, [current, settings]);
  const stats = useMemo(
    () => new Map([...bySprint].map(([id, list]) => [id, sprintStats(list, triggerOf, id)])),
    [bySprint, triggerOf],
  );
  // What each sprint's burndown was drawn from, as saved: an issue being moved changes it only once the move is stored.
  const saved = useMemo(
    () => new Map([...issuesBySprint(issues)].map(([id, list]) => [id, list.map((issue) => `${issue.id}:${issue.stateId}`).sort().join(",")])),
    [issues],
  );
  const unplanned = useMemo(() => sortUnplanned(unplannedIssues(current, live, triggerOf), settings), [current, live, triggerOf, settings]);
  const unplannedStats = useMemo(() => sprintStats(unplanned, triggerOf), [unplanned, triggerOf]);
  const text = query.trim().toLowerCase();
  // Typing an epic's key or title finds its sub-issues too.
  const searched = (issue: SprintIssue) => {
    const parent = issue.parentId ? parents.get(issue.parentId) : undefined;
    return `${issue.key} ${issue.title} ${parent ? `${parent.key} ${parent.title}` : ""}`.toLowerCase();
  };
  const unplannedMatches = text ? unplanned.filter((issue) => searched(issue).includes(text)) : unplanned;
  const pending = useMemo(() => new Set(Object.keys(moves)), [moves]);
  const active = live.filter((sprint) => sprint.state === "active");
  const planned = live.filter((sprint) => sprint.state === "planned");
  const closed = live.filter((sprint) => sprint.state === "closed");
  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await action();
    } catch (cause) {
      onNotice(cause instanceof Error ? cause.message : "Could not update the sprint.");
    } finally {
      setBusy("");
    }
  };

  /** What the dragged issue's sprints become when it is dropped on `to`; null when the drop changes nothing. */
  const dropOutcome = (id: string, from: string | null, to: string | null) => {
    const issue = current.find((item) => item.id === id);
    return issue && !(id in moves) ? movedSprintIds(issue.sprintIds, from, to, live) : null;
  };
  const move = (id: string, from: string | null, to: string | null) => {
    const sprintIds = dropOutcome(id, from, to);
    const issue = issues.find((item) => item.id === id);
    if (!sprintIds || !issue) return;
    setMoves((previous) => ({ ...previous, [id]: sprintIds }));
    onMoveIssue(issue, sprintIds)
      .catch((cause: unknown) => onNotice(cause instanceof Error ? cause.message : "Could not move the issue."))
      .finally(() =>
        setMoves((previous) => {
          if (previous[id] !== sprintIds) return previous;
          const { [id]: _done, ...rest } = previous;
          return rest;
        }),
      );
  };
  /** Makes an element a place to drop an issue: a sprint by its id, or the unplanned list. */
  const dropZone = (key: string, to: string | null) => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!drag || !event.dataTransfer.types.includes(issueDragType) || !dropOutcome(drag.id, drag.from, to)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (over !== key) setOver(key);
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver((now) => (now === key ? null : now));
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      const id = event.dataTransfer.getData(issueDragType);
      const from = drag?.from ?? null;
      setDrag(null);
      setOver(null);
      if (!id || !drag) return;
      event.preventDefault();
      move(id, from, to);
    },
  });
  const dragFrom = (from: string | null) => (issue: SprintIssue, event: DragEvent<HTMLElement>) => {
    event.dataTransfer.setData(issueDragType, issue.id);
    event.dataTransfer.effectAllowed = "move";
    setDrag({ id: issue.id, from });
  };
  const endDrag = () => {
    setDrag(null);
    setOver(null);
  };
  const dropTarget = "bg-accent-soft shadow-[inset_0_0_0_1.5px_var(--sp-accent)]";

  const row = (sprint: Sprint) => {
    const list = bySprint.get(sprint.id) ?? [];
    const numbers = stats.get(sprint.id) ?? noStats;
    const period = sprintPeriod(sprint);
    const open = expanded[sprint.id] ?? sprint.state === "active";
    const toggle = () => setExpanded((previous) => ({ ...previous, [sprint.id]: !open }));
    const takesIssues = sprint.state !== "closed";
    const counted = numbers.total - numbers.cancelled;
    const past = sprint.state === "closed";
    const record = past && open ? closedSprintIssues(list, sprint.id, triggerOf) : { done: [], notDone: [] };
    const issueList = (items: SprintIssue[]) => (
      <SprintIssueList
        issues={items}
        parents={parents}
        settings={settings}
        selectedId={selectedId}
        draggingId={drag?.id ?? null}
        pending={pending}
        resultOf={past ? (issue) => sprintResult(issue, triggerOf, sprint.id) : undefined}
        carriedTo={past ? (issue) => (sprintResult(issue, triggerOf, sprint.id).outcome === "open" ? carriedTo(issue, sprint, live) : undefined) : undefined}
        onOpen={onOpenIssue}
        onDragStart={dragFrom(sprint.id)}
        onDragEnd={endDrag}
      />
    );
    return (
      <li
        key={sprint.id}
        data-sprint={sprint.id}
        {...(takesIssues ? dropZone(sprint.id, sprint.id) : {})}
        className={cn("hairline-b transition-colors first:rounded-t-xl last:rounded-b-xl last:border-b-0", over === sprint.id && dropTarget)}
      >
        <div className="group flex min-h-12 cursor-pointer items-center gap-3 px-3 py-2" onClick={toggle}>
          <Icon name="chevron-right" size={14} className={cn("shrink-0 text-ink-3 transition-transform", open && "rotate-90")} />
          <SprintDot state={sprint.state} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-baseline gap-2">
              <button
                type="button"
                aria-expanded={open}
                className={cn("min-w-0 truncate rounded-sm text-left text-base font-medium", sprint.state === "closed" ? "text-ink-2" : "text-ink")}
                onClick={(event) => {
                  event.stopPropagation();
                  toggle();
                }}
              >
                {sprint.name}
              </button>
              {period && <span className="shrink-0 text-sm text-ink-3 @max-[520px]/sprints:hidden">{period}</span>}
            </div>
            {sprint.goal && <p className="truncate text-sm text-ink-3" title={sprint.goal}>{sprint.goal.replace(/\s+/g, " ")}</p>}
          </div>
          <AssigneeStack people={numbers.assignees} className="@max-[640px]/sprints:hidden" />
          {counted > 0 && (
            <span
              className="flex shrink-0 items-center gap-1 text-sm tabular-nums @max-[640px]/sprints:hidden"
              title={estimateTitle(numbers, sprint.state)}
            >
              <Icon name="clock" size={12} className="text-ink-3" />
              <EstimateSum stats={numbers} state={sprint.state} />
            </span>
          )}
          {/* What the sum leaves out matters while the sprint can still be planned. */}
          {takesIssues && <WithoutEstimate issues={numbers.withoutEstimate} onOpen={onOpenIssue} className="@max-[640px]/sprints:hidden" compact />}
          <SprintProgress stats={numbers} closed={sprint.state === "closed"} />
          {/* The controls act on the sprint; they don't fold it. */}
          <span className="flex shrink-0 items-center gap-3" onClick={(event) => event.stopPropagation()}>
            {sprint.state === "planned" && (
              <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => void run(sprint.id, () => actions.start(sprint.id))}>Start</Button>
            )}
            {sprint.state === "active" && (
              <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => setClosing(sprint)}>Close</Button>
            )}
            <Menu
              label={`Actions for ${sprint.name}`}
              align="end"
              compact
              items={[
                { label: "Open in Issues", icon: "issues", onSelect: () => onOpen(sprint) },
                { label: "Edit", icon: "edit", onSelect: () => setEditing({ sprint }) },
                { label: "Delete", icon: "trash", danger: true, separator: true, onSelect: () => setDeleting(sprint) },
              ]}
            />
          </span>
        </div>
        {open && (
          <div className="pb-1.5">
            {/* A narrow row has no room for the people and the estimate: they open with the sprint. */}
            {counted > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2 text-sm text-ink-3 @min-[641px]/sprints:hidden">
                <AssigneeStack people={numbers.assignees} />
                {/* A started sprint has its estimate in the totals below. */}
                {sprint.state === "planned" && <span className="tabular-nums" title={estimateTitle(numbers)}>{estimateLabel(numbers.estimate)} estimated</span>}
                {takesIssues && <WithoutEstimate issues={numbers.withoutEstimate} onOpen={onOpenIssue} />}
              </div>
            )}
            {sprint.state !== "planned" && (
              <div className="px-3 pt-1 pb-3 @min-[640px]/sprints:pl-[52px]">
                {numbers.total > 0 && <SprintTotals stats={numbers} closed={sprint.state === "closed"} />}
                <SprintBurndownPanel sprint={sprint} version={burndownVersion(sprint, saved.get(sprint.id))} load={actions.burndown} />
              </div>
            )}
            {list.length ? (
              sprint.state === "closed" ? (
                <>
                  {record.done.length > 0 && issueList(record.done)}
                  {record.notDone.length > 0 && (
                    <>
                      <h3 className="mt-3 mb-1 px-3 text-xs font-medium text-ink-3 @min-[640px]/sprints:pl-[52px]">
                        Not done<span className="ml-1.5 tabular-nums">{record.notDone.length}</span>
                      </h3>
                      {issueList(record.notDone)}
                    </>
                  )}
                </>
              ) : issueList(list)
            ) : (
              <p className="px-3 pt-1 pb-2.5 text-sm text-ink-3 @min-[640px]/sprints:pl-[52px]">
                No issues in this sprint.{takesIssues ? " Drag issues here to plan them." : ""}
              </p>
            )}
          </div>
        )}
      </li>
    );
  };
  const group = (title: string, items: Sprint[], more?: ReactNode) =>
    items.length > 0 && (
      <section>
        <h2 className="label-caps mb-1 px-3">{title}<span className="ml-1.5 text-ink-3 tabular-nums">{items.length}</span></h2>
        <ul className="m-0 list-none rounded-xl p-0 hairline">{(title === "Closed" && !allClosed ? items.slice(0, CLOSED_SHOWN) : items).map(row)}</ul>
        {more}
      </section>
    );
  const sprintGroups = {
    active: group("Active", active),
    planned: group("Planned", planned),
    closed: group("Closed", closed, closed.length > CLOSED_SHOWN && !allClosed && (
      <button type="button" className="mt-1.5 px-3 text-sm text-ink-3 hover:text-ink" onClick={() => setAllClosed(true)}>
        Show all {closed.length}
      </button>
    )),
  };
  const unplannedVisible = unplannedMatches.slice(0, unplannedShown);
  const unplannedSection = (
    <section aria-label="Issues in no sprint" className={cn("flex flex-col", twoColumns ? "min-h-0 flex-1" : "shrink-0")}>
      {/* Beside the sprints, its heading stands level with theirs. */}
      <div className={cn("mb-1 flex min-h-7 items-center gap-3 pr-1 pl-3", twoColumns && "-mt-[5px]")}>
        <h2 className="label-caps shrink-0">No sprint<span className="ml-1.5 text-ink-3 tabular-nums">{unplanned.length}</span></h2>
        {unplanned.length > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-xs text-ink-3 tabular-nums" title={estimateTitle(unplannedStats)}>
            <Icon name="clock" size={11} />
            {estimateLabel(unplannedStats.estimate)}
          </span>
        )}
        {(unplanned.length > 8 || query) && (
          <span className="ml-auto flex min-w-0">
            <QuickSearch value={query} onChange={(value) => { onQueryChange(value); setUnplannedShown(UNPLANNED_STEP); }} label="Search issues in no sprint" />
          </span>
        )}
      </div>
      <div
        {...dropZone(UNPLANNED, null)}
        className={cn(
          "rounded-xl py-1.5 transition-colors hairline",
          // Beside the sprints it has the height of the page; under the running sprint it keeps the planned ones in reach.
          twoColumns ? "min-h-0 flex-1 overflow-y-auto" : "max-h-[436px] overflow-y-auto",
          over === UNPLANNED && dropTarget,
        )}
      >
        {unplannedVisible.length ? (
          <SprintIssueList
            issues={unplannedVisible}
            parents={parents}
            settings={settings}
            selectedId={selectedId}
            draggingId={drag?.id ?? null}
            pending={pending}
            onOpen={onOpenIssue}
            onDragStart={dragFrom(null)}
            onDragEnd={endDrag}
          />
        ) : (
          <p className="px-3 py-2 text-sm text-ink-3">
            {text ? `Nothing matches “${query.trim()}”.` : "Every open issue is in a sprint. Drag an issue here to take it out of one."}
          </p>
        )}
        {unplannedMatches.length > unplannedVisible.length && (
          <p className="px-3 pt-2 pb-1 text-xs text-ink-3">
            <span className="tabular-nums">{unplannedVisible.length} of {unplannedMatches.length} shown</span>
            <span aria-hidden="true"> · </span>
            <button type="button" className="font-medium text-ink-2 hover:text-ink hover:underline" onClick={() => setUnplannedShown((shown) => shown + UNPLANNED_STEP)}>
              Show {Math.min(UNPLANNED_STEP, unplannedMatches.length - unplannedVisible.length)} more
            </button>
          </p>
        )}
      </div>
    </section>
  );
  return (
    <>
      <PeekFrame peek={peek} peekKey={selectedId} onClose={onClosePeek}>
        {/* Measured by what it holds: beside an open issue the page is as narrow as a phone's. */}
        <div ref={view} className="@container/sprints mr-[var(--peek-beside)] flex min-h-0 min-w-0 flex-1 flex-col">
          {loading && !live.length ? (
            <p role="status" className="px-6 py-10 text-center text-sm text-ink-3">Loading sprints…</p>
          ) : !live.length ? (
            <EmptyState
              icon="refresh"
              title="No sprints yet"
              description="Plan work in iterations: create a sprint, add issues to it, then start it."
              action={<Button variant="primary" icon="plus" onClick={() => setEditing({ sprint: null })}>New sprint</Button>}
            />
          ) : (
            <>
              <div className="flex shrink-0 items-center justify-between gap-3 px-4 pt-4 pb-1 @min-[640px]/sprints:px-6">
                <p className="min-w-0 text-sm text-ink-3">
                  {active.length ? "Drag issues between sprints, or into one from No sprint." : "No sprint is running. Start a planned one, or create the next."}
                </p>
                <Button variant="secondary" icon="plus" onClick={() => setEditing({ sprint: null })}>New sprint</Button>
              </div>
              {twoColumns ? (
                <div className="grid min-h-0 flex-1 grid-cols-2">
                  <div className="flex min-h-0 flex-col gap-6 overflow-y-auto py-4 pr-3 pl-6">
                    {sprintGroups.active}
                    {sprintGroups.planned}
                    {sprintGroups.closed}
                  </div>
                  <div className="flex min-h-0 flex-col py-4 pr-6 pl-3">{unplannedSection}</div>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-4 @min-[640px]/sprints:px-6">
                  {sprintGroups.active}
                  {unplannedSection}
                  {sprintGroups.planned}
                  {sprintGroups.closed}
                </div>
              )}
            </>
          )}
        </div>
      </PeekFrame>
      {editing && (
        <SprintDialog
          sprint={editing.sprint}
          onClose={() => setEditing(null)}
          onSave={async (input) => {
            await actions.save({ ...(editing.sprint ? { id: editing.sprint.id } : {}), ...input });
            setEditing(null);
          }}
        />
      )}
      {closing && (
        <CloseSprintDialog
          sprint={closing}
          stats={stats.get(closing.id) ?? noStats}
          targets={planned}
          onClose={() => setClosing(null)}
          onConfirm={async (moveOpenTo) => {
            const moved = await actions.close(closing.id, moveOpenTo);
            setClosing(null);
            const target = planned.find((sprint) => sprint.id === moveOpenTo);
            onNotice(moved && target ? `Sprint closed. ${moved} ${moved === 1 ? "issue" : "issues"} added to ${target.name}.` : "Sprint closed.");
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Delete sprint"
          confirm="Delete sprint"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await actions.remove(deleting.id);
            setDeleting(null);
          }}
        >
          <p className="text-ink-2">
            “{deleting.name}” will be removed.{" "}
            {(stats.get(deleting.id)?.total ?? 0) > 0
              ? `Its ${stats.get(deleting.id)!.total} ${stats.get(deleting.id)!.total === 1 ? "issue stays" : "issues stay"} in the project; they are only taken out of this sprint.`
              : "It has no issues."}
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

/** The estimate spelled out: the sum, also in hours once it reaches a day, how much of it is done, and how many issues it leaves out. */
function estimateTitle(stats: SprintStats, state: Sprint["state"] = "planned") {
  const counted = stats.total - stats.cancelled;
  const spelled = (seconds: number) => {
    const sum = estimateLabel(seconds), hours = hoursLabel(seconds);
    return `${sum}${hours !== sum && seconds ? ` (${hours})` : ""}`;
  };
  return [
    `Estimate: ${spelled(stats.estimate)} in ${counted - stats.unestimated} of ${counted} ${counted === 1 ? "issue" : "issues"}`,
    state !== "planned" && stats.estimate > 0 ? `${spelled(stats.estimateDone)} done, ${spelled(stats.estimateOpen)} ${state === "closed" ? "not done" : "left"}` : "",
    stats.unestimated ? `${stats.unestimated} without an estimate` : "",
  ].filter(Boolean).join(". ");
}

/** "1d 2h / 5d": the estimate that is done, of the sprint's; a planned sprint has only the sum. */
function EstimateSum({ stats, state }: { stats: SprintStats; state: Sprint["state"] }) {
  const split = state !== "planned" && stats.estimate > 0;
  return (
    <span className={stats.estimate ? "text-ink-2" : "text-ink-3"}>
      {split && <>{estimateLabel(stats.estimateDone)}<span className="sr-only"> done of </span><span aria-hidden="true" className="text-ink-3"> / </span></>}
      {estimateLabel(stats.estimate)}
      <span className="sr-only"> estimated</span>
    </span>
  );
}

/** What a started sprint held, and how much of it is done: in issues, and in their estimates. */
function SprintTotals({ stats, closed }: { stats: SprintStats; closed: boolean }) {
  const figures = [
    { label: "Done", issues: stats.done, estimate: stats.estimateDone, dot: "var(--sp-ok)" },
    { label: closed ? "Not done" : "Left", issues: stats.open, estimate: stats.estimateOpen, dot: "var(--sp-line-2)" },
    ...(stats.cancelled ? [{ label: "Cancelled", issues: stats.cancelled, estimate: null, dot: "" }] : []),
    { label: "Total", issues: stats.total, estimate: stats.estimate, dot: "" },
  ];
  return (
    <div className="mb-3">
      <dl className="m-0 flex flex-wrap gap-x-10 gap-y-3">
        {figures.map((figure) => (
          <div key={figure.label} className="flex flex-col">
            <dt className="flex items-center gap-1.5 text-xs text-ink-3">
              {figure.dot && <span aria-hidden="true" className="size-1.5 rounded-full" style={{ background: figure.dot }} />}
              {figure.label}
            </dt>
            <dd className="m-0 flex items-baseline gap-2 tabular-nums">
              <span className="text-lg font-semibold text-ink">{figure.issues}<span className="sr-only"> {figure.issues === 1 ? "issue" : "issues"}, </span></span>
              {figure.estimate !== null && stats.estimate > 0 && (
                <span className="text-sm text-ink-2" title={`${figure.estimate ? hoursLabel(figure.estimate) : "0h"} estimated`}>
                  {estimateLabel(figure.estimate)}<span className="sr-only"> estimated</span>
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {closed && stats.estimate > 0 && stats.unestimated > 0 && (
        <p className="mt-1.5 text-xs text-ink-3">{stats.unestimated} {stats.unestimated === 1 ? "issue" : "issues"} had no estimate.</p>
      )}
    </div>
  );
}

/**
 * "No estimate: SP-12, SP-15, +3": the issues a sprint's estimate leaves out,
 * each a way into the issue to give it one. `compact` is the sprint's row,
 * which keeps only the count where it has no room for the keys.
 */
function WithoutEstimate({ issues, onOpen, compact = false, className = "" }: {
  issues: SprintStats["withoutEstimate"];
  onOpen: (id: string) => void;
  compact?: boolean;
  className?: string;
}) {
  if (!issues.length) return null;
  const shown = issues.slice(0, 2), rest = issues.slice(2);
  return (
    // In a sprint's row a click folds the sprint; these open issues instead.
    <span className={cn("flex min-w-0 shrink-0 items-baseline gap-1 text-sm text-ink-3", className)} onClick={(event) => event.stopPropagation()}>
      {compact && (
        <span className="tabular-nums @min-[1001px]/sprints:hidden" title={issues.map((issue) => issue.key).join(", ")}>
          {issues.length} without estimate
        </span>
      )}
      <span className={cn("flex items-baseline gap-1", compact && "@max-[1000px]/sprints:hidden")}>
        <span>No estimate:</span>
        {shown.map((issue, index) => (
          <span key={issue.id} className="flex items-baseline">
            <button type="button" className="mono rounded-sm text-xs text-ink-2 hover:text-ink hover:underline" title={issue.title} onClick={() => onOpen(issue.id)}>
              {issue.key}
            </button>
            {(index < shown.length - 1 || rest.length > 0) && ","}
          </span>
        ))}
        {rest.length > 0 && <span className="tabular-nums" title={rest.map((issue) => issue.key).join(", ")}>+{rest.length}</span>}
      </span>
    </span>
  );
}

/** Changes whenever the sprint's burndown could: its dates, which issues are in it, or the status of one of them. */
const burndownVersion = (sprint: Sprint, issues = "") => [sprint.state, sprint.startAt, sprint.endAt, sprint.completedAt, issues].join("|");

/** "12 / 20" with a thin bar; a closed sprint shows what was finished in it. */
function SprintProgress({ stats, closed }: { stats: Progress; closed: boolean }) {
  if (!stats.total) return <span className="shrink-0 text-sm text-ink-3">No issues</span>;
  const share = Math.round((stats.done / stats.total) * 100);
  return (
    <span className="flex shrink-0 items-center gap-2 text-sm text-ink-2 tabular-nums" title={`${stats.done} of ${stats.total} issues done`}>
      <span className="h-1 w-16 overflow-hidden rounded-full bg-surface-3 @max-[520px]/sprints:hidden" aria-hidden="true">
        <span className="block h-full rounded-full" style={{ width: `${share}%`, background: closed ? "var(--sp-ink-3)" : "var(--sp-ok)" }} />
      </span>
      {stats.done} / {stats.total}
    </span>
  );
}

function SprintDialog({ sprint, onClose, onSave }: {
  sprint: Sprint | null;
  onClose: () => void;
  onSave: (input: { name: string; goal: string; startAt: string | null; endAt: string | null }) => Promise<void>;
}) {
  const [name, setName] = useState(sprint?.name ?? "");
  const [goal, setGoal] = useState(sprint?.goal ?? "");
  const [start, setStart] = useState(sprintDateInput(sprint?.startAt ?? null));
  const [end, setEnd] = useState(sprintDateInput(sprint?.endAt ?? null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const wrongDates = !!start && !!end && end < start;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim() || wrongDates) return;
    setBusy(true);
    setError("");
    try {
      await onSave({
        name: name.trim(),
        goal: goal.trim(),
        // An unchanged day keeps its exact time, so editing the name of a running sprint doesn't move its start.
        startAt: start === sprintDateInput(sprint?.startAt ?? null) ? sprint?.startAt ?? null : sprintDateValue(start, "start"),
        endAt: end === sprintDateInput(sprint?.endAt ?? null) ? sprint?.endAt ?? null : sprintDateValue(end, "end"),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the sprint.");
      setBusy(false);
    }
  };
  return (
    <Dialog title={sprint ? "Edit sprint" : "New sprint"} size="sm" onClose={() => { if (!busy) onClose(); }}>
      <form className="flex flex-col gap-3" onSubmit={(event) => void submit(event)}>
        <Field label="Name">
          <Input value={name} maxLength={SPRINT_NAME_MAX_LENGTH} placeholder="e.g. Sprint 12, or 14.12–18.12" required onChange={(event) => setName(event.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Start"><Input type="date" value={start} max={end || undefined} onChange={(event) => setStart(event.target.value)} /></Field>
          <Field label="End"><Input type="date" value={end} min={start || undefined} onChange={(event) => setEnd(event.target.value)} /></Field>
        </div>
        <Field label="Goal" hint="Optional. What this sprint should achieve.">
          <Textarea value={goal} rows={3} maxLength={SPRINT_GOAL_MAX_LENGTH} onChange={(event) => setGoal(event.target.value)} />
        </Field>
        {(wrongDates || error) && <p role="alert" className="text-sm text-bad">{wrongDates ? "The end is before the start." : error}</p>}
        <DialogFooter>
          <Button variant="ghost" type="button" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={busy || !name.trim() || wrongDates}>{sprint ? "Save" : "Create sprint"}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function CloseSprintDialog({ sprint, stats, targets, onClose, onConfirm }: {
  sprint: Sprint;
  stats: Progress;
  /** Planned sprints the unfinished issues can move to. */
  targets: Sprint[];
  onClose: () => void;
  onConfirm: (moveOpenTo: string | null) => Promise<void>;
}) {
  const [target, setTarget] = useState(targets[0]?.id ?? "");
  return (
    <ConfirmDialog title={`Close ${sprint.name}`} confirm="Close sprint" danger={false} onClose={onClose} onConfirm={() => onConfirm(stats.open && target ? target : null)}>
      <p className="text-ink-2">
        {stats.total
          ? `${stats.done} of ${stats.total} ${stats.total === 1 ? "issue is" : "issues are"} done${stats.open ? `, ${stats.open} ${stats.open === 1 ? "is" : "are"} not finished` : ""}.${stats.estimate ? ` That is ${estimateLabel(stats.estimateDone)} of the ${estimateLabel(stats.estimate)} estimated.` : ""}`
          : "This sprint has no issues."}{" "}
        Every issue stays in this sprint for the record.
      </p>
      {stats.open > 0 && (
        <Field label="Unfinished issues" className="mt-3" hint={targets.length ? undefined : "Create the next sprint first to move them into it."}>
          <Select value={target} onChange={(event) => setTarget(event.target.value)}>
            {targets.map((item) => <option key={item.id} value={item.id}>Also add to {item.name}</option>)}
            <option value="">Leave unplanned</option>
          </Select>
        </Field>
      )}
    </ConfirmDialog>
  );
}

function ConfirmDialog({ title, confirm, danger = true, onClose, onConfirm, children }: {
  title: string;
  confirm: string;
  danger?: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  children: React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Dialog title={title} size="sm" onClose={() => { if (!busy) onClose(); }}>
      {children}
      {error && <p role="alert" className="mt-3 text-sm text-bad">{error}</p>}
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button
          variant={danger ? "danger" : "primary"}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError("");
            onConfirm().catch((cause: unknown) => {
              setError(cause instanceof Error ? cause.message : "Something went wrong. Try again.");
              setBusy(false);
            });
          }}
        >
          {confirm}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
