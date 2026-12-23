import type { CSSProperties, DragEvent } from "react";
import { sprintOutcome, type IssueSettings, type Sprint, type SprintResult } from "@spectron/shared";
import { Avatar } from "../../ui/avatar";
import { Icon } from "../../ui/icon";
import { OptionMark } from "../../ui/option";
import { StatusDot } from "../../ui/status";
import { cn } from "../../ui/cn";
import { IssueTypeMark, type ParentRef } from "../task/issue-parent";
import { estimateLabel, type SprintAssignee, type SprintIssue } from "./sprint-model";

/** The drag payload: an issue's id, as on the board. */
export const issueDragType = "application/x-spectron-issue";

/** How an issue reads in a closed sprint when its status has moved on since. */
const pastStatus = {
  done: { trigger: "finished", label: "Done in this sprint" },
  open: { trigger: "opened", label: "Not done in this sprint" },
  cancelled: { trigger: "cancelled", label: "Cancelled in this sprint" },
} as const;

/**
 * Issues as a list: one line each, the way a planning list reads. Priority,
 * key and status open the line, the title takes the room, and tags, estimate
 * and assignee close it. Keys share a width so titles line up. A sub-issue
 * names its parent after the title, by type, key and title; a click on that
 * opens the parent.
 *
 * In a closed sprint a line shows how the issue stood when the sprint was
 * closed (`resultOf`), and an unfinished one can name the sprint it went on to.
 *
 * A line opens its issue. With `onDragStart` it can also be dragged to another
 * list.
 */
