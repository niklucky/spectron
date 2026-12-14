import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent } from "react";
import { issueAttention, projectFileURL, type IssueSettings, type Sprint } from "@spectron/shared";
import { Avatar } from "../../ui/avatar";
import { Icon } from "../../ui/icon";
import { cn } from "../../ui/cn";
import { IssueOptionButton } from "../task/issue-option-button";
import { IssueTypeMark, type ParentRef } from "../task/issue-parent";
import { SprintDot } from "../task/issue-sprints";
import type { TaskListItem } from "../task/types";

const chip = "inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-sm px-1.5 text-xs text-ink-2 hairline";

function dueLabel(value: string, now: Date): string {
  const date = new Date(value);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
    ...(date.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: "numeric" }),
  });
}

/**
 * One issue on the board. The first image attachment becomes the cover; the
 * rest is the key, the title and one quiet line of properties. Type and
 * priority are bare icons (type before the key, priority first in the
 * properties) that change on click; only tags are boxed. The sprint the issue
 * is planned in is a dot and a name after the tags.
 *
 * A sub-issue sits on a plate that names its parent: the parent's type, key
 * and title on a line above the card, tinted with the type's color. The line
 * opens the parent.
 */
export function BoardCard({
  item,
  settings,
  sprint,
  parent,
  onOpenParent,
  selected = false,
  closed = false,
  dragging = false,
  draggable = true,
  onOpen,
  onDragStart,
  onDragEnd,
  onUpdate,
  onLongPress,
}: {
  item: TaskListItem;
  settings: IssueSettings | undefined;
  /** The sprint to mark the card with: the one the issue is planned in now. Left out where every card would say the same. */
  sprint?: Pick<Sprint, "name" | "state"> | undefined;
  /** The issue this one is a sub-issue of: the card is drawn on a plate that names it. */
  parent?: ParentRef | undefined;
  /** Opens the parent from the plate; without it the plate only names the parent. */
  onOpenParent?: (() => void) | undefined;
  selected?: boolean | undefined;
  /** In a finished or cancelled column: dates stop warning. */
  closed?: boolean | undefined;
  dragging?: boolean | undefined;
  draggable?: boolean | undefined;
  onOpen: () => void;
  onDragStart?: ((event: DragEvent<HTMLDivElement>) => void) | undefined;
  onDragEnd?: (() => void) | undefined;
  /** Saves a new type or priority; rejects when it could not be saved. Without it both are read-only. */
  onUpdate?: ((fields: { issueTypeId?: string | null; priorityId?: string | null }) => Promise<void>) | undefined;
  /** A finger held on the card, where there is no dragging: the way to move it. With it, touch never drags the card. */
  onLongPress?: (() => void) | undefined;
}) {
  // Remembers which image failed, so a replacement cover still gets its chance.
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const cover = item.cover && item.cover.projectFileId !== failedCover ? item.cover : null;
  const detailsId = useId();
  // Whether the pointer went down on a type or priority picker, so it does not drag the card.
  const fromControl = useRef(false);
  // A finger that is down and has not moved yet, and whether its hold already acted (the tap that follows must not open the card).
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const held = useRef(false);
  const endHold = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => endHold, []);
  const priority = settings?.priorities.find((p) => p.id === item.priorityId);
  const type = settings?.issueTypes?.find((t) => t.id === item.issueTypeId);
  const parentColor = parent?.issueTypeId ? settings?.issueTypes?.find((t) => t.id === parent.issueTypeId)?.color : null;
  const tags = (item.tagIds ?? [])
    .map((id) => settings?.tags?.find((tag) => tag.id === id))
    .filter((tag) => !!tag);
  const now = new Date();
  const overdue = !closed && !!item.finishAt && Date.parse(item.finishAt) < now.getTime();
  const attention = item.readState ? issueAttention(item.readState) : "read";
  const files = item.attachmentCount ?? 0;
  const editable = !!onUpdate && !!settings && !item.deletedAt;
  const hasMeta = !!priority || tags.length > 0 || files > 0 || !!item.finishAt || !!sprint;
  // Without a properties row an empty priority waits on the key line instead, so the card does not grow.
  const priorityOnKeyLine = editable && !hasMeta;
  const card = useRef<HTMLDivElement>(null);
  // Whether focus was last on the priority: setting or clearing it moves the picker between rows.
  const priorityFocused = useRef(false);
  useLayoutEffect(() => {
    // The moved picker is a new element; focus left with the old one, so bring it to the new one.
    if (priorityFocused.current && (!document.activeElement || document.activeElement === document.body))
      card.current?.querySelector<HTMLElement>("[data-priority-control] button")?.focus();
  }, [priorityOnKeyLine]);
  // An empty value shows only while the card is hovered or focused.
  const unsetHidden = "opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100";
  // The label names the card; this carries the rest of what it shows.
  const details = [
    item.deletedAt && "Deleted",
    attention === "mention" ? "Unread mention" : attention === "unread" ? "Unread activity" : "",
    item.assignee ? `Assigned to ${item.assignee.name}` : "Unassigned",
    parent && `Sub-issue of ${parent.key} ${parent.title}`,
    type && `Type ${type.name}`,
    priority && `Priority ${priority.name}`,
    tags.length > 0 && `Tags ${tags.map((tag) => tag.name).join(", ")}`,
    sprint && `${sprint.state === "active" ? "In the current sprint" : "Planned for the sprint"} ${sprint.name}`,
    item.finishAt && `Due ${dueLabel(item.finishAt, now)}${overdue ? ", overdue" : ""}`,
    files > 0 && `${files} ${files === 1 ? "attachment" : "attachments"}`,
  ].filter(Boolean).join(". ");
  return (
    // The title is the card's button; a click anywhere else lands here. The
    // type and priority are buttons of their own, so the card cannot be one.
    <div
      ref={card}
      data-board-card={item.id}
      draggable={draggable}
      onFocusCapture={(event) => {
        priorityFocused.current = event.target instanceof Element && !!event.target.closest("[data-priority-control]");
      }}
      onBlurCapture={(event) => {
        // Focus left on purpose when the element is still there a moment later; a picker
        // being replaced is gone by then (browsers report its removal as a blur too).
        const left = event.target;
        queueMicrotask(() => {
          const now = document.activeElement;
          if (left.isConnected) priorityFocused.current = !!now && !!card.current?.contains(now) && !!now.closest("[data-priority-control]");
        });
      }}
      onClick={onOpen}
      onPointerDownCapture={(event) => {
        fromControl.current = event.target instanceof Element && !!event.target.closest("[data-card-control]");
        const touch = !!onLongPress && event.pointerType === "touch";
        // Set before the gesture starts: a draggable card would also stop text selection in the picker's search box.
        event.currentTarget.draggable = draggable && !fromControl.current && !touch;
        held.current = false;
        endHold();
        if (!touch || fromControl.current) return;
        hold.current = {
          x: event.clientX,
          y: event.clientY,
          timer: window.setTimeout(() => {
            hold.current = null;
            held.current = true;
            onLongPress();
          }, 450),
        };
      }}
      onPointerMove={(event) => {
        // A finger that travels is scrolling the board, not holding the card.
        if (hold.current && Math.hypot(event.clientX - hold.current.x, event.clientY - hold.current.y) > 8) endHold();
      }}
      onPointerUp={endHold}
      onPointerCancel={endHold}
      onClickCapture={(event) => {
        if (!held.current) return;
        held.current = false;
        // The sheet usually takes the finger's release, and then no click comes to clear the flag. A later
        // click from the keyboard or assistive technology (no pointer behind it) or from a mouse is not the
        // held finger's and goes through.
        const from = (event.nativeEvent as PointerEvent).pointerType as string | undefined;
        if (event.detail === 0 || (!!from && from !== "touch")) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenu={(event) => {
        // Android reports a long press as a context menu; the card has its own answer to it.
        if (hold.current || held.current) event.preventDefault();
      }}
      onDragStart={(event) => {
        // A drag that starts on a picker, its list included, never moves the card.
        if (fromControl.current) {
          event.preventDefault();
          return;
        }
        onDragStart?.(event);
      }}
      onDragEnd={onDragEnd}
      className={cn(
        "group/card flex cursor-pointer flex-col text-left transition-opacity select-none",
        // The plate: a frame around the card, a shade of the parent's type.
        // It reaches past the card on each side, so cards with and without one keep the same edges.
        parent && "-mx-[3px] rounded-[11px] bg-[color-mix(in_srgb,var(--plate,var(--sp-ink))_11%,transparent)] px-[3px] pb-[3px]",
        // No system callout (copy, save image) under a held finger.
        onLongPress && "[-webkit-touch-callout:none]",
        dragging && "opacity-40",
        item.deletedAt && "opacity-60",
      )}
      style={parentColor ? ({ "--plate": parentColor } as CSSProperties) : undefined}
    >
      {parent && (() => {
        const name = (
          <>
            <IssueTypeMark issue={parent} settings={settings} size={12} />
            <span className="mono shrink-0 text-ink-3">{parent.key}</span>
            <span className="truncate font-medium text-ink-2 group-hover/parent:text-ink">{parent.title}</span>
          </>
        );
        const line = "group/parent flex h-[26px] min-w-0 items-center gap-1.5 rounded-md px-3 text-left text-xs";
        // Not a card control: the card can still be dragged, or held, by its plate.
        return onOpenParent ? (
          <button
            type="button"
            aria-label={`Open parent ${parent.key} ${parent.title}`}
            title={`Parent: ${parent.key} ${parent.title}`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenParent();
            }}
            className={cn(line, "cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent")}
          >
            {name}
          </button>
        ) : (
          <div className={line} title={`Parent: ${parent.key} ${parent.title}`}>{name}</div>
        );
      })()}
      <div
        className={cn(
          "flex flex-col overflow-hidden rounded-lg bg-surface transition-[border-color,box-shadow] dark:bg-surface-3",
          "has-[[data-card-open]:focus-visible]:outline-2 has-[[data-card-open]:focus-visible]:outline-offset-2 has-[[data-card-open]:focus-visible]:outline-accent",
          "border shadow-[0_1px_1px_rgb(var(--sp-shadow-rgb)/0.04)]",
          selected ? "border-accent" : "border-line-soft group-hover/card:border-line-2",
        )}
      >
      {cover && (
        <img
          src={projectFileURL(item.projectId, cover.projectFileId)}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailedCover(cover.projectFileId)}
          className="aspect-[2/1] w-full bg-surface-2 object-cover object-top hairline-b"
        />
      )}
      <span id={detailsId} className="sr-only">{details}</span>
      <div className="flex flex-col gap-1.5 px-3 pt-2.5 pb-3">
        <div className="flex h-5 items-center gap-1.5">
          <IssueOptionButton
            kind="type"
            settings={settings}
            value={item.issueTypeId}
            onChange={editable ? (issueTypeId) => onUpdate({ issueTypeId }) : undefined}
            emptyClassName={unsetHidden}
          />
          <span className="mono min-w-0 truncate text-xs text-ink-3">
            {item.key}
            {item.deletedAt ? " · deleted" : ""}
          </span>
          {attention !== "read" && (
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent"
              title={attention === "mention" ? "Mentioned you" : "Unread activity"}
            >
              <span className="sr-only">{attention === "mention" ? "Unread mention" : "Unread activity"}</span>
            </span>
          )}
          {priorityOnKeyLine && (
            <span data-priority-control className="flex">
              <IssueOptionButton
                kind="priority"
                settings={settings}
                value={item.priorityId}
                onChange={(priorityId) => onUpdate({ priorityId })}
                emptyClassName={unsetHidden}
              />
            </span>
          )}
          {item.assignee && (
            <Avatar name={item.assignee.name} image={item.assignee.image} size="sm" title={`Assignee: ${item.assignee.name}`} className="ml-auto" />
          )}
        </div>
        <button
          type="button"
          data-card-open
          aria-current={selected || undefined}
          aria-label={`${item.key} ${item.title}`}
          aria-describedby={detailsId}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          className={cn("block w-full cursor-pointer text-left text-sm leading-[1.35] tracking-[-0.006em] text-ink [overflow-wrap:anywhere] focus-visible:outline-none", attention === "read" ? "font-medium" : "font-semibold")}
        >
          {/* Clamped inside: line clamping on a button itself fails in Safari and Firefox. */}
          <span className="line-clamp-3">{item.title}</span>
        </button>
        {onLongPress && (
          // The same sheet for a keyboard, a switch or a screen reader, where nothing can be held: out of sight until focused.
          <button
            type="button"
            data-card-control
            onClick={(event) => {
              event.stopPropagation();
              onLongPress();
            }}
            className="sr-only self-start rounded-sm text-xs font-medium text-accent-ink focus-visible:not-sr-only focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Move {item.key}…
          </button>
        )}
        {hasMeta && (
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1">
            {(editable || priority) && !priorityOnKeyLine && (
              <span data-priority-control className="mr-0.5 flex h-5 items-center">
                <IssueOptionButton
                  kind="priority"
                  settings={settings}
                  value={item.priorityId}
                  onChange={editable ? (priorityId) => onUpdate({ priorityId }) : undefined}
                  emptyClassName={unsetHidden}
                />
              </span>
            )}
            {tags.slice(0, 2).map((tag) => (
              <span key={tag.id} className={chip} title={`Tag: ${tag.name}`}>
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: tag.color ?? "var(--sp-ink-3)" }} />
                <span className="truncate">{tag.name}</span>
              </span>
            ))}
            {tags.length > 2 && (
              <span className={chip} title={tags.slice(2).map((tag) => tag.name).join(", ")}>+{tags.length - 2}</span>
            )}
            {sprint && (
              <span
                className={cn("inline-flex h-5 max-w-[11rem] min-w-0 items-center gap-1.5 px-0.5 text-xs", sprint.state === "active" ? "text-ink-2" : "text-ink-3")}
                title={`${sprint.state === "active" ? "Current sprint" : "Planned sprint"}: ${sprint.name}`}
              >
                <SprintDot state={sprint.state} className="size-1.5" />
                <span className="truncate">{sprint.name}</span>
              </span>
            )}
            {(files > 0 || item.finishAt) && (
              <span className="ml-auto flex shrink-0 items-center gap-2 pl-1 text-xs text-ink-3 tabular-nums">
                {item.finishAt && (
                  <span className={cn("inline-flex items-center gap-1", overdue && "text-bad")} title={overdue ? "Overdue" : "Due date"}>
                    <Icon name="clock" size={11} />
                    {dueLabel(item.finishAt, now)}
                  </span>
                )}
                {files > 0 && (
                  <span className="inline-flex items-center gap-0.5" title={`${files} ${files === 1 ? "attachment" : "attachments"}`}>
                    <Icon name="paperclip" size={11} />
                    {files}
                  </span>
                )}
              </span>
            )}
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
