import type { ReactNode } from "react";
import { ProjectMark } from "./project-mark";
import { EmptyState, PageBody, PageHeader, PageShell, PageTabs, PageTabsMenu, WidgetSlot, type PageTab } from "../../ui/page-shell";
import type { Project } from "../task/types";

export const projectSections = ["board", "issues", "settings", "overview", "wiki", "gantt", "sprints"] as const;
export type ProjectSection = (typeof projectSections)[number];
export const isProjectSection = (value: string | undefined): value is ProjectSection =>
  projectSections.includes(value as ProjectSection);
/** Where a project opens: the first built section. */
export const defaultProjectSection: ProjectSection = "board";

/** Built sections first; the rest are muted until they ship. */
export const projectTabs: PageTab<ProjectSection>[] = [
  { value: "board", label: "Board", icon: "board" },
  { value: "issues", label: "Issues", icon: "issues" },
  { value: "gantt", label: "Gantt", icon: "gantt" },
  { value: "sprints", label: "Sprints", icon: "refresh" },
  { value: "settings", label: "Settings", icon: "settings" },
  { value: "overview", label: "Overview", icon: "overview", soon: true },
  { value: "wiki", label: "Wiki", icon: "book", soon: true },
];

/**
 * Project shell: breadcrumbs, section tabs, and the section body. Issues,
 * Board, Gantt, Sprints and Settings are supplied by the app; the other sections start empty.
 */
export function ProjectPage({
  project,
  section,
  onSectionChange,
  onOpenHome,
  headerLeading,
  actions,
  children,
}: {
  project: Project;
  section: ProjectSection;
  onSectionChange: (section: ProjectSection) => void;
  onOpenHome?: (() => void) | undefined;
  headerLeading?: ReactNode;
  /** Header actions for the current section, e.g. search and new issue. */
  actions?: ReactNode;
  /** Body of sections the app owns (issues, board, gantt, sprints, settings). */
  children?: ReactNode;
}) {
  const current = projectTabs.find((tab) => tab.value === section)!;
  return (
    <PageShell label={`${project.name} · ${current.label}`}>
      <PageHeader
        leading={headerLeading}
        breadcrumbs={[
          { label: project.name, mark: <ProjectMark project={project} size="sm" />, onClick: onOpenHome },
        ]}
        tabs={<PageTabs label="Project sections" value={section} tabs={projectTabs} onChange={onSectionChange} />}
        tabsMenu={<PageTabsMenu label="Project section" value={section} tabs={projectTabs} onChange={onSectionChange} />}
        actions={actions}
      />
      {children ?? <ProjectSectionBody section={section} project={project} />}
    </PageShell>
  );
}

function ProjectSectionBody({ section, project }: { section: ProjectSection; project: Project }) {
  if (section === "overview")
    return (
      <PageBody className="p-6">
        <div className="mx-auto flex max-w-[1100px] flex-col gap-6">
          <EmptyState
            icon="overview"
            title={`${project.name} has no widgets yet`}
            description="Compose the project dashboard from widgets: progress, workload, recent activity, whatever this project needs."
            className="py-10"
          />
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <WidgetSlot disabled hint="Widgets are coming next" />
          </div>
        </div>
      </PageBody>
    );
  if (section === "wiki")
    return (
      <PageBody>
        <EmptyState icon="book" title="No pages yet" description="The project wiki will hold specs, notes, and decisions in a simple block editor." />
      </PageBody>
    );
  return null;
}
