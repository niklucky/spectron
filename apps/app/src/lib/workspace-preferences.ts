import type { TaskFilters } from "@spectron/frontend/components/feature/task";

const filtersKey = (userId: string) => `spectron:issue-filters:v1:${userId}`;
const sidebarKey = (userId: string) => `spectron:sidebar-collapsed:v1:${userId}`;
const searchKey = (userId: string) => `spectron:issue-search:v1:${userId}`;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === "string");
}

export function readFilters(userId: string): Record<string, TaskFilters> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(filtersKey(userId)) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const filters = Object.entries(parsed).flatMap(([scope, value]) => {
      if (!value || typeof value !== "object") return [];
      // Older versions used a separate type field or a single typeId.
      const filter = value.field === "type"
        ? { ...value, field: "trigger", values: [], typeIds: value.values }
        : { ...value, typeIds: value.typeIds ?? (value.typeId ? [value.typeId] : []) };
      if (
        (filter.field !== "state" && filter.field !== "trigger") ||
        !isStringArray(filter.values) ||
        typeof filter.deleted !== "boolean" ||
        !isStringArray(filter.typeIds) ||
        (filter.priorityIds !== undefined && !isStringArray(filter.priorityIds)) ||
        (filter.tagIds !== undefined && !isStringArray(filter.tagIds)) ||
        (filter.projectIds !== undefined && !isStringArray(filter.projectIds)) ||
        (filter.sprint !== undefined && typeof filter.sprint !== "string") ||
        (filter.dateField !== undefined && !["updatedAt", "createdAt", "startAt", "finishAt"].includes(filter.dateField)) ||
        (filter.datePreset !== undefined && !["week", "month", "custom"].includes(filter.datePreset)) ||
        (filter.dateFrom !== undefined && typeof filter.dateFrom !== "string") ||
        (filter.dateTo !== undefined && typeof filter.dateTo !== "string")
      ) return [];
      return [[scope, filter] as const];
    });
    return Object.fromEntries(filters);
  } catch {
    return {};
  }
}

export function saveFilter(userId: string, scope: string, filter: TaskFilters) {
  try {
    // Another tab may have changed a different view since this one loaded.
    localStorage.setItem(filtersKey(userId), JSON.stringify({ ...readFilters(userId), [scope]: filter }));
  } catch {
    // The current view still works when storage is disabled or full.
  }
}

export function readSidebarCollapsed(userId: string) {
  try {
    return localStorage.getItem(sidebarKey(userId)) === "true";
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(userId: string, collapsed: boolean) {
  try {
    localStorage.setItem(sidebarKey(userId), String(collapsed));
  } catch {
    // Storage is optional.
  }
}

// Free text belongs to this tab and only the view where it was entered.
type IssueSearch = { scope: string; query: string };

export function readSearch(userId: string): IssueSearch | null {
  try {
    const search = JSON.parse(sessionStorage.getItem(searchKey(userId)) ?? "null");
    return typeof search?.scope === "string" && typeof search.query === "string" ? search : null;
  } catch {
    return null;
  }
}

export function saveSearch(userId: string, search: IssueSearch | null) {
  try {
    if (search?.query) sessionStorage.setItem(searchKey(userId), JSON.stringify(search));
    else sessionStorage.removeItem(searchKey(userId));
  } catch {
    // Storage is optional.
  }
}
