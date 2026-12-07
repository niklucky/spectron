import { useState, type ReactNode } from "react";
import { Icon, type IconName } from "../../ui/icon";
import { Sheet, SheetItem, SheetSeparator } from "../../ui/sheet";
import { cn } from "../../ui/cn";
import { ProjectMark } from "../project";
import type { Project } from "../task/types";

function Tab({
  icon,
  label,
  active = false,
  expanded,
  onClick,
}: {
  icon: IconName;
  label: string;
  active?: boolean | undefined;
  /** Set on a tab that opens a sheet. */
  expanded?: boolean | undefined;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      aria-haspopup={expanded === undefined ? undefined : "dialog"}
      aria-expanded={expanded}
      onClick={onClick}
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-[3px] text-2xs font-medium select-none",
        active || expanded ? "text-ink" : "text-ink-3",
      )}
    >
      <Icon name={icon} size={20} strokeWidth={active ? 2 : 1.75} />
      {label}
    </button>
  );
}

/**
 * The phone's navigation: a bar along the bottom edge with Flow, the
 * projects, a new issue, search and the account. It stands in for the
 * sidebar under 700px and steps aside while an issue is open, so the
 * conversation and its composer get the whole screen.
 */
export function MobileNav({
  hidden = false,
  isFlow,
  project,
  projects,
  inProject,
  accountMenu,
  footer,
  onSelectFlow,
  onSelectProject,
  onCreateProject,
  onOpenOverview,
  onOpenAgents,
  onNewIssue,
  onSearch,
}: {
  /** An issue is open: the bar leaves the screen to it. */
  hidden?: boolean | undefined;
  isFlow: boolean;
  /** The project on screen, when `inProject`. */
  project: string;
  projects: Project[];
  inProject: boolean;
  /** The account menu drawn as a tab (`AccountMenu tab`). */
  accountMenu: ReactNode;
  /** Under the project list: the version, or a new-version notice. */
  footer?: ReactNode;
  onSelectFlow: () => void;
  onSelectProject: (project: string) => void;
  onCreateProject: () => void;
  onOpenOverview: () => void;
  onOpenAgents?: (() => void) | undefined;
  onNewIssue: () => void;
  onSearch: () => void;
}) {
  const [open, setOpen] = useState(false);
  const go = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <>
      <nav
        aria-label="Main navigation"
        className={cn("hidden h-14 items-stretch bg-surface px-1 hairline-t", !hidden && "max-[700px]:flex")}
      >
        <Tab icon="pulse" label="Flow" active={isFlow} onClick={onSelectFlow} />
        <Tab icon="board" label="Projects" active={inProject} expanded={open} onClick={() => setOpen(true)} />
        <span className="flex flex-1 items-center justify-center">
          <button
            type="button"
            aria-label="New issue"
            onClick={onNewIssue}
            className="grid h-9 w-12 place-items-center rounded-xl bg-ink text-surface active:opacity-90"
          >
            <Icon name="plus" size={20} />
          </button>
        </span>
        <Tab icon="search" label="Search" onClick={onSearch} />
        {accountMenu}
      </nav>
      {open && (
        <Sheet title="Projects" onClose={() => setOpen(false)}>
          {projects.map((item) => (
            <SheetItem
              key={item.id}
              label={item.name}
              mark={<ProjectMark project={item} size="sm" />}
              checked={inProject && item.id === project}
              onSelect={go(() => onSelectProject(item.id))}
            />
          ))}
          <SheetItem label="New project" icon="plus" onSelect={go(onCreateProject)} />
          <SheetSeparator />
          <SheetItem label="Overview" icon="overview" onSelect={go(onOpenOverview)} />
          {onOpenAgents && <SheetItem label="Agents" icon="users" onSelect={go(onOpenAgents)} />}
          {/* What the version opens (the release notes) is a dialog of its own. */}
          {footer && (
            <div className="px-1 pt-1" onClick={() => setOpen(false)}>
              {footer}
            </div>
          )}
        </Sheet>
      )}
    </>
  );
}
