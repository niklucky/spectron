import type { Task, TaskFilters } from "@spectron/frontend/components/feature/task";
import type { IssueSettings } from "@spectron/shared";

type ClassificationFilter = Pick<TaskFilters, "field" | "values" | "typeIds" | "priorityIds" | "tagIds">;
type IssueClassification = Pick<Task, "projectId" | "issueTypeId" | "priorityId" | "tagIds" | "stateId" | "statusTrigger">;

function selectedOptionIds(selected: string[], options: { id: string }[] = []) {
  return selected.filter(id => options.some(option => option.id === id));
}

export function createIssueClassificationFilter(
  filter: ClassificationFilter,
  flowSettings?: Record<string, IssueSettings>,
) {
  // Flow selections for project-defined options only narrow their own project.
  const projectSelections = new Map(Object.entries(flowSettings ?? {}).map(([projectId, settings]) => [projectId, {
    typeIds: selectedOptionIds(filter.typeIds ?? [], settings.issueTypes),
    priorityIds: selectedOptionIds(filter.priorityIds ?? [], settings.priorities),
    tagIds: selectedOptionIds(filter.tagIds ?? [], settings.tags),
    values: filter.field === "trigger"
      ? filter.values
      : selectedOptionIds(filter.values, filter.field === "state" ? settings.states : settings.issueTypes),
  }]));

  return (issue: IssueClassification) => {
    const { typeIds, priorityIds, tagIds, values } = projectSelections.get(issue.projectId) ?? filter;
    const typeId = issue.issueTypeId ?? "";
    const filterValue = filter.field === "trigger" ? issue.statusTrigger : filter.field === "state" ? issue.stateId : typeId;
    return (!typeIds?.length || typeIds.includes(typeId)) &&
      (!priorityIds?.length || (issue.priorityId !== null && priorityIds.includes(issue.priorityId))) &&
      (!tagIds?.length || (issue.tagIds ?? []).some(id => tagIds.includes(id))) &&
      (!values.length || values.includes(filterValue));
  };
}

/**
 * Matches issues by sprint: `active` is any running sprint, `none` is work that
 * isn't planned (in no active or planned sprint; closed ones are history), and
 * anything else is one sprint's id.
 */
export function createSprintFilter(sprint: string | undefined, settings: Record<string, IssueSettings>) {
  if (!sprint) return () => true;
  const states = new Map<string, string>();
  for (const project of Object.values(settings))
    for (const item of project.sprints ?? []) if (!item.deletedAt) states.set(item.id, item.state);
  return (issue: Pick<Task, "sprintIds">) => {
    const ids = issue.sprintIds ?? [];
    if (sprint === "active") return ids.some(id => states.get(id) === "active");
    if (sprint === "none") return !ids.some(id => states.get(id) === "active" || states.get(id) === "planned");
    return ids.includes(sprint);
  };
}
