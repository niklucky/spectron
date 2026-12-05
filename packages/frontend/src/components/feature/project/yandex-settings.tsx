import { useEffect, useMemo, useRef, useState } from "react";
import {
  issueTriggers,
  matchTrackerMappings,
  trackerFieldType,
  trackerReservedFields,
  trackerTimingFields,
  type IssueSettings,
  type IssueTrigger,
  type ProjectMemberSummary,
  type TrackerConfigInput,
  type TrackerConnection,
  type TrackerImportInterval,
  type TrackerMappings,
  type TrackerMetadata,
  type TrackerRunResult,
} from "@spectron/shared";
import { Field, Input, Select } from "../../ui/input";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { Pill } from "../../ui/pill";
import { Segmented } from "../../ui/segmented";
import { Spinner } from "../../ui/status";
import { Disclosure, Feedback, Note, SettingsSection } from "../../ui/settings";
import { ExportSettings, type ExportActions } from "./export-settings";
import { IntegrationEnabled } from "./integration-enabled";
import { IntegrationSyncLog } from "./integration-sync-log";
import { MappingList, MappingPicker, MappingRow, type MappingChoice } from "./mapping-picker";
import { availableMappingOptions, mappingRows, sameMappings } from "../../../lib/mapping-rows";
import { formatDateTime } from "../../../lib/date-format";

type CreatedFieldType = "text" | "date" | "number" | "user";
type Direction = "import" | "push";
export type YandexActions = {
  exports: ExportActions;
  get: () => Promise<TrackerConnection | null>;
  schedule: (minutes: TrackerImportInterval | null) => Promise<unknown>;
  test: (config: TrackerConfigInput) => Promise<unknown>;
  save: (config: TrackerConfigInput, mappings: TrackerMappings) => Promise<unknown>;
  /** The off switch: nothing is imported, pushed or exported while it is off. */
  setEnabled: (enabled: boolean) => Promise<unknown>;
  /** Statuses, priorities, issue types, fields and users of the saved connection. */
  metadata: () => Promise<TrackerMetadata>;
  run: (direction: Direction, overwriteConflicts: boolean) => Promise<TrackerRunResult>;
  settings: () => Promise<IssueSettings>;
  members: () => Promise<ProjectMemberSummary[]>;
  createField: (input: { name: string; type: CreatedFieldType }) => Promise<{ id: string }>;
  createOption: (input: { kind: "state" | "priority"; name: string; trigger?: IssueTrigger | undefined }) => Promise<{ id: string }>;
  /** Reloads the workspace after a sync changed its issues. */
  refresh: () => Promise<void>;
};

const kinds = ["statuses", "priorities", "issueTypes", "users", "fields"] as const;
type Kind = (typeof kinds)[number];
type EditableMappings = { [K in Kind]: NonNullable<TrackerMappings[K]> };
type Scope = "connection" | "mapping" | "schedule" | "sync";
const createChoice = "tracker:create";
const groups: Record<Kind, { title: string; one: string; clear: string; search: string; create?: string; note: string }> = {
  statuses: {
    title: "Statuses",
    one: "status",
    clear: "Not mapped",
    search: "Search states…",
    create: "Create a state…",
    note: "Issues in a status without a state are skipped on import. A state stands for one Tracker status.",
  },
  priorities: {
    title: "Priorities",
    one: "priority",
    clear: "No priority",
    search: "Search priorities…",
    create: "Create a priority…",
    note: "Issues with an unmapped priority import without one.",
  },
  issueTypes: {
    title: "Issue types",
    one: "issue type",
    clear: "Do not map",
    search: "Search issue types…",
    note: "Save your mapping to fill blank issue types on the next import, including issues you’ve already imported.",
  },
  users: {
    title: "Users",
    one: "user",
    clear: "Not linked",
    search: "Search members…",
    note: "Link Tracker users to project members. Unlinked authors keep their Tracker name, and unlinked assignees import as unassigned.",
  },
  fields: {
    title: "Fields",
    one: "field",
    clear: "Ignore",
    search: "Search fields…",
    create: "Create a field…",
    note: "Map Tracker fields to project fields of the same type. Estimate, Start date and Due date use their built-in fields by default.",
  },
};
const triggerNames: Record<IssueTrigger, string> = {
  opened: "Opened",
  in_progress: "In progress",
  blocked: "Blocked",
  cancelled: "Cancelled",
  finished: "Finished",
};
/** Tracker's own status types, as a starting category for a state created from one. */
const statusTriggers: Record<string, IssueTrigger> = {
  new: "opened",
  inProgress: "in_progress",
  paused: "blocked",
  done: "finished",
  cancelled: "cancelled",
};
const conflict = /local edits|local changes|Tracker changed|changed in Tracker/;

