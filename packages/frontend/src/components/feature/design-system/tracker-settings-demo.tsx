import { useMemo, useState } from "react";
import type {
  ExportConfig,
  IssueSettings,
  ProjectField,
  ProjectMemberSummary,
  TrackerConnection,
  TrackerMappings,
  TrackerMetadata,
} from "@spectron/shared";
import { Segmented } from "../../ui/segmented";
import { YandexSettings, type YandexActions } from "../project/yandex-settings";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (id: string, name: string, position: number) => ({ id, projectId: "demo", name, position, color: null, deletedAt: null });
const metadata: TrackerMetadata = {
  statuses: [
    { id: "1", key: "open", display: "Открыт", type: "new" },
    { id: "2", key: "inProgress", display: "В работе", type: "inProgress" },
    { id: "3", key: "needInfo", display: "Требуется информация", type: "paused" },
    { id: "4", key: "testing", display: "Тестируется", type: "inProgress" },
    { id: "5", key: "resolved", display: "Решен", type: "done" },
    { id: "6", key: "closed", display: "Закрыт", type: "done" },
  ],
  priorities: [
    { id: "5", key: "blocker", display: "Блокер" },
    { id: "4", key: "critical", display: "Критичный" },
    { id: "3", key: "normal", display: "Средний" },
    { id: "2", key: "minor", display: "Незначительный" },
    { id: "1", key: "trivial", display: "Тривиальный" },
  ],
  issueTypes: [
    { id: "1", key: "task", name: "Задача" },
    { id: "2", key: "bug", name: "Ошибка" },
  ],
  users: ["Marina Orlova", "Alexey Smirnov", "Dina Karimova", "Pavel Zotov", "Olga Belova", "Timur Akhmetov", "Vera Lind", "Igor Nesterov", "Sofia Marchenko", "Roman Kuzin"]
    .map((display, index) => ({ id: String(1130000000000 + index), display })),
  fields: [
    { id: "summary", key: "summary", name: "Summary", display: "Summary", schema: { type: "string" } },
    { id: "start", key: "start", name: "Start date", display: "Дата начала", schema: { type: "date" } },
    { id: "dueDate", key: "dueDate", name: "Due date", display: "Дедлайн", schema: { type: "date" } },
    { id: "storyPoints", key: "storyPoints", name: "Story Points", display: "Story Points", schema: { type: "float" } },
    { id: "components", key: "components", name: "Components", display: "Компоненты", schema: { type: "array" } },
    { id: "qaEngineer", key: "qaEngineer", name: "QA engineer", display: "QA-инженер", schema: { type: "user" } },
    { id: "customer", key: "customer", name: "Customer", display: "Заказчик", schema: { type: "string" } },
  ],
};

