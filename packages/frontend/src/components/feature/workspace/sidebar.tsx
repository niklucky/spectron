import type { ReactNode } from "react";
import { Icon, type IconName } from "../../ui/icon";
import { BrandLogo } from "../../ui/brand-logo";
import { ProjectMark } from "../project";
import { cn } from "../../ui/cn";
import type { Project } from "../task/types";

type SidebarProps = {
  collapsed: boolean;
  project: string;
  projects: Project[];
  isFlow: boolean;
  isOverview?: boolean | undefined;
  accountMenu: ReactNode;
  /** Above the account menu: the version, or a new-version notice. */
  footer?: ReactNode;
  unreadCount?: number | undefined;
  onSelectProject: (project: string) => void;
  onSelectFlow: () => void;
  onCreateProject: () => void;
  onOpenOverview: () => void;
  onOpenAgents?: (() => void) | undefined;
};

function NavItem({
  icon,
  label,
  active = false,
  collapsed,
  onClick,
  trailing,
  leading,
}: {
  icon?: IconName;
  label: string;
  active?: boolean;
  collapsed: boolean;
  onClick: () => void;
  trailing?: ReactNode;
  leading?: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex h-[34px] w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 text-left text-compact whitespace-nowrap transition-colors select-none",
        active
          ? "bg-surface text-ink shadow-[0_1px_1px_rgb(0_0_0/0.04),inset_0_0_0_1px_var(--sp-line)]"
          : "text-ink-2 hover:bg-surface-3 hover:text-ink",
      )}
    >
      <span className="grid w-5 shrink-0 place-items-center">
        {leading ?? (icon && <Icon name={icon} size={16} />)}
      </span>
      {!collapsed && <span className="flex-1 truncate">{label}</span>}
      {!collapsed && trailing}
    </button>
  );
}

export function Sidebar({
  collapsed,
  project,
  projects,
  isFlow,
  isOverview = false,
  accountMenu,
  footer,
  unreadCount = 0,
  onSelectProject,
  onSelectFlow,
  onCreateProject,
  onOpenOverview,
  onOpenAgents,
}: SidebarProps) {
  return (
    <aside
      id="workspace-sidebar"
      className="sidebar flex min-w-0 flex-col gap-1 bg-bg px-3 py-3.5 max-[700px]:px-2"
      aria-label="Main navigation"
    >
      <div className="flex items-center pb-3 pl-1">
        <a
          href="#flow"
          onClick={(event) => {
            event.preventDefault();
            onSelectFlow();
          }}
          className="flex items-center gap-2.5 text-ink no-underline"
          aria-label="Spectron home"
        >
          <BrandLogo />
          {!collapsed && (
            <span className="text-base font-semibold tracking-[-0.02em]">
              spectron
            </span>
          )}
        </a>
      </div>
      <nav className="flex flex-col gap-px">
        <NavItem
          icon="pulse"
          label="Flow"
          collapsed={collapsed}
          active={isFlow}
          onClick={onSelectFlow}
          trailing={
            unreadCount > 0 ? (
              <span
                className={cn(
                  "text-xs tabular-nums",
                  isFlow ? "font-semibold text-accent-ink" : "text-ink-3",
                )}
              >
                {unreadCount}
              </span>
            ) : undefined
          }
        />
        <NavItem
          icon="overview"
          label="Overview"
          collapsed={collapsed}
          active={isOverview}
          onClick={onOpenOverview}
        />
      </nav>
      {/* Projects and Team scroll on their own, so a long project list never
          pushes the version notice or the account menu out of reach. The
          negative margin keeps row shadows and focus rings unclipped. */}
      <div className="-mx-3 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 max-[700px]:-mx-2 max-[700px]:px-2">
      <div
        className={cn(
          "label-caps flex items-center px-2.5 pt-3.5 pb-1.5",
          !collapsed && "justify-between",
        )}
      >
        {!collapsed && <span>Projects</span>}
        <button
          type="button"
          title="New project"
          aria-label="New project"
          onClick={onCreateProject}
          className="grid size-5 place-items-center rounded-sm text-ink-3 hover:bg-surface-3 hover:text-ink"
        >
          <Icon name="plus" size={13} />
        </button>
      </div>
      <nav className="flex flex-col gap-px">
        {projects.map((item) => {
          const active = !isFlow && !isOverview && project === item.id;
          return (
            <NavItem
              key={item.id}
              label={item.name}
              collapsed={collapsed}
              active={active}
              onClick={() => onSelectProject(item.id)}
              leading={<ProjectMark project={item} size="sm" />}
            />
          );
        })}
      </nav>
      {onOpenAgents && (
        <>
          <div
            className={cn("label-caps px-2.5 pt-3.5 pb-1.5", collapsed && "invisible")}
          >
            Team
          </div>
          <nav className="flex flex-col gap-px">
            <NavItem
              icon="users"
              label="Agents"
              collapsed={collapsed}
              onClick={onOpenAgents}
            />
          </nav>
        </>
      )}
      </div>
      <div className="flex shrink-0 flex-col gap-px pt-3">
        {footer}
        {accountMenu}
      </div>
    </aside>
  );
}