const emptyMappings = (): EditableMappings => ({ statuses: {}, priorities: {}, issueTypes: {}, users: {}, fields: {} });
const blank = (): TrackerConfigInput => ({ organizationType: "cloud", organizationId: "", queue: "", token: "" });
const savedConfig = (c: TrackerConnection): TrackerConfigInput => ({
  organizationType: c.organizationType,
  organizationId: c.organizationId,
  queue: c.queue,
  token: "",
});
const remoteName = (remote: { id: string; display?: string; name?: string }) => String(remote.display || remote.name || remote.id);
/**
 * An older mapping can be keyed by a status or priority key, which imports
 * accept as well as the ID. Such an entry belongs to its row, not beside it.
 */
function byId(mappings: EditableMappings, metadata: TrackerMetadata | null): EditableMappings {
  if (!metadata) return mappings;
  const moved = (saved: Record<string, string | null>, remote: { id: string; key?: string }[]) => {
    const rows = { ...saved };
    for (const item of remote) {
      const id = String(item.id);
      if (!item.key || item.key === id || !Object.hasOwn(rows, item.key) || Object.hasOwn(rows, id)) continue;
      rows[id] = rows[item.key]!;
      delete rows[item.key];
    }
    return rows;
  };
  return { ...mappings, statuses: moved(mappings.statuses, metadata.statuses), priorities: moved(mappings.priorities, metadata.priorities) };
}
const customFields = (metadata: TrackerMetadata) => metadata.fields.filter((field) => !trackerReservedFields.includes(String(field.id)));
const plural = (count: number, one: string, many = one + "s") => `${count.toLocaleString()} ${count === 1 ? one : many}`;
const message = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

type Creating = { kind: "statuses" | "priorities" | "fields"; remoteId: string; name: string; type: CreatedFieldType; trigger: IssueTrigger };