/** The Tracker settings page over an in-memory connection: nothing leaves the browser. */
export function TrackerSettingsDemo() {
  const [start, setStart] = useState<"connected" | "new">("connected");
  const actions = useMemo<YandexActions>(() => {
    let settings: IssueSettings = {
      states: [
        { ...option("s1", "Open", 0), trigger: "opened", isDefault: true },
        { ...option("s2", "In progress", 1), trigger: "in_progress", isDefault: false },
        { ...option("s3", "Done", 2), trigger: "finished", isDefault: false },
        { ...option("s4", "Closed", 3), trigger: "finished", isDefault: false },
      ],
      priorities: [option("p1", "Critical", 0), option("p2", "Normal", 1), option("p3", "Low", 2)],
      issueTypes: [
        { ...option("t1", "Task", 0), isDefault: true },
        { ...option("t2", "Bug", 1), isDefault: false },
      ],
      fields: [
        { id: "f1", name: "Start date", type: "date", externalId: null },
        { id: "f2", name: "Customer", type: "text", externalId: null },
      ],
    };
    const members: ProjectMemberSummary[] = ["Marina Orlova", "Alexey Smirnov", "Dina Karimova"].map((name, index) => ({
      id: `u${index + 1}`,
      name,
      email: `${name.split(" ")[0]!.toLowerCase()}@spectron.dev`,
      role: index ? "member" : "owner",
      joinedAt: "2026-10-01T09:00:00.000Z",
    }));
    const mappings: TrackerMappings =
      start === "new"
        ? { statuses: {}, priorities: {}, users: {}, fields: {} }
        : {
            statuses: { 1: "s1", 2: "s2", 5: "s3", 6: "s4" },
            priorities: { 4: "p1", 3: "p2" },
            users: { 1130000000000: "u1", 1130000000001: "u2" },
            fields: { start: "f1", components: null },
          };
    let connection: TrackerConnection | null =
      start === "new"
        ? null
        : { organizationType: "cloud", organizationId: "bpf3crucp1v2", queue: "SPC", mappings, hasToken: true, enabled: true, createdAt: "2026-11-02T09:00:00.000Z", synced: true, linkedIssues: 214,
            scheduleMinutes: null, scheduleNeedsOwner: false, nextImportAt: null, lastScheduledAt: null, lastScheduleResult: null };
    let exportConfig: ExportConfig = { mode: "off", intervalMinutes: 60, actions: ["issue.create", "issue.update", "comment.create"] };
    let count = 0;
    return {
      exports: {
        get: async () => ({
          config: exportConfig,
          nextRunAt: null,
          counts: { pending: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 },
          entries: [],
        }),
        save: async (config) => {
          exportConfig = config;
        },
        retry: async () => {},
        reconcile: async () => {},
      },
      get: async () => {
        await wait(250);
        return connection;
      },
      schedule: async (minutes) => {
        await wait(300);
        if (connection) connection = {
          ...connection, scheduleMinutes: minutes, scheduleNeedsOwner: false,
          nextImportAt: minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null,
        };
      },
      test: async (config) => {
        await wait(700);
        if (config.queue === "NOPE") throw new Error("Tracker has no queue NOPE, or the token cannot read it.");
      },
      save: async (config, next) => {
        await wait(500);
        connection = {
          organizationType: config.organizationType,
          organizationId: config.organizationId,
          queue: config.queue,
          mappings: next,
          hasToken: true,
          enabled: connection?.enabled ?? true,
          createdAt: connection?.createdAt ?? new Date().toISOString(),
          synced: connection?.synced ?? false,
          linkedIssues: connection?.linkedIssues ?? 0,
          scheduleMinutes: connection?.scheduleMinutes ?? null,
          scheduleNeedsOwner: connection?.scheduleNeedsOwner ?? false,
          nextImportAt: connection?.nextImportAt ?? null,
          lastScheduledAt: connection?.lastScheduledAt ?? null,
          lastScheduleResult: connection?.lastScheduleResult ?? null,
        };
      },
      setEnabled: async (enabled) => {
        await wait(300);
        if (connection) connection = { ...connection, enabled };
      },
      metadata: async () => {
        await wait(900);
        return metadata;
      },
      run: async (direction, overwrite) => {
        await wait(1800);
        if (connection) connection = { ...connection, synced: true, linkedIssues: Math.max(connection.linkedIssues, 214) };
        // Turned off while it ran, as the server does it.
        if (!connection?.enabled) return { processed: 57, errors: ["Stopped: Yandex Tracker was turned off. 57 processed issues are saved."] };
        return {
          processed: direction === "import" ? 212 : 9,
          errors: overwrite
            ? []
            : direction === "import"
              ? ["SPC-48 has local edits. Push them before importing remote changes.", "Map status Тестируется before importing SPC-131."]
              : ["SPC-77: Tracker changed. Import before pushing; resolve simultaneous edits first."],
        };
      },
      settings: async () => settings,
      members: async () => members,
      createField: async ({ name, type }) => {
        await wait(400);
        const field: ProjectField = { id: `f${++count + 10}`, name, type, externalId: null };
        settings = { ...settings, fields: [...(settings.fields ?? []), field] };
        return field;
      },
      createOption: async ({ kind, name, trigger }) => {
        await wait(400);
        const id = `${kind[0]}${++count + 10}`;
        settings =
          kind === "state"
            ? { ...settings, states: [...settings.states, { ...option(id, name, 99), trigger: trigger ?? "opened", isDefault: false }] }
            : { ...settings, priorities: [...settings.priorities, option(id, name, 99)] };
        return { id };
      },
      refresh: async () => {},
    };
  }, [start]);
  return (
    <div className="flex flex-col gap-6">
      <Segmented
        label="Demo starting point"
        value={start}
        onChange={setStart}
        options={[
          { value: "connected", label: "Connected queue" },
          { value: "new", label: "First connection" },
        ]}
        className="self-start"
      />
      <div className="max-w-[760px] rounded-xl bg-surface p-6 hairline">
        <YandexSettings key={start} actions={actions} owner onBusyChange={() => {}} />
      </div>
    </div>
  );
}
