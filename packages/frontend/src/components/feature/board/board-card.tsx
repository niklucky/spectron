import { useId, useState, type DragEvent } from "react";
import { issueAttention, projectFileURL, type IssueSettings } from "@spectron/shared";
import { Avatar } from "../../ui/avatar";
import { Icon } from "../../ui/icon";
import { cn } from "../../ui/cn";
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
 * rest is the key, the title and one quiet line of properties. Only tags are
 * boxed: type and priority repeat on most cards and stay plain text.
 */
export function BoardCard({
  item,
  settings,
  selected = false,
  closed = false,
  dragging = false,
  draggable = true,
  onOpen,
  onDragStart,
  onDragEnd,
}: {
  item: TaskListItem;
  settings: IssueSettings | undefined;
  selected?: boolean | undefined;
  /** In a finished or cancelled column: dates stop warning. */
  closed?: boolean | undefined;
  dragging?: boolean | undefined;
  draggable?: boolean | undefined;
  onOpen: () => void;
  onDragStart?: ((event: DragEvent<HTMLDivElement>) => void) | undefined;
  onDragEnd?: (() => void) | undefined;
}) {
  // Remembers which image failed, so a replacement cover still gets its chance.
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const cover = item.cover && item.cover.projectFileId !== failedCover ? item.cover : null;
  const detailsId = useId();
  const priority = settings?.priorities.find((p) => p.id === item.priorityId);
  const type = settings?.issueTypes?.find((t) => t.id === item.issueTypeId);
  const tags = (item.tagIds ?? [])
    .map((id) => settings?.tags?.find((tag) => tag.id === id))
    .filter((tag) => !!tag);
  const now = new Date();
  const overdue = !closed && !!item.finishAt && Date.parse(item.finishAt) < now.getTime();
  const attention = item.readState ? issueAttention(item.readState) : "read";
  const files = item.attachmentCount ?? 0;
  const hasMeta = !!priority || !!type || tags.length > 0 || files > 0 || !!item.finishAt;
  // The label names the card; this carries the rest of what it shows.
  const details = [
    item.deletedAt && "Deleted",
    attention === "mention" ? "Unread mention" : attention === "unread" ? "Unread activity" : "",
    item.assignee ? `Assigned to ${item.assignee.name}` : "Unassigned",
    type && `Type ${type.name}`,
    priority && `Priority ${priority.name}`,
    tags.length > 0 && `Tags ${tags.map((tag) => tag.name).join(", ")}`,
    item.finishAt && `Due ${dueLabel(item.finishAt, now)}${overdue ? ", overdue" : ""}`,
    files > 0 && `${files} ${files === 1 ? "attachment" : "attachments"}`,
  ].filter(Boolean).join(". ");
  return (
    <div
      role="button"
      tabIndex={0}
      data-board-card
      draggable={draggable}
      aria-current={selected || undefined}
      aria-label={`${item.key} ${item.title}`}
      aria-describedby={detailsId}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      className={cn(
        "group/card flex cursor-pointer flex-col overflow-hidden rounded-lg bg-surface text-left transition-[border-color,box-shadow,opacity] select-none dark:bg-surface-3",
        "border shadow-[0_1px_1px_rgb(var(--sp-shadow-rgb)/0.04)]",
        selected ? "border-accent" : "border-line-soft hover:border-line-2",
        dragging && "opacity-40",
        item.deletedAt && "opacity-60",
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
          {item.assignee && (
            <Avatar name={item.assignee.name} image={item.assignee.image} size="sm" title={`Assignee: ${item.assignee.name}`} className="ml-auto" />
          )}
        </div>
        <p className={cn("line-clamp-3 text-sm leading-[1.35] tracking-[-0.006em] text-ink [overflow-wrap:anywhere]", attention === "read" ? "font-medium" : "font-semibold")}>
          {item.title}
        </p>
        {hasMeta && (
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1">
            {(type || priority) && (
              <span className="flex h-5 min-w-0 items-center gap-1 text-xs text-ink-3">
                {type && (
                  <span className="inline-flex min-w-0 items-center gap-1" title={`Type: ${type.name}`}>
                    {type.color && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: type.color }} />}
                    <span className="truncate">{type.name}</span>
                  </span>
                )}
                {type && priority && <span aria-hidden="true">·</span>}
                {priority && (
                  <span className="inline-flex min-w-0 items-center gap-1" title={`Priority: ${priority.name}`}>
                    {priority.color && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: priority.color }} />}
                    <span className="truncate">{priority.name}</span>
                  </span>
                )}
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
  );
}
