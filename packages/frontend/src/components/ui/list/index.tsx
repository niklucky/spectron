import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "../cn";
import { Avatar } from "../avatar";
import { Icon } from "../icon";
import { StatusDot } from "../status";
import { Badge } from "../pill";
import { ProjectMark } from "../../feature/project/project-mark";
import type { Project } from "../../feature/task/types";

/** Group label inside the issue list: "Agents working", "Today". */
export function ListGroup({ children }: { children: ReactNode }) {
  return <div className="label-caps px-3 pt-[18px] pb-2 first:pt-2">{children}</div>;
}

/**
 * One conversation in the issue list. Left column stacks the assignee's
 * avatar (a placeholder when unassigned) over the project mark; the text
 * column has key line, title, and preview. The key line opens with `marks`
 * (the type) and ends with `meta` (the priority) before the time; both may
 * hold their own buttons.
 */
export function IssueRow({
  assignee,
  project,
  statusTrigger,
  statusColor,
  issueKey,
  time,
  timeTitle,
  title,
  preview,
  unread = 0,
  attention,
  active = false,
  onClick,
  ariaCurrent,
  actions,
  timeIcon,
  marks,
  meta,
}: {
  assignee?: { name: string; image?: string | null | undefined } | null | undefined;
  project: Pick<Project, "name" | "initial" | "logo">;
  statusTrigger: string;
  statusColor?: string | null | undefined;
  issueKey: string;
  time: string;
  timeTitle?: string | undefined;
  title: string;
  preview?: ReactNode;
  unread?: number | undefined;
  attention?: "read" | "unread" | "mention" | undefined;
  active?: boolean | undefined;
  onClick?: (() => void) | undefined;
  ariaCurrent?: boolean | undefined;
  /** Hover controls over the time slot, e.g. snooze. Kept outside the row. */
  actions?: ReactNode;
  timeIcon?: ComponentProps<typeof Icon>["name"] | undefined;
  /** Small icons before the status dot, e.g. the type; their clicks must not reach the row. */
  marks?: ReactNode;
  /** Small icons before the time, e.g. the priority; their clicks must not reach the row. */
  meta?: ReactNode;
}) {
  const hasUnread = unread > 0 || attention === "unread" || attention === "mention";
  const keyLineId = useId();
  const previewId = useId();
  const row = (
    // The title is the row's button; a click anywhere else lands here. The
    // marks are buttons of their own, so the row cannot be one (a button's
    // content is hidden from assistive technology).
    <div
      onClick={onClick}
      className={cn(
        "group/issue grid w-full cursor-pointer select-none has-[[data-row-open]:focus-visible]:outline-2 has-[[data-row-open]:focus-visible]:outline-offset-[-2px] has-[[data-row-open]:focus-visible]:outline-accent grid-cols-[34px_minmax(0,1fr)] items-start gap-x-3 rounded-[11px] px-3 pt-3 pb-[13px] text-left transition-colors",
        active
          ? "bg-surface-2"
          : "hover:bg-[color-mix(in_srgb,var(--sp-surface-2)_70%,transparent)]",
        hasUnread && "is-unread",
      )}
    >
      <span className="mt-0.5 flex flex-col items-center gap-1.5">
        {assignee ? (
          <Avatar name={assignee.name} image={assignee.image} size="lg" title={`Assignee: ${assignee.name}`} />
        ) : (
          <span
            className="inline-grid size-9 shrink-0 place-items-center rounded-full bg-surface-3 text-ink-3"
            title="Unassigned"
            aria-label="Unassigned"
          >
            <Icon name="user" size={16} />
          </span>
        )}
        <ProjectMark project={project} size="sm" />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span id={keyLineId} className="flex h-4 min-w-0 items-center gap-1.5 text-xs text-ink-3">
          {marks}
          <StatusDot trigger={statusTrigger} color={statusColor} />
          <span className="mono text-xs text-ink-2">{issueKey}</span>
          {attention === "mention" && (
            <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-bold text-accent-ink" title="Mentioned you">
              <span aria-hidden="true">@</span><span className="sr-only">Unread mention</span>
            </span>
          )}
          {attention === "unread" && <span className="sr-only">Unread activity</span>}
          {meta && <span className="ml-auto flex shrink-0 items-center gap-1.5">{meta}</span>}
          <time
            className={cn(
              "inline-flex shrink-0 items-center gap-1",
              !meta && "ml-auto",
              // Hide the time only while the action over it is shown.
              !!actions && "group-hover/row:invisible group-has-[[data-row-actions]:focus-within]/row:invisible group-has-[[data-row-actions]_[aria-expanded=true]]/row:invisible",
            )}
            title={timeTitle}
          >
            {timeIcon && <Icon name={timeIcon} size={12} />}
            {time}
          </time>
        </span>
        <button
          type="button"
          data-row-open
          aria-current={ariaCurrent ? "true" : undefined}
          aria-describedby={`${keyLineId} ${previewId}`}
          onClick={(event) => {
            event.stopPropagation();
            onClick?.();
          }}
          className={cn(
            "block w-full cursor-pointer text-left text-base leading-[1.3] tracking-[-0.01em] focus-visible:outline-none",
            attention === "read" ? "font-normal text-ink-2" : hasUnread ? "font-bold text-ink" : "font-medium text-ink",
          )}
        >
          {/* Clamped inside: line clamping on a button itself fails in Safari and Firefox. */}
          <span className="clamp-2">{title}</span>
        </button>
        {(preview || unread > 0) && (
          <span id={previewId} className="flex min-w-0 items-center gap-2.5">
            <span
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 truncate text-sm",
                hasUnread ? "text-ink [&_b]:font-semibold [&_b]:text-ink" : "text-ink-2 [&_b]:font-semibold [&_b]:text-ink-2",
              )}
            >
              {preview}
            </span>
            {unread > 0 && <Badge>{unread}</Badge>}
          </span>
        )}
      </span>
    </div>
  );
  if (!actions) return row;
  return (
    <div className="group/row relative">
      {row}
      {/* Without hover (touch) the row keeps its time; the issue header carries the same action. */}
      <div data-row-actions className="pointer-events-none absolute top-1.5 right-2 flex items-center opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100 [@media(hover:none)]:hidden">
        {actions}
      </div>
    </div>
  );
}
