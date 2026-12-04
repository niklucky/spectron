import type { Task, TaskFilters } from "@spectron/frontend/components/feature/task";
import type { IssueSettings } from "@spectron/shared";

type ClassificationFilter = Pick<TaskFilters, "field" | "values" | "typeIds">;
type IssueClassification = Pick<Task, "projectId" | "issueTypeId" | "stateId" | "statusTrigger">;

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
    values: filter.field === "trigger"
      ? filter.values
      : selectedOptionIds(filter.values, filter.field === "state" ? settings.states : settings.issueTypes),
  }]));

  return (issue: IssueClassification) => {
    const { typeIds, values } = projectSelections.get(issue.projectId) ?? filter;
    const typeId = issue.issueTypeId ?? "";
    const filterValue = filter.field === "trigger" ? issue.statusTrigger : filter.field === "state" ? issue.stateId : typeId;
    return (!typeIds?.length || typeIds.includes(typeId)) &&
      (!values.length || values.includes(filterValue));
  };
}
