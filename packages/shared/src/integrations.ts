export type JiraMappings = {
  issueTypes?: Record<string, string> | undefined;
  statuses: Record<string, string>;
  priorities: Record<string, string>;
  fields: Record<string, string | null>;
  users: Record<string, string>;
};
/**
 * Rows of a Jira mapping to set; "" removes a row's entry. The server applies
 * them to the mapping as it is saved then, so rows an import filled in while
 * the page was open are kept.
 */
export type JiraMappingChanges = {
  issueTypes?: Record<string, string> | undefined;
  statuses?: Record<string, string> | undefined;
  priorities?: Record<string, string> | undefined;
  users?: Record<string, string> | undefined;
  fields?: Record<string, string | null> | undefined;
};
export function applyJiraMappingChanges(saved: JiraMappings, changes: JiraMappingChanges): JiraMappings {
  const next: Record<string, Record<string, string | null> | undefined> = { ...saved };
  for (const [kind, rows] of Object.entries(changes)) {
    if (!rows) continue;
    const group = { ...next[kind] };
    for (const [id, value] of Object.entries(rows)) {
      if (value === "") delete group[id];
      else group[id] = value;
    }
    next[kind] = group;
  }
  return next as JiraMappings;
}
export type JiraConfigInput = {
  baseUrl: string;
  projectKey: string;
  email: string;
  apiToken?: string | undefined;
  issueTypeId: string;
};
export type JiraImportProgress = {
  id: string;
  kind: "full" | "scheduled";
  status: "queued" | "running" | "finished" | "stopped" | "failed";
  imported: number;
  failed: number;
  total?: number;
  totalIsEstimate?: boolean;
  currentKey: string | null;
  errors: { id: string; key: string; error: string }[];
  message?: string;
};

export function jiraImportActivity(c: JiraConnection) {
  if (!c.importRunId) return null;
  if (c.importCancelled) return "Stopping import…";
  const p = c.importProgress;
  if (!p || p.id !== c.importRunId) return "Importing…";
  if (p.status === "queued") return "Full import queued…";
  return `Importing${p.currentKey ? " " + p.currentKey : "…"} · ${p.imported} imported${p.failed ? ", " + p.failed + " failed" : ""}`;
}

export type JiraConnection = Omit<JiraConfigInput, "apiToken"> & {
  id: string;
  createdAt?: string;
  scheduleMinutes: number | null;
  nextImportAt: string | null;
  lastScheduledAt: string | null;
  lastScheduleResult: string | null;
  importRunId?: string | null;
  importCancelled?: boolean;
  importProgress?: JiraImportProgress | null;
  mappings: JiraMappings;
  lastImportedAt: string | null;
  /** Off: nothing is imported, pushed or exported until the owner turns it back on. */
  enabled: boolean;
};
export type JiraMetadata = {
  statuses: { id: string; name: string }[];
  priorities: { id: string; name: string }[];
  fields: {
    id: string;
    name: string;
    schema?: { type?: string; custom?: string };
  }[];
  users: { accountId: string; displayName: string; emailAddress?: string }[];
  issueTypes: { id: string; name: string }[];
};

/** Mapping targets that are not project fields: Jira labels become tags, Jira's Sprint field becomes sprints. */
export const jiraTagsTarget = "issue:tags";
export const jiraSprintsTarget = "issue:sprints";
export const isJiraListTarget = (value: unknown) => value === jiraTagsTarget || value === jiraSprintsTarget;
/** Jira Software's Sprint field, whatever its id is on a site. */
export const isJiraSprintField = (field: { schema?: { custom?: string } } | undefined) =>
  field?.schema?.custom === "com.pyxis.greenhopper.jira:gh-sprint";

/** Pending field mapping, replaced by a project field ID during the next import. */
export const createJiraFieldOnImport = "jira:create-field";

export const createJiraJsonOnImport = "jira:create-json";
export function isPendingJiraField(value: unknown) {
  return value === createJiraFieldOnImport || value === createJiraJsonOnImport;
}