export function YandexSettings({
  actions,
  owner,
  onBusyChange,
}: {
  actions: YandexActions;
  owner: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [connection, setConnection] = useState<TrackerConnection | null>(null);
  const [config, setConfig] = useState<TrackerConfigInput>(blank);
  const [editingConnection, setEditingConnection] = useState(false);
  const [testStatus, setTestStatus] = useState<"idle" | "testing" | "success" | "error">("idle");
  const [testError, setTestError] = useState("");
  const testing = testStatus === "testing";
  const [settings, setSettings] = useState<IssueSettings>({ states: [], priorities: [] });
  const [members, setMembers] = useState<ProjectMemberSummary[]>([]);
  const [metadata, setMetadata] = useState<TrackerMetadata | null>(null);
  const [metadataLoading, setMetadataLoading] = useState(false);
  const [metadataError, setMetadataError] = useState("");
  const [metadataRevision, setMetadataRevision] = useState(0);
  // The mapping is always editable. This is the unsaved version; null while
  // the page shows what is saved, so Save and Discard appear only after a change.
  const [draft, setDraft] = useState<EditableMappings | null>(null);
  // Rows filled in by name matching, until the owner touches them.
  const [suggested, setSuggested] = useState<ReadonlySet<string>>(new Set());
  const [openKind, setOpenKind] = useState<Kind | null>(null);
  const [filters, setFilters] = useState<Record<Kind, string>>({ statuses: "", priorities: "", issueTypes: "", users: "", fields: "" });
  const [creating, setCreating] = useState<Creating | null>(null);
  const [busy, setBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  // The Enabled switch works on its own: turning it off is how a running sync is stopped.
  const [toggling, setToggling] = useState(false);
  const [switched, setSwitched] = useState<{ error?: string; feedback?: string }>({});
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  // Which section the last operation belonged to, so its outcome shows beside
  // the controls that triggered it.
  const [scope, setScope] = useState<Scope>("connection");
  const [overwrite, setOverwrite] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState<TrackerImportInterval | null | undefined>(undefined);
  const [confirming, setConfirming] = useState<Direction | null>(null);
  const [running, setRunning] = useState<Direction | null>(null);
  const [result, setResult] = useState<(TrackerRunResult & { direction: Direction }) | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const lock = useRef(false);
  // Counts finished switch flips, so an older answer does not undo a newer one.
  const flips = useRef(0);
  // A connection with nothing mapped yet gets its name matches filled in once.
  const fillEmptyMapping = useRef(true);
  const opened = useRef(false);
  const locked = busy || exportBusy || toggling;

  useEffect(() => {
    onBusyChange(locked);
    return () => onBusyChange(false);
  }, [locked, onBusyChange]);

  useEffect(() => {
    if (!owner) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError("");
    Promise.all([actions.get(), actions.settings(), actions.members()])
      .then(([saved, issueSettings, people]) => {
        if (!active) return;
        setConnection(saved);
        setSettings(issueSettings);
        setMembers(people);
        if (saved) setConfig(savedConfig(saved));
        // Nothing to edit yet: the form is the create form, so it is open.
        else setEditingConnection(true);
      })
      .catch((cause) => {
        if (active) setLoadError(message(cause, "Could not load the integration."));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [actions, owner, reload]);

  const scheduleEnabled = !!connection?.scheduleMinutes && connection.enabled;
  useEffect(() => {
    if (!scheduleEnabled || locked) return;
    let active = true;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending) return;
      pending = true;
      try {
        const latest = await actions.get();
        if (active && latest) setConnection(latest);
      } catch {
        // Keep showing the last known result when the API is briefly unavailable.
      } finally {
        pending = false;
      }
    }, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [actions, scheduleEnabled, locked]);

  const connected = !!connection;
  useEffect(() => {
    if (!connected) {
      setMetadata(null);
      return;
    }
    let active = true;
    setMetadataLoading(true);
    setMetadataError("");
    actions
      .metadata()
      .then((data) => {
        if (active) setMetadata(data);
      })
      .catch((cause) => {
        if (active) setMetadataError(message(cause, "Tracker did not answer."));
      })
      .finally(() => {
        if (active) setMetadataLoading(false);
      });
    return () => {
      active = false;
    };
  }, [actions, connected, metadataRevision]);

  const local = useMemo(
    () => ({
      statuses: settings.states.filter((state) => !state.deletedAt),
      priorities: settings.priorities.filter((priority) => !priority.deletedAt),
      issueTypes: (settings.issueTypes ?? []).filter((type) => !type.deletedAt),
      users: members,
      fields: settings.fields ?? [],
    }),
    [settings, members],
  );
  // The saved mapping as the page edits it. Only what the server would refuse
  // is left out: values the project no longer has, and links to people who left
  // it. Entries for values Tracker no longer lists stay and show as rows of
  // their own, since an issue can still sit in a status that left the workflow.
  // `stale` counts the entries to clear so the page can offer Save immediately.
  const { base, stale } = useMemo(() => {
    const saved = connection?.mappings ?? emptyMappings();
    let stale = 0;
    const kept = (kind: Kind) =>
      Object.fromEntries(
        Object.entries(saved[kind] ?? {}).filter(([id, value]) => {
          const valid = !!id && id !== "undefined" && id !== "null" && (value === null || local[kind].some((option) => option.id === value));
          if (!valid) stale++;
          return valid;
        }),
      );
    // Stale entries are found without Tracker's options, so they can be saved
    // away while Tracker does not answer.
    const base = byId({
      statuses: kept("statuses"), priorities: kept("priorities"), issueTypes: kept("issueTypes"),
      fields: kept("fields"), users: kept("users"),
    }, metadata);
    return { base, stale };
  }, [connection, metadata, local]);
  // The draft was made from the options loaded then; a refresh can bring a
  // status back, and its row must hold the same entry as in `base`.
  const mappings = useMemo(() => (draft ? byId(draft, metadata) : base), [draft, base, metadata]);
  // Unmapped rows with exactly one project value of the same name and type.
  const matches = useMemo(() => {
    const found: [Kind, string, string][] = [];
    if (!metadata) return found;
    for (const kind of ["statuses", "priorities", "issueTypes", "fields"] as const) {
      const remote = kind === "fields" ? customFields(metadata).filter((field) => !Object.hasOwn(trackerTimingFields, field.id))
        : kind === "priorities" ? metadata.priorities.filter((priority) => priority.available !== false)
        : metadata[kind];
      // A value an entry outside Tracker's current list still holds is taken too.
      const taken = new Set(Object.values(mappings[kind]));
      for (const [id, value] of Object.entries(matchTrackerMappings(kind, remote, local[kind], mappings[kind])))
        if (value && !Object.hasOwn(mappings[kind], id) && !taken.has(value)) found.push([kind, id, value]);
    }
    return found;
  }, [metadata, local, mappings]);

  function fillMatches() {
    const next = { ...mappings };
    for (const [kind, id, value] of matches) next[kind] = { ...next[kind], [id]: value };
    setDraft(next);
    setSuggested((previous) => new Set([...previous, ...matches.map(([kind, id]) => `${kind}:${id}`)]));
  }
  function discard() {
    setDraft(null);
    setSuggested(new Set());
    setCreating(null);
  }

  const nothingMapped = !!connection && kinds.every((kind) => !Object.keys(connection.mappings[kind] ?? {}).length);
  useEffect(() => {
    if (!metadata) return;
    if (!opened.current) {
      opened.current = true;
      setOpenKind(metadata.statuses.some((status) => !mappings.statuses[String(status.id)]) ? "statuses" : null);
    }
    if (!nothingMapped || draft || !fillEmptyMapping.current) return;
    fillEmptyMapping.current = false;
    if (matches.length) fillMatches();
    // Only when the options arrive for a connection.
  }, [metadata, nothingMapped]);

  async function run(action: () => Promise<void>, where: Scope) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setScope(where);
    setError("");
    setFeedback("");
    setSwitched({});
    try {
      await action();
    } catch (cause) {
      setError(message(cause, "The operation failed."));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const set = (key: keyof TrackerConfigInput, value: string) => {
    setTestStatus("idle");
    setConfig((previous) => ({ ...previous, [key]: value }));
  };
  const targetChanged =
    !!connection &&
    (config.organizationType !== connection.organizationType ||
      config.organizationId.trim() !== connection.organizationId ||
      config.queue.trim() !== connection.queue);
  const credentials = (): TrackerConfigInput => ({
    organizationType: config.organizationType,
    organizationId: config.organizationId.trim(),
    queue: config.queue.trim(),
    ...(config.token?.trim() ? { token: config.token.trim() } : {}),
  });

  async function testConnection() {
    if (testing || locked) return;
    if (editingConnection && !form.current?.reportValidity()) return;
    setTestStatus("testing");
    setTestError("");
    try {
      await actions.test(connection && !editingConnection ? { ...savedConfig(connection), token: undefined } : credentials());
      setTestStatus("success");
    } catch (cause) {
      setTestError(message(cause, "Could not connect to Tracker."));
      setTestStatus("error");
    }
  }
  function saveConnection() {
    void run(async () => {
      const first = !connection;
      // `base`, not the mapping as saved: a row that points to a deleted
      // project value would make the server refuse the new credentials too.
      await actions.save(credentials(), first || targetChanged ? emptyMappings() : base);
      const latest = await actions.get();
      setConnection(latest);
      if (latest) setConfig(savedConfig(latest));
      setEditingConnection(false);
      setTestStatus("idle");
      if (first || targetChanged) {
        // Another queue has other statuses and people: start its mapping over.
        discard();
        setMetadata(null);
        setResult(null);
        fillEmptyMapping.current = true;
        opened.current = false;
      }
      setMetadataRevision((value) => value + 1);
      setFeedback(first ? `Connected to ${latest?.queue ?? "Tracker"}. Map its statuses below, then import.` : "Connection saved.");
    }, "connection");
  }
  function saveMapping() {
    if (!connection) return;
    void run(async () => {
      await actions.save({ ...savedConfig(connection), token: undefined }, mappings);
      const latest = await actions.get();
      setConnection(latest);
      discard();
      setFeedback("Mapping saved.");
    }, "mapping");
  }
  function saveSchedule() {
    const minutes = scheduleDraft === undefined ? connection?.scheduleMinutes : scheduleDraft;
    if (minutes === undefined) return;
    void run(async () => {
      await actions.schedule(minutes);
      setConnection(await actions.get());
      setScheduleDraft(undefined);
      setFeedback("Import schedule saved.");
    }, "schedule");
  }
  async function toggle(enabled: boolean) {
    // Not through run(): a sync holds its lock for as long as it takes.
    if (toggling || (locked && !running)) return;
    const stopping = !enabled && !!running;
    setToggling(true);
    setSwitched({});
    try {
      await actions.setEnabled(enabled);
      const latest = await actions.get();
      flips.current++;
      // Only the switch: a sync that ends meanwhile brings the rest.
      setConnection((shown) => (shown && latest ? { ...shown, enabled: latest.enabled, nextImportAt: latest.nextImportAt } : latest));
      setConfirming(null);
      // Issues offer "Push to Tracker" only while it is on.
      await actions.refresh().catch(() => {});
      setSwitched({
        feedback: enabled
          ? "Yandex Tracker is on."
          : `Yandex Tracker is off. Queued exports were cancelled.${stopping ? " The sync stops after the issue it is on." : ""}`,
      });
    } catch (cause) {
      setSwitched({ error: message(cause, "Could not change the switch.") });
    } finally {
      setToggling(false);
    }
  }
  function sync(direction: Direction) {
    setConfirming(null);
    void run(async () => {
      setRunning(direction);
      setResult(null);
      try {
        const outcome = await actions.run(direction, overwrite);
        setResult({ ...outcome, direction });
        setOverwrite(false);
        setFeedback(
          `${direction === "import" ? "Import" : "Push"} finished: ${plural(outcome.processed, "issue")} processed` +
            (outcome.errors.length ? `, ${plural(outcome.errors.length, "problem")}.` : "."),
        );
      } finally {
        setRunning(null);
        // A sync that failed half-way has still committed what it processed.
        const before = flips.current;
        const [latest, issueSettings] = await Promise.all([actions.get(), actions.settings()]).catch(() => [null, null] as const);
        // The switch may have been flipped while this was on its way: its answer is the newer one.
        if (latest) setConnection((shown) => (shown && flips.current !== before ? { ...latest, enabled: shown.enabled } : latest));
        if (issueSettings) setSettings(issueSettings);
        await actions.refresh().catch(() => {});
      }
    }, "sync");
  }
  function create() {
    if (!creating) return;
    const target = creating;
    const name = target.name.trim();
    void run(async () => {
      const created =
        target.kind === "fields"
          ? await actions.createField({ name, type: target.type })
          : await actions.createOption({
              kind: target.kind === "statuses" ? "state" : "priority",
              name,
              trigger: target.kind === "statuses" ? target.trigger : undefined,
            });
      setSettings(await actions.settings());
      map(target.kind, target.remoteId, created.id);
      setCreating(null);
      setFeedback(`${name} is added to the project. Save the mapping to keep the link.`);
    }, "mapping");
  }
  function map(kind: Kind, id: string, value: string | null) {
    const next = { ...mappings, [kind]: { ...mappings[kind], [id]: value } };
    // Clearing a row that has nothing saved leaves it as it was, without an
    // entry: an explicit "ignore" would be a change to save.
    if (value === null && !Object.hasOwn(base[kind], id)) delete next[kind][id];
    // Back to what is saved: nothing left to save.
    setDraft(sameMappings(next, base) ? null : next);
    setSuggested((previous) => {
      if (!previous.has(`${kind}:${id}`)) return previous;
      const next = new Set(previous);
      next.delete(`${kind}:${id}`);
      return next;
    });
  }

  if (!owner) return <p className="text-sm text-ink-2">Only the project owner can manage Yandex Tracker.</p>;
  if (loading) return <p role="status" className="text-sm text-ink-3">Loading integration…</p>;
  if (loadError)
    return (
      <div className="flex flex-col items-start gap-2">
        <Feedback error={loadError} />
        <Button variant="secondary" size="sm" onClick={() => setReload((value) => value + 1)}>Try again</Button>
      </div>
    );

  const fieldInfo = new Map(metadata ? customFields(metadata).map((field) => [String(field.id), field]) : []);
  const statusInfo = new Map(metadata?.statuses.map((status) => [String(status.id), status]));
  const priorityInfo = new Map(metadata?.priorities.map((priority) => [String(priority.id), priority]));
  const unmappedStatuses = metadata ? metadata.statuses.filter((status) => !mappings.statuses[String(status.id)]).length : 0;
  // Entries that had to be left out are a change to save, too.
  const dirty = !!draft || stale > 0;
  const fixed = !!connection?.synced;
  const off = !!connection && !connection.enabled;
  const syncBlocked = dirty || editingConnection || off;

  return (
    <div className="flex flex-col gap-10">
      {connection && (
        <IntegrationEnabled
          label="Yandex Tracker enabled"
          enabled={!off}
          disabled={toggling || (locked && !running)}
          onChange={(enabled) => void toggle(enabled)}
          on={`Imports, pushes and exports run for ${connection.queue}. Turning it off stops them and cancels queued exports.`}
          off={`Off. Nothing is imported, pushed or exported. The connection, mapping, schedule and links to ${connection.queue} are kept.`}
        >
          <Feedback {...switched} />
        </IntegrationEnabled>
      )}
      <SettingsSection
        title="Connection"
        description="One Tracker queue per project. Imports and pushes run as the owner of the token, which is encrypted on the server."
        actions={
          connection && !editingConnection ? (
            <Button variant="secondary" size="sm" disabled={locked || testing} onClick={() => setEditingConnection(true)}>Edit</Button>
          ) : connection ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={locked || testing}
              onClick={() => {
                setTestStatus("idle");
                setConfig(savedConfig(connection));
                setEditingConnection(false);
              }}
            >
              Cancel
            </Button>
          ) : undefined
        }
      >
        <form
          ref={form}
          className="flex max-w-[440px] flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (editingConnection && !testing) saveConnection();
          }}
        >
          <fieldset disabled={locked || testing || !editingConnection} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
            <Field label="Organization type">
              <Select value={config.organizationType} disabled={fixed} onChange={(event) => set("organizationType", event.target.value)}>
                <option value="cloud">Yandex Cloud / Identity Hub</option>
                <option value="360">Yandex 360</option>
              </Select>
            </Field>
            <Field label="Organization ID" hint="In Tracker: Administration → Organizations.">
              <Input
                required
                maxLength={128}
                pattern="[A-Za-z0-9_\-]+"
                title="Letters, digits, hyphens and underscores"
                value={config.organizationId}
                disabled={fixed}
                onChange={(event) => set("organizationId", event.target.value)}
              />
            </Field>
            <Field label="Queue key" hint="The prefix of its issue keys: TEAM in TEAM-42.">
              <Input
                required
                maxLength={80}
                pattern="[A-Z][A-Z0-9_]*"
                title="Starts with a letter; letters, digits and underscores"
                placeholder="TEAM"
                value={config.queue}
                disabled={fixed}
                onChange={(event) => set("queue", event.target.value.toUpperCase())}
              />
            </Field>
            <Field label="OAuth token" hint="Needs access to this queue.">
              <Input
                type="password"
                required={!connection}
                autoComplete="new-password"
                placeholder={connection ? "Leave blank to keep the saved token" : "Paste the token"}
                value={config.token ?? ""}
                onChange={(event) => set("token", event.target.value)}
              />
            </Field>
          </fieldset>
          {editingConnection && fixed && (
            <Note>Issues from this queue have synced, so the organization and queue stay as they are. Connect another queue from a separate project.</Note>
          )}
          {editingConnection && targetChanged && !nothingMapped && (
            <p role="status" className="flex items-start gap-2 text-sm text-warn">
              <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
              Another organization or queue has its own statuses and people. Saving clears the mapping below.
            </p>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {editingConnection && (
              <Button type="submit" disabled={locked || testing}>
                {connection ? "Save" : "Connect Yandex Tracker"}
              </Button>
            )}
            <Button variant="secondary" disabled={locked || testing} onClick={() => void testConnection()}>
              {testing ? <Spinner size={13} /> : <Icon name="check-circle" size={14} />}
              {testing ? "Testing…" : "Test connection"}
            </Button>
          </div>
        </form>
        <Feedback
          error={testStatus === "error" ? testError : undefined}
          feedback={testStatus === "success" ? "Connection successful." : undefined}
        />
        {scope === "connection" && <Feedback error={error} feedback={feedback} />}
      </SettingsSection>

      {connection && (
        <>
          <SettingsSection
            title="Field mapping"
            description="How Tracker statuses, priorities, issue types, people and fields correspond to this project."
            actions={
              <>
                <Button variant="ghost" size="sm" disabled={locked || metadataLoading} onClick={() => setMetadataRevision((value) => value + 1)}>
                  Refresh Tracker options
                </Button>
                {draft && <Button variant="ghost" size="sm" disabled={locked} onClick={discard}>Discard</Button>}
                {dirty && <Button variant="primary" size="sm" disabled={locked} onClick={saveMapping}>Save</Button>}
              </>
            }
          >
            {metadataLoading && (
              <p role="status" className="flex items-center gap-2 text-sm text-ink-3">
                <Spinner size={13} />
                Loading options from Tracker…
              </p>
            )}
            {metadataError && (
              <p role="status" className="text-sm text-warn">
                Could not load Tracker options: {metadataError} Check the connection, then refresh. The saved mapping is shown below.
              </p>
            )}
            {stale > 0 && (
              <p role="status" className="flex items-start gap-2 text-sm text-warn">
                <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
                {plural(stale, "saved row points", "saved rows point")} to an option or member this project no longer has. Save to remove the {stale === 1 ? "mapping" : "mappings"}.
              </p>
            )}
            {metadata && unmappedStatuses > 0 && (
              <p role="status" className="flex items-start gap-2 text-sm text-warn">
                <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
                {plural(unmappedStatuses, "Tracker status has", "Tracker statuses have")} no state yet. Issues in {unmappedStatuses === 1 ? "it" : "them"} are skipped on import.
              </p>
            )}
            {suggested.size > 0 && (
              <Note>
                {plural(suggested.size, "match was", "matches were")} filled in by name, under{" "}
                {kinds.filter((kind) => [...suggested].some((key) => key.startsWith(`${kind}:`))).map((kind) => groups[kind].title).join(", ")}. Check{" "}
                {suggested.size === 1 ? "it" : "them"} before you save.
              </Note>
            )}
            {matches.length > 0 && (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-2">
                {plural(matches.length, "unmapped value has", "unmapped values have")} a match in this project by name.
                <Button variant="secondary" size="sm" disabled={locked} onClick={fillMatches}>Fill {matches.length === 1 ? "it" : "them"} in</Button>
              </p>
            )}
            <div className="flex flex-col gap-2">
              {kinds.map((kind) => {
                const group = groups[kind];
                const remote = !metadata
                  ? []
                  : kind === "fields"
                    ? customFields(metadata).map((field) => ({ id: String(field.id), name: remoteName(field) }))
                    : metadata[kind].map((item) => ({ id: String(item.id), name: remoteName(item) }));
                const rows = mappingRows(remote, Object.keys(mappings[kind]).filter((id) => kind !== "fields" || !trackerReservedFields.includes(id)));
                const query = filters[kind].trim().toLowerCase();
                const visible = query ? rows.filter((row) => row.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query)) : rows;
                const mapped = rows.filter((row) => !!mappings[kind][row.id]).length;
                const options: MappingChoice[] = kind === "fields" ? local.fields.map((field) => ({ id: field.id, name: field.name, badge: field.type })) : local[kind];
                const optionsFor = availableMappingOptions(mappings[kind]);
                const missing = kind === "statuses" && metadata ? unmappedStatuses : 0;
                return (
                  <Disclosure
                    key={kind}
                    summary={group.title}
                    defaultOpen={openKind === kind}
                    count={missing ? <span className="text-warn">{missing} not mapped</span> : `${mapped} / ${metadata ? rows.length : `${rows.length} known`}`}
                  >
                    <Note>{group.note}</Note>
                    {rows.length > 8 && (
                      <Input
                        type="search"
                        aria-label={`Filter Tracker ${group.title.toLowerCase()}`}
                        placeholder="Filter by name or ID…"
                        value={filters[kind]}
                        onChange={(event) => setFilters((previous) => ({ ...previous, [kind]: event.target.value }))}
                      />
                    )}
                    <fieldset disabled={locked || !metadata} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
                      <MappingList>
                        {visible.map((row) => {
                          const value = mappings[kind][row.id] ?? "";
                          const priority = priorityInfo.get(row.id);
                          if (kind === "priorities" && metadata && (!priority || priority.available === false)) {
                            return (
                              <MappingRow key={row.id} name={row.name} hint="Unavailable in this queue.">
                                {value && (
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="truncate">{local.priorities.find((item) => item.id === value)?.name}</span>
                                    <Button variant="secondary" size="sm" onClick={() => map("priorities", row.id, null)}>Clear mapping</Button>
                                  </div>
                                )}
                              </MappingRow>
                            );
                          }
                          const field = kind === "fields" ? fieldInfo.get(row.id) : undefined;
                          const timingField = kind === "fields" && Object.hasOwn(trackerTimingFields, row.id);
                          const hintId = field ? `tracker-field-${row.id}` : undefined;
                          const option = creating?.kind === kind && creating.remoteId === row.id ? creating : null;
                          const free = optionsFor(options, value);
                          const taken = options.length - free.length;
                          return (
                            <MappingRow
                              key={row.id}
                              name={row.name}
                              hintId={hintId}
                              hint={kind === "priorities" && priority?.available === null
                                ? "Export availability unverified."
                                : field && `Tracker type: ${field.schema?.type ?? field.type ?? "unknown"}`}
                              note={suggested.has(`${kind}:${row.id}`) && <span className="shrink-0 text-xs text-ink-3">Suggested</span>}
                              below={
                                option && (
                                  <form
                                    className="flex flex-wrap items-end gap-2 rounded-lg bg-surface-2 p-3"
                                    onSubmit={(event) => {
                                      event.preventDefault();
                                      create();
                                    }}
                                  >
                                    <Field label={kind === "fields" ? "Field name" : kind === "statuses" ? "State name" : "Priority name"} className="min-w-[160px] flex-1">
                                      <Input autoFocus required maxLength={80} value={option.name} onChange={(event) => setCreating({ ...option, name: event.target.value })} />
                                    </Field>
                                    {kind === "fields" && (
                                      <Field label="Type" className="w-28">
                                        <Select value={option.type} onChange={(event) => setCreating({ ...option, type: event.target.value as CreatedFieldType })}>
                                          <option value="text">Text</option>
                                          <option value="date">Date</option>
                                          <option value="number">Number</option>
                                          <option value="user">User</option>
                                        </Select>
                                      </Field>
                                    )}
                                    {kind === "statuses" && (
                                      <Field label="Category" className="w-36">
                                        <Select value={option.trigger} onChange={(event) => setCreating({ ...option, trigger: event.target.value as IssueTrigger })}>
                                          {issueTriggers.map((trigger) => (
                                            <option key={trigger} value={trigger}>{triggerNames[trigger]}</option>
                                          ))}
                                        </Select>
                                      </Field>
                                    )}
                                    <div className="flex items-center gap-1.5 pb-0.5">
                                      <Button type="submit" disabled={!option.name.trim()}>Add to project</Button>
                                      <Button variant="ghost" onClick={() => setCreating(null)}>Cancel</Button>
                                    </div>
                                  </form>
                                )
                              }
                            >
                              <MappingPicker
                                name={row.name}
                                label={`Map ${group.one} ${row.name}`}
                                value={value}
                                options={free}
                                footnote={taken ? `${taken} more ${taken === 1 ? "is" : "are"} mapped to other ${group.title.toLowerCase()}.` : undefined}
                                actions={group.create ? [{ id: createChoice, name: group.create }] : []}
                                clearLabel={timingField ? "Use built-in field" : group.clear}
                                searchPlaceholder={group.search}
                                hintId={hintId}
                                onChange={(id) => {
                                  if (id !== createChoice) return map(kind, row.id, id || null);
                                  if (kind === "users" || kind === "issueTypes") return;
                                  setCreating({
                                    kind,
                                    remoteId: row.id,
                                    name: row.name.slice(0, 80),
                                    type: (field && trackerFieldType(field)) ?? "text",
                                    trigger: statusTriggers[statusInfo.get(row.id)?.type ?? ""] ?? "opened",
                                  });
                                }}
                              />
                            </MappingRow>
                          );
                        })}
                      </MappingList>
                    </fieldset>
                    {rows.length > 0 && !visible.length && <p role="status" className="text-sm text-ink-2">Nothing matches your filter.</p>}
                    {!rows.length && (
                      <p className="text-sm text-ink-3">{metadata ? `Tracker has no ${group.title.toLowerCase()} to map.` : "Tracker options have not loaded yet."}</p>
                    )}
                  </Disclosure>
                );
              })}
            </div>
            {scope === "mapping" && <Feedback error={error} feedback={feedback} />}
          </SettingsSection>

          <SettingsSection
            title="Sync"
            description="Automatic imports run in the background. Keep this page open for a manual import or push."
            actions={(scheduleDraft !== undefined || connection.scheduleNeedsOwner) && (
              <>
                {scheduleDraft !== undefined && <Button variant="ghost" size="sm" disabled={locked} onClick={() => setScheduleDraft(undefined)}>Discard</Button>}
                <Button variant="primary" size="sm" disabled={locked} onClick={saveSchedule}>Save</Button>
              </>
            )}
          >
            <Field label="Automatic import" className="max-w-[280px]">
              <Select
                disabled={locked}
                value={(scheduleDraft === undefined ? connection.scheduleMinutes : scheduleDraft) ?? ""}
                onChange={(e) => {
                  const minutes = e.target.value ? Number(e.target.value) as TrackerImportInterval : null;
                  setScheduleDraft(minutes === connection.scheduleMinutes ? undefined : minutes);
                }}
              >
                <option value="">Off</option>
                <option value="1">Every minute</option>
                <option value="5">Every 5 minutes</option>
                <option value="15">Every 15 minutes</option>
                <option value="60">Every hour</option>
                <option value="1440">Every day</option>
              </Select>
            </Field>
            <Note>
              The first scheduled run imports the whole queue. Later runs import recently updated issues and retry any issues that could not be imported.
              {connection.lastScheduleResult !== "Running…" && connection.nextImportAt && <> Next run {formatDateTime(connection.nextImportAt)}.</>}
            </Note>
            {connection.scheduleNeedsOwner && <Note>Automatic import is paused because the previous owner no longer has access. Save the schedule to resume it under your account.</Note>}
            {scope === "schedule" && <Feedback error={error} feedback={feedback} />}
            <ul className="overflow-hidden rounded-xl hairline">
              {(["import", "push"] as const).map((direction) => {
                const incoming = direction === "import";
                const confirm = !incoming || overwrite;
                return (
                  <li key={direction} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-3 [&+&]:hairline-t">
                    <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
                      <span className="text-sm font-medium text-ink">{incoming ? "Import from Tracker" : "Push to Tracker"}</span>
                      <span className="text-sm text-ink-2">
                        {incoming
                          ? `Every issue in ${connection.queue} with its comments and attachments.`
                          : `Issues and comments changed here since the last sync, including ones not in ${connection.queue} yet.`}
                      </span>
                    </div>
                    {running === direction ? (
                      <span role="status" className="flex items-center gap-2 text-sm text-ink-2">
                        <Spinner size={13} />
                        {incoming ? "Importing…" : "Pushing…"}
                      </span>
                    ) : confirming === direction ? (
                      <div className="flex items-center gap-1.5">
                        <Button variant={overwrite ? "danger" : "primary"} disabled={locked || syncBlocked} onClick={() => sync(direction)}>
                          {incoming ? "Replace local edits" : overwrite ? `Replace edits in ${connection.queue}` : `Yes, push to ${connection.queue}`}
                        </Button>
                        <Button variant="ghost" disabled={locked} onClick={() => setConfirming(null)}>Cancel</Button>
                      </div>
                    ) : (
                      <Button
                        variant="secondary"
                        disabled={locked || syncBlocked}
                        onClick={() => (confirm ? setConfirming(direction) : sync(direction))}
                      >
                        {incoming ? (confirm ? "Import…" : "Import") : "Push…"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm font-medium text-ink-2">If an issue changed on both sides</span>
                <Segmented
                  label="If an issue changed on both sides"
                  value={overwrite ? "overwrite" : "report"}
                  options={[
                    { value: "report", label: "Report it" },
                    { value: "overwrite", label: "Overwrite" },
                  ]}
                  onChange={(value) => {
                    if (locked) return;
                    setConfirming(null);
                    setOverwrite(value === "overwrite");
                  }}
                  className={locked ? "pointer-events-none opacity-60" : undefined}
                />
              </div>
              <Note>
                {overwrite
                  ? "The next run replaces the other side: an import keeps Tracker’s values, a push keeps this project’s. After that run it goes back to reporting."
                  : "Nothing is replaced. The issue is listed as a conflict and both versions stay as they are."}
              </Note>
            </div>
            {off ? (
              <Note>Yandex Tracker is off. Turn it on at the top of the page to sync.</Note>
            ) : (
              syncBlocked && <Note>Save{draft ? " or discard" : ""} your changes above before you sync.</Note>
            )}
            {result && (
              <div className="flex flex-col gap-2">
                <p role="status" className="flex flex-wrap items-center gap-2 text-sm text-ink">
                  <Icon name="check" size={14} className="shrink-0 text-ok" />
                  {result.direction === "import" ? "Import" : "Push"} finished · {plural(result.processed, "issue")} processed
                  {!!result.errors.length && <Pill tone="warn">{plural(result.errors.length, "problem")}</Pill>}
                </p>
                {!!result.errors.length && (
                  <ul className="flex max-h-[320px] flex-col overflow-auto rounded-xl hairline text-sm">
                    {result.errors.map((line, index) => (
                      <li key={index} className="px-3 py-2 whitespace-pre-wrap text-ink-2 [&+&]:hairline-t">{line}</li>
                    ))}
                  </ul>
                )}
                {result.errors.some((line) => conflict.test(line)) && (
                  <Note>Some issues changed on both sides. Sync the other direction first, or choose Overwrite and run again.</Note>
                )}
              </div>
            )}
            {connection.linkedIssues > 0 && <Note>{plural(connection.linkedIssues, "issue is", "issues are")} linked to {connection.queue}.</Note>}
            {scope === "sync" && <Feedback error={error} />}
          </SettingsSection>

          <ExportSettings
            provider="tracker"
            actions={actions.exports}
            disabled={locked}
            onBusyChange={setExportBusy}
            off={off ? "Yandex Tracker is off, so nothing is exported whatever is set here. These settings apply again once it is back on." : undefined}
          />
          <IntegrationSyncLog active feedback={feedback} error={error}
            lastScheduledAt={connection.lastScheduledAt} lastScheduleResult={connection.lastScheduleResult} />
        </>
      )}
    </div>
  );
}