export function SprintIssueList({
  issues,
  parents,
  settings,
  selectedId,
  draggingId,
  pending,
  resultOf,
  carriedTo,
  onOpen,
  onDragStart,
  onDragEnd,
}: {
  issues: SprintIssue[];
  /** The project's issues by id, to name a line's parent; the parent need not be in the list. */
  parents?: ReadonlyMap<string, ParentRef> | undefined;
  settings: IssueSettings | undefined;
  selectedId: string;
  draggingId: string | null;
  /** Issues whose move is being saved: they wait before they can move again. */
  pending: ReadonlySet<string>;
  resultOf?: ((issue: SprintIssue) => SprintResult) | undefined;
  carriedTo?: ((issue: SprintIssue) => Sprint | undefined) | undefined;
  onOpen: (id: string) => void;
  onDragStart?: ((issue: SprintIssue, event: DragEvent<HTMLLIElement>) => void) | undefined;
  onDragEnd?: (() => void) | undefined;
}) {
  const keyWidth = issues.reduce((width, issue) => Math.max(width, issue.key.length), 0);
  return (
    <ul className="@container m-0 list-none p-0">
      {issues.map((issue) => {
        const state = settings?.states.find((item) => item.id === issue.stateId);
        const priority = settings?.priorities.find((item) => item.id === issue.priorityId);
        const tags = (issue.tagIds ?? []).map((id) => settings?.tags?.find((tag) => tag.id === id)).filter((tag) => !!tag);
        const result = resultOf?.(issue);
        const now = sprintOutcome(state?.trigger);
        // The status it has now, unless that tells another story than the closed sprint does.
        const past = result && result.outcome !== now ? pastStatus[result.outcome] : undefined;
        const status = past ? `${past.label}${state ? `, now ${state.name}` : ""}` : state?.name;
        const estimate = result ? result.estimate : issue.estimateTime;
        const next = carriedTo?.(issue);
        // Done work steps back in a running sprint; in a closed one it is the result, and the rest steps back.
        const quiet = result ? result.outcome !== "done" : now !== "open";
        const movable = !!onDragStart && !pending.has(issue.id);
        const parent = issue.parentId ? parents?.get(issue.parentId) : undefined;
        return (
          <li
            key={issue.id}
            data-sprint-issue
            draggable={movable}
            onDragStart={(event) => onDragStart?.(issue, event)}
            onDragEnd={onDragEnd}
            onClick={() => onOpen(issue.id)}
            className={cn(
              "group/row flex h-9 cursor-pointer items-center gap-2.5 px-3 text-sm select-none",
              // A narrow line (a phone, or beside an open issue) puts the parent on a line of its own under the title.
              "@max-[520px]:h-auto @max-[520px]:min-h-9 @max-[520px]:flex-wrap @max-[520px]:gap-y-0.5 @max-[520px]:py-1.5",
              "has-[[data-row-open]:focus-visible]:outline-2 has-[[data-row-open]:focus-visible]:outline-offset-[-2px] has-[[data-row-open]:focus-visible]:outline-accent",
              selectedId === issue.id ? "bg-surface-2" : "hover:bg-[color-mix(in_srgb,var(--sp-surface-2)_70%,transparent)]",
              result && quiet && "opacity-60 hover:opacity-100 has-[:focus-visible]:opacity-100",
              draggingId === issue.id && "opacity-40",
            )}
          >
            <span className="flex w-3.5 shrink-0 justify-center" title={priority ? `Priority: ${priority.name}` : "No priority"}>
              {priority && <OptionMark kind="priority" option={priority} />}
            </span>
            <span className="mono shrink-0 text-xs text-ink-3" style={{ width: `${keyWidth}ch` }}>{issue.key}</span>
            <span className="flex w-3.5 shrink-0 justify-center" title={status}>
              <StatusDot trigger={past?.trigger ?? state?.trigger ?? "opened"} color={past ? null : state?.color} size={10} />
            </span>
            <button
              type="button"
              data-row-open
              aria-current={selectedId === issue.id || undefined}
              aria-label={`${issue.key} ${issue.title}`}
              aria-description={[parent && `Sub-issue of ${parent.key} ${parent.title}`, status, next && `Went on to ${next.name}`, priority && `Priority ${priority.name}`, issue.assignee ? `Assigned to ${issue.assignee.name}` : "Unassigned", estimate ? `Estimate ${estimateLabel(estimate)}` : ""].filter(Boolean).join(". ")}
              onClick={(event) => {
                event.stopPropagation();
                onOpen(issue.id);
              }}
              // Its least width is left to its content (see the two measures below) down to 640px, where the tags
              // are gone and it takes what is left. On a wrapping line it starts from nothing and grows, or its
              // full width would push it to a line of its own.
              className={cn("grid flex-initial shrink-[1000] cursor-pointer text-left focus-visible:outline-none @max-[640px]:min-w-0 @max-[520px]:flex-1", quiet ? "text-ink-3" : "text-ink")}
            >
              {/*
                What the title keeps when the line is short of room is six rem, or its own width when it is
                shorter: a short title is never cut while a tag still shows. CSS has no such minimum, so two
                unseen copies give the button its sizes and the copy that is read takes none of its own:
                the first is no wider than six rem (the least width), the second may break anywhere (so it
                asks for nothing at least, and for the whole title at most).
              */}
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 h-0 max-w-24 overflow-clip whitespace-nowrap @max-[640px]:hidden">{issue.title}</span>
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 h-0 overflow-hidden break-all">{issue.title}</span>
              <span className="col-start-1 row-start-1 w-0 min-w-full truncate">{issue.title}</span>
            </button>
            {parent && (
              // Follows the title and is the first to give way: its own title shortens, down to the key, before the
              // issue's title does. On a line under 760px only the key is left. A narrower line still has it whole,
              // on a second line.
              <button
                type="button"
                aria-label={`Open parent ${parent.key} ${parent.title}`}
                title={`Parent: ${parent.key} ${parent.title}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpen(parent.id);
                }}
                // Room for the arrow, the type and the key, and the start of the title.
                style={{ "--parent-min": `calc(${parent.key.length}ch + 3.75rem)` } as CSSProperties}
                className={cn(
                  "group/parent flex max-w-[17rem] min-w-[var(--parent-min)] shrink-[1000000] cursor-pointer items-center gap-1.5 overflow-hidden rounded-sm text-xs text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
                  "@max-[760px]:min-w-0 @max-[760px]:shrink-0",
                  "@max-[520px]:order-last @max-[520px]:max-w-none @max-[520px]:basis-full @max-[520px]:pl-6",
                )}
              >
                <Icon name="chevron-right" size={10} className="shrink-0 text-ink-faint" />
                <IssueTypeMark issue={parent} settings={settings} size={12} />
                <span className="mono shrink-0">{parent.key}</span>
                <span className="truncate group-hover/parent:text-ink group-hover/parent:underline @max-[760px]:hidden @max-[520px]:inline">{parent.title}</span>
              </button>
            )}
            <span className="flex-1 @max-[520px]:hidden" />
            {tags.length > 0 && (
              // Tags are the last to give way: only once the title is down to what it keeps. They wrap, and only
              // the first line shows, so a tag that no longer fits drops out whole, the count before it; the empty
              // first item, as tall as a tag, lets even the first tag go. The inner box is 6px wider than the tags need, which is
              // more than they lose while the titles are still shortening: that alone costs no tag.
              <span className="-ml-4 h-5 min-w-0 shrink overflow-hidden pr-1.5 @max-[640px]:hidden">
                <span className="flex h-full w-[calc(100%+0.375rem)] flex-wrap justify-end">
                  <span className="h-5 w-0" />
                  {tags.slice(0, 2).map((tag) => (
                    <span key={tag.id} className="ml-2.5 inline-flex h-5 max-w-28 shrink-0 items-center gap-1 rounded-full px-1.5 text-xs text-ink-2 hairline" title={`Tag: ${tag.name}`}>
                      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: tag.color ?? "var(--sp-ink-3)" }} />
                      <span className="truncate">{tag.name}</span>
                    </span>
                  ))}
                  {tags.length > 2 && (
                    <span className="ml-2.5 inline-flex h-5 shrink-0 items-center text-xs text-ink-3" title={tags.slice(2).map((tag) => tag.name).join(", ")}>+{tags.length - 2}</span>
                  )}
                </span>
              </span>
            )}
            {next && (
              <span className="flex max-w-36 shrink-0 items-center gap-1 text-xs text-ink-3 @max-[640px]:hidden" title={`Went on to ${next.name}`}>
                <Icon name="arrow-right" size={11} className="shrink-0" />
                <span className="truncate">{next.name}</span>
              </span>
            )}
            <span className="w-12 shrink-0 text-right text-xs text-ink-3 tabular-nums @max-[420px]:hidden" title={estimate ? "Estimate" : undefined}>
              {estimate ? estimateLabel(estimate) : ""}
            </span>
            {issue.assignee ? (
              <Avatar name={issue.assignee.name} image={issue.assignee.image} size="sm" title={`Assignee: ${issue.assignee.name}`} />
            ) : (
              <span className="inline-grid size-5 shrink-0 place-items-center rounded-full text-ink-3 shadow-[inset_0_0_0_1px_var(--sp-line-2)]" title="Unassigned">
                <Icon name="user" size={11} />
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The first people of a sprint as overlapping avatars, and how many more there are. */
export function AssigneeStack({ people, shown = 2, className = "" }: { people: SprintAssignee[]; shown?: number; className?: string }) {
  if (!people.length) return null;
  const rest = people.length - shown;
  const names = people.map((person) => `${person.name} (${person.issues})`).join(", ");
  return (
    <span role="img" aria-label={`Assignees: ${names}`} title={names} className={cn("flex shrink-0 items-center", className)}>
      {people.slice(0, shown).map((person, index) => (
        // Named once on the group; each avatar would repeat it.
        <span key={person.id} aria-hidden="true" className={cn("flex rounded-full shadow-[0_0_0_1.5px_var(--sp-surface)]", index > 0 && "-ml-1.5")}>
          <Avatar name={person.name} image={person.image} size="sm" title="" />
        </span>
      ))}
      {rest > 0 && (
        <span aria-hidden="true" className="relative -ml-1.5 inline-grid h-5 min-w-5 place-items-center rounded-full bg-surface-3 px-1 text-[9.5px] font-semibold text-ink-2 shadow-[0_0_0_1.5px_var(--sp-surface)] tabular-nums">
          +{rest}
        </span>
      )}
    </span>
  );
}
