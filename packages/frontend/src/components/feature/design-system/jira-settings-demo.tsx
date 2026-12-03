import { useMemo } from "react";
import { applyJiraMappingChanges, type ExportConfig, type IssueSettings, type JiraConnection, type JiraMetadata, type ProjectMemberSummary } from "@spectron/shared";
import { JiraSettings, type JiraActions } from "../project/jira-settings";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (id: string, name: string, position: number) => ({ id, projectId: "demo", name, position, color: null, deletedAt: null });
const metadata: JiraMetadata = {
  statuses: [
    { id: "1", name: "To Do" },
    { id: "3", name: "In Progress" },
    { id: "10010", name: "In Review" },
    { id: "10001", name: "Done" },
  ],
  priorities: [
    { id: "1", name: "Highest" },
    { id: "2", name: "High" },
    { id: "3", name: "Medium" },
    { id: "4", name: "Low" },
  ],
  issueTypes: [
    { id: "10001", name: "Task" },
    { id: "10002", name: "Bug" },
    { id: "10003", name: "Story" },
  ],
  fields: [
    { id: "customfield_10016", name: "Story Points", schema: { type: "number" } },
    { id: "customfield_10020", name: "Sprint", schema: { type: "array" } },
    { id: "duedate", name: "Due date", schema: { type: "date" } },
    { id: "customfield_10031", name: "Customer", schema: { type: "string" } },
  ],
  users: ["Marina Orlova", "Alexey Smirnov", "Dina Karimova", "Pavel Zotov"].map((displayName, index) => ({ accountId: `acc-${index + 1}`, displayName })),
};

/** The Jira settings page over an in-memory connection: nothing leaves the browser. */
export function JiraSettingsDemo() {
  const actions = useMemo<JiraActions>(() => {
    const settings: IssueSettings = {
      states: [
        { ...option("s1", "Open", 0), trigger: "opened", isDefault: true },
        { ...option("s2", "In progress", 1), trigger: "in_progress", isDefault: false },
        { ...option("s3", "Done", 2), trigger: "finished", isDefault: false },
      ],
      priorities: [option("p1", "High", 0), option("p2", "Normal", 1), option("p3", "Low", 2)],
      fields: [{ id: "f1", name: "Story points", type: "number", externalId: null }],
    };
    const members: ProjectMemberSummary[] = ["Marina Orlova", "Alexey Smirnov", "Dina Karimova"].map((name, index) => ({
      id: `u${index + 1}`,
      name,
      email: `${name.split(" ")[0]!.toLowerCase()}@spectron.dev`,
      role: index ? "member" : "owner",
      joinedAt: "2026-10-01T09:00:00.000Z",
    }));
    let connection: JiraConnection = {
      id: "demo",
      baseUrl: "https://team.atlassian.net",
      projectKey: "TEAM",
      email: "owner@spectron.dev",
      issueTypeId: "10001",
      createdAt: "2026-11-02T09:00:00.000Z",
      scheduleMinutes: 60,
      nextImportAt: "2026-12-02T16:00:00.000Z",
      lastScheduledAt: "2026-12-02T15:00:00.000Z",
      lastScheduleResult: "12 imported, 0 failed.",
      importRunId: null,
      importCancelled: false,
      importProgress: null,
      mappings: {
        statuses: { 1: "s1", 3: "s2", 10001: "s3" },
        priorities: { 2: "p1", 3: "p2" },
        fields: { customfield_10016: "f1", customfield_10020: null },
        users: { "acc-1": "u1" },
      },
      lastImportedAt: "2026-12-02T15:00:21.000Z",
      enabled: true,
    };
    let exportConfig: ExportConfig = { mode: "on_save", intervalMinutes: 60, actions: ["issue.create", "issue.update", "comment.create"] };
    return {
      exports: {
        get: async () => ({
          config: exportConfig,
          nextRunAt: null,
          counts: { pending: 0, running: 0, succeeded: 18, failed: 0, cancelled: 0 },
          entries: [],
        }),
        save: async (config) => {
          exportConfig = config;
        },
        retry: async () => {},
        reconcile: async () => {},
      },
      test: async () => {
        await wait(600);
        return { issueTypes: metadata.issueTypes };
      },
      get: async () => connection,
      save: async (config) => {
        await wait(400);
        connection = { ...connection, email: config.email, issueTypeId: config.issueTypeId };
        return connection;
      },
      setEnabled: async (enabled) => {
        await wait(300);
        const progress = connection.importProgress;
        connection = {
          ...connection,
          enabled,
          ...(!enabled && { importRunId: null, importProgress: progress?.status === "running" ? { ...progress, status: "stopped" as const, currentKey: null } : (progress ?? null) }),
        };
      },
      discover: async () => {
        await wait(700);
        return metadata;
      },
      mappings: async (changes) => {
        await wait(400);
        connection = { ...connection, mappings: applyJiraMappingChanges(connection.mappings, changes) };
      },
      schedule: async (minutes) => {
        await wait(300);
        connection = { ...connection, scheduleMinutes: minutes, nextImportAt: minutes ? "2026-12-02T16:00:00.000Z" : null };
        return connection;
      },
      startFullImport: async () => {
        const id = `run-${Date.now()}`;
        connection = {
          ...connection,
          importRunId: id,
          importProgress: { id, kind: "full", status: "running", imported: 48, failed: 0, total: 214, currentKey: "TEAM-49", errors: [] },
        };
        setTimeout(() => {
          if (connection.importRunId !== id) return;
          connection = {
            ...connection,
            importRunId: null,
            importProgress: { id, kind: "full", status: "finished", imported: 214, failed: 0, total: 214, currentKey: null, errors: [] },
          };
        }, 6000);
        return connection;
      },
      startImport: async () => ({ runId: "single" }),
      stopImport: async () => {
        const progress = connection.importProgress;
        connection = { ...connection, importRunId: null, importProgress: progress ? { ...progress, status: "stopped", currentKey: null } : null };
      },
      finishImport: async () => {},
      import: async () => {},
      settings: async () => settings,
      members: async () => members,
      refresh: async () => {},
      pending: async () => [{ id: "iss_7Kq2", kind: "issue" }],
      reconcile: async () => {},
    };
  }, []);
  return (
    <div className="max-w-[760px] rounded-xl bg-surface p-6 hairline">
      <JiraSettings actions={actions} owner onBusyChange={() => {}} />
    </div>
  );
}