export function jiraProjectFieldType(field: JiraMetadata["fields"][number]): import("./issues").ProjectField["type"] {
  switch (field.schema?.type) {
    case "string": return "text";
    case "number":
    case "integer": return "number";
    case "date": return "date";
    case "datetime": return "datetime";
    case "user": return "user";
    default: return "json";
  }
}

/** Suggest only unambiguous, unused name matches; explicit mappings always win. */
export function matchJiraStatuses(
  remote: { id: string; name: string }[],
  local: { id: string; name: string; deletedAt?: string | Date | null }[],
  existing: Record<string, string>,
): Record<string, string> {
  const normalize = (name: string) => name.trim().toLowerCase();
  const statuses = [...new Map(remote.map((s) => [s.id, s])).values()];
  const active = local.filter((s) => !s.deletedAt);
  const result = { ...existing };
  const used = new Set(Object.values(existing));
  for (const status of statuses) {
    if (Object.hasOwn(existing, status.id)) continue;
    const name = normalize(status.name);
    if (
      !name ||
      statuses.filter((s) => normalize(s.name) === name).length !== 1
    )
      continue;
    const candidates = active.filter((s) => normalize(s.name) === name);
    if (candidates.length !== 1 || used.has(candidates[0]!.id)) continue;
    result[status.id] = candidates[0]!.id;
    used.add(candidates[0]!.id);
  }
  return result;
}

/** Yandex Tracker: remote ID → local ID; null is an explicit "leave it". */
export type TrackerMappings = {
  statuses: Record<string, string | null>;
  priorities: Record<string, string | null>;
  issueTypes?: Record<string, string | null> | undefined;
  users: Record<string, string | null>;
  fields: Record<string, string | null>;
};
export type TrackerConfigInput = {
  organizationType: "cloud" | "360";
  organizationId: string;
  queue: string;
  /** Left out to keep the saved token. */
  token?: string | undefined;
};
export type TrackerImportInterval = 1 | 5 | 15 | 60 | 1440;
export type TrackerConnection = Omit<TrackerConfigInput, "token"> & {
  mappings: TrackerMappings;
  hasToken: boolean;
  /** Off: nothing is imported, pushed or exported until the owner turns it back on. */
  enabled: boolean;
  createdAt: string;
  /** Records have synced, so the organization and queue can no longer change. */
  synced: boolean;
  linkedIssues: number;
  scheduleMinutes: TrackerImportInterval | null;
  scheduleNeedsOwner: boolean;
  nextImportAt: string | null;
  lastScheduledAt: string | null;
  lastScheduleResult: string | null;
};
type TrackerOption = { id: string; key?: string; name?: string; display?: string; type?: string };
export type TrackerMetadata = {
  statuses: TrackerOption[];
  priorities: (TrackerOption & { available?: boolean | null })[];
  issueTypes: TrackerOption[];
  fields: (TrackerOption & { schema?: { type?: string } })[];
  users: { id: string; display: string }[];
};
export type TrackerRunResult = { processed: number; errors: string[] };
/**
 * One issue synced from its menu: its Tracker key, whether it was just created
 * there, and whether something changed on both sides, so nothing was replaced.
 * Keeping this side's version is not offered when worklogs changed on both sides.
 * `waitingWorklogs` counts worklog creates whose outcome is unknown: they wait
 * for reconciliation in the export log and are not sent again.
 */
export type TrackerIssueSyncResult = {
  key: string | null; created: boolean; conflict: boolean; canKeepMine: boolean; waitingWorklogs: number;
};

export const trackerTimingFields = {
  estimation: "estimateTime",
  start: "startAt",
  deadline: "finishAt",
} as const;

/** Built-in Tracker fields with their own mapping; never offered as custom fields. */
export const trackerReservedFields: readonly string[] = [
  "summary",
  "description",
  "queue",
  "status",
  "priority",
  "assignee",
  "createdBy",
  "unique",
  "version",
];
