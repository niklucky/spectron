import { useEffect, useId, useRef, useState } from "react";
import {
  issueTriggers,
  type IssueOptionInput,
  type IssueOptionKind,
  type IssueOptionMoveInput,
  type IssueOptionStyleInput,
  type IssuePriority,
  type IssueState,
  type IssueSettings,
} from "@spectron/shared";
import { Button, IconButton } from "../../ui/button";
import { Input, Select } from "../../ui/input";
import { Pill, type Tone } from "../../ui/pill";
import { OptionMark } from "../../ui/option";
import { SettingsSection } from "../../ui/settings";
import { SortAnnouncer, SortHandle, useSortable } from "../../ui/sortable";
import { Table, TableEmpty, TableHead, Td, Th, Tr } from "../../ui/table";
import { OptionStylePicker, type OptionStyle } from "./option-style-picker";

const triggerTones: Record<string, Tone> = {
  opened: "neutral", in_progress: "warn", blocked: "bad", cancelled: "neutral", finished: "ok",
};
const triggerLabel = (trigger: string) => {
  const label = trigger.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
};
const titles: Record<IssueOptionKind, string> = {
  state: "Issue states", priority: "Issue priorities", type: "Issue types", tag: "Tags",
};
const plurals: Record<IssueOptionKind, string> = {
  state: "states", priority: "priorities", type: "types", tag: "tags",
};
const descriptions: Record<IssueOptionKind, string> = {
  state: "Drag to reorder. Each state maps to a workflow type; new issues start in the default state.",
  priority: "Drag to reorder; issue menus follow this order. Click the bars to choose urgency and color.",
  type: "Drag to reorder; issue menus follow this order. Click the icon to choose an icon or emoji and a color.",
  tag: "Drag to reorder; issue menus follow this order. Click the dot to choose a color.",
};
const markColumn: Record<IssueOptionKind, string> = {
  state: "Color", priority: "Urgency", type: "Icon", tag: "Color",
};
const hasIcon = (kind: IssueOptionKind) => kind === "priority" || kind === "type";

type Row = IssuePriority & Partial<Pick<IssueState, "trigger" | "isDefault">>;

/**
 * Option writes per project: picks, form saves, moves and deletes. This
 * outlives the settings tab, which remounts when switching between States,
 * Priorities, Types and Tags, so a write made after switching back still
 * lands after the earlier ones. `revision` counts finished writes, so a tab
 * can tell its read is older than them; `failure` holds an error that no
 * mounted tab has shown yet.
 */
type ProjectWrites = { queue: Promise<void> | null; revision: number; failure: string };
const projectWrites = new Map<string, ProjectWrites>();
function writesOf(projectId: string) {
  let writes = projectWrites.get(projectId);
  if (!writes) projectWrites.set(projectId, (writes = { queue: null, revision: 0, failure: "" }));
  return writes;
}
const messageOf = (cause: unknown, fallback: string) => (cause instanceof Error ? cause.message : fallback);

/** Runs `write` after every earlier write to the project has finished. */
function queueWrite(projectId: string, write: () => Promise<void>) {
  const writes = writesOf(projectId);
  const done = (writes.queue ?? Promise.resolve()).then(async () => {
    try {
      await write();
    } catch (cause) {
      writes.failure = messageOf(cause, "Could not save settings.");
      throw cause;
    } finally {
      writes.revision += 1;
    }
  });
  const tail = done.catch(() => undefined);
  writes.queue = tail;
  void tail.then(() => {
    if (writes.queue === tail) writes.queue = null;
  });
  return done;
}

export type IssueSettingsActions = {
  load: () => Promise<IssueSettings>;
  save: (input: IssueOptionInput) => Promise<void>;
  /** Changes only an option's color or icon. */
  style: (input: IssueOptionStyleInput) => Promise<void>;
  /** Moves one option before another, or to the end. */
  move: (input: IssueOptionMoveInput) => Promise<void>;
  remove: (kind: IssueOptionKind, id: string) => Promise<void>;
};
export function ProjectIssueSettings({
  projectId,
  owner,
  kind,
  actions,
  onBusyChange,
}: {
  projectId: string;
  owner: boolean;
  kind: IssueOptionKind;
  actions: IssueSettingsActions;
  onBusyChange: (busy: boolean) => void;
}) {
  const [settings, setSettings] = useState<IssueSettings>({
    states: [],
    priorities: [],
  });
  const [loaded, setLoaded] = useState(false);
  // A failed save stays on screen after the reload that follows it.
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  // Earlier writes are still landing, so the shown order may be out of date.
  const [settling, setSettling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<IssueOptionInput | null>(null);
  type DraftField = "color" | "icon" | "isDefault";
  // Fields the edit form changed; only these are sent, even when the final
  // value matches the one the form opened with.
  const draftTouched = useRef(new Set<DraftField>());
  const touch = (...fields: DraftField[]) => fields.forEach((field) => draftTouched.current.add(field));
  // Every write goes through the project queue (`queueWrite`). Until
  // this tab's last pick is saved, its picks are laid over every reload.
  const pendingStyles = useRef(new Map<string, Partial<OptionStyle>>());
  const stylesSaving = useRef(0);
  // Only the latest load is shown, whichever answers first.
  const loads = useRef({ started: 0, shown: 0 });
  // A write that fails after this tab unmounts is shown by the next one.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /**
   * Queues a write. Once it settles, the list on screen is older than the
   * server until a fresh read arrives, so reordering waits until then.
   */
  function queued(write: () => Promise<void>) {
    const done = queueWrite(projectId, write);
    const settle = () => {
      if (mounted.current) setSettling(true);
    };
    done.then(settle, settle);
    return done;
  }
  function reportWriteError(cause: unknown, fallback: string) {
    if (!mounted.current) return;
    setError(messageOf(cause, fallback));
    writesOf(projectId).failure = "";
  }
  const nameId = useId();
  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);
  const listOf = (from: IssueSettings): Row[] =>
    kind === "state" ? from.states : kind === "type" ? from.issueTypes ?? [] : kind === "tag" ? from.tags ?? [] : from.priorities;
  const withList = (from: IssueSettings, list: Row[]): IssueSettings =>
    kind === "state" ? { ...from, states: list as IssueState[] }
    : kind === "type" ? { ...from, issueTypes: list }
    : kind === "tag" ? { ...from, tags: list }
    : { ...from, priorities: list };
  const withPendingStyles = (from: IssueSettings) =>
    pendingStyles.current.size
      ? withList(from, listOf(from).map((row) => ({ ...row, ...pendingStyles.current.get(row.id) })))
      : from;
  /**
   * Shows fresh settings. The order is trusted, and reordering allowed, only
   * when no write is queued and none finished during the read; otherwise it
   * reads again once the writes are done. A failed read changes nothing.
   */
  async function load() {
    const seq = ++loads.current.started;
    const writes = writesOf(projectId);
    const revision = writes.revision;
    const result = await actions.load();
    if (seq < loads.current.shown || !mounted.current) return false;
    loads.current.shown = seq;
    setSettings(withPendingStyles(result));
    setLoadError("");
    const pending = writes.queue ?? (writes.revision !== revision ? Promise.resolve() : null);
    setSettling(!!pending);
    if (pending)
      void pending.then(() => {
        if (mounted.current) setReload((n) => n + 1);
      });
    return true;
  }
  /** Shows a write error that its own tab was gone to show. Call only while mounted. */
  function showOrphanedFailure() {
    const writes = writesOf(projectId);
    if (!writes.failure) return;
    setError(writes.failure);
    writes.failure = "";
  }
  useEffect(() => {
    let active = true;
    load()
      .then((shown) => {
        if (!active || !shown) return;
        setLoaded(true);
        showOrphanedFailure();
      })
      .catch((cause) => {
        // A failed read leaves `settling` as it was: the order on screen
        // is only trusted again after a fresh read (Reload retries).
        if (!active) return;
        setLoadError(
          cause instanceof Error ? cause.message : "Could not load settings.",
        );
      });
    return () => {
      active = false;
    };
  }, [actions, projectId, reload]);
  const rows = listOf(settings);
  const visibleRows = rows.filter((row) => !row.deletedAt);
  const sortable = useSortable({
    items: visibleRows,
    getId: (row) => row.id,
    getLabel: (row) => row.name,
    disabled: !owner,
    // Wait while a delete or form save runs, and after any write until a
    // fresh read: a move made then could target a row that moved or went.
    waiting: settling || busy,
    // Resolves once the list shows the saved order.
    onMove: async ({ id, beforeId }) => {
      setError("");
      try {
        // Queued with every other write, so moves land in the order made.
        await queued(() => actions.move({ projectId, kind, id, beforeId }));
      } catch (cause) {
        reportWriteError(cause, "Could not save the new order.");
        setReload((n) => n + 1);
        throw cause;
      }
      try {
        await load();
        if (mounted.current) showOrphanedFailure();
      } catch (cause) {
        // Saved but not read back: reordering keeps waiting; Reload retries.
        if (mounted.current) setLoadError(messageOf(cause, "Could not load settings."));
      }
    },
  });

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      setDraft(null);
      setReload((n) => n + 1);
    } catch (cause) {
      reportWriteError(cause, "Could not save settings.");
      // Read again anyway, so the list (and reordering) settles.
      setReload((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  function saveStyle(row: Row, style: Partial<OptionStyle>) {
    const patch: Partial<OptionStyle> = {
      ...(style.color !== undefined ? { color: style.color } : {}),
      ...(hasIcon(kind) && style.icon !== undefined ? { icon: style.icon } : {}),
    };
    if (!Object.keys(patch).length) return;
    // Shown at once, and kept over reloads until every pick is saved.
    pendingStyles.current.set(row.id, { ...pendingStyles.current.get(row.id), ...patch });
    setSettings((current) => withList(current, listOf(current).map((item) => (item.id === row.id ? { ...item, ...patch } : item))));
    setError("");
    stylesSaving.current += 1;
    void queued(() => actions.style({ projectId, kind, id: row.id, ...patch }))
      .catch((cause) => reportWriteError(cause, "Could not save settings."))
      .finally(() => {
        stylesSaving.current -= 1;
        if (stylesSaving.current) return;
        pendingStyles.current.clear();
        setReload((n) => n + 1);
      });
  }

  const columns = 2 + (kind === "state" ? 1 : 0) + (owner ? 2 : 0);
  return (
    <SettingsSection
      title={titles[kind]}
      description={owner ? descriptions[kind] : undefined}
      actions={owner && (
        <Button
          size="sm"
          variant="secondary"
          icon="plus"
          disabled={busy || !loaded || !!draft}
          onClick={() => setDraft({
            projectId, kind, name: "", color: null,
            ...(hasIcon(kind) ? { icon: null } : {}),
            ...(kind === "state" ? { trigger: "opened", isDefault: false } : {}),
          })}
        >
          Add {kind}
        </Button>
      )}
    >
      {!loaded && !error && !loadError ? (
        <p className="text-sm text-ink-2" role="status">Loading…</p>
      ) : (
        <Table label={titles[kind]}>
          <TableHead>
            {owner && <Th hidden kind="control">Order</Th>}
            <Th hidden kind="control">{markColumn[kind]}</Th>
            <Th className="pl-1!">Name</Th>
            {kind === "state" && <Th>Workflow type</Th>}
            {owner && <Th hidden kind="control">Actions</Th>}
          </TableHead>
          <tbody>
            {sortable.items.map((row) => (
              <Tr key={row.id} data-sortable-row {...sortable.rowProps(row.id)}>
                {owner && (
                  <Td kind="control">
                    <SortHandle {...sortable.handleProps(row.id)} actions={sortable.actions(row.id)} />
                  </Td>
                )}
                <Td kind="control">
                  {owner ? (
                    <OptionStylePicker
                      kind={kind}
                      name={row.name}
                      trigger={row.trigger}
                      value={{ color: row.color, icon: row.icon ?? null }}
                      onChange={(style) => saveStyle(row, style)}
                    />
                  ) : (
                    <span className="inline-grid size-7 place-items-center">
                      <OptionMark kind={kind} option={row} size={kind === "state" || kind === "tag" ? 16 : 15} />
                    </span>
                  )}
                </Td>
                <Td className="pl-1!">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-ink break-words">{row.name}</span>
                    {row.isDefault && <Pill tone="accent">Default</Pill>}
                  </div>
                </Td>
                {kind === "state" && (
                  <Td>
                    <Pill tone={triggerTones[row.trigger ?? "opened"] ?? "neutral"}>{triggerLabel(row.trigger ?? "opened")}</Pill>
                  </Td>
                )}
                {owner && (
                  <Td kind="control">
                    <div className="flex justify-end gap-1">
                      <IconButton icon="edit" label={`Edit ${row.name}`} disabled={busy}
                        onClick={() => {
                          const editable = {
                            color: row.color,
                            ...(hasIcon(kind) ? { icon: row.icon ?? null } : {}),
                            ...(row.trigger !== undefined ? { isDefault: row.isDefault } : {}),
                          };
                          draftTouched.current = new Set();
                          setDraft({ projectId, kind, id: row.id, name: row.name, trigger: row.trigger, ...editable });
                        }}
                      />
                      <IconButton icon="trash" label={`Delete ${row.name}`}
                        title={row.isDefault ? "The default state cannot be deleted" : `Delete ${row.name}`}
                        className="hover:not-disabled:text-bad"
                        disabled={busy || !!row.isDefault}
                        onClick={() => void run(() => queued(() => actions.remove(kind, row.id)))}
                      />
                    </div>
                  </Td>
                )}
              </Tr>
            ))}
            {!visibleRows.length && <TableEmpty columns={columns}>No {plurals[kind]} yet.</TableEmpty>}
          </tbody>
        </Table>
      )}
      <SortAnnouncer message={sortable.announcement} />
      {draft && (
        <form
          className="rounded-lg bg-surface-2 p-4 hairline"
          onSubmit={(event) => {
            event.preventDefault();
            // An edit sends only the fields the form changed, so it cannot
            // undo someone else's recolor or default made while it was open.
            const input = { ...draft };
            if (draft.id)
              for (const field of ["color", "icon", "isDefault"] as const)
                if (!draftTouched.current.has(field)) delete input[field];
            // Queued behind pending picks so the newest choice is the one kept.
            void run(() => queued(() => actions.save(input)));
          }}
        >
          <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
            <h4 className="text-sm font-semibold text-ink">{draft.id ? "Edit" : "Add"} {kind}</h4>
            <div className="flex flex-col gap-1.5 text-sm text-ink-2">
              <label htmlFor={nameId}>Name</label>
              <div className="flex items-center gap-1.5">
                <OptionStylePicker
                  kind={kind}
                  name={draft.name}
                  trigger={draft.trigger}
                  value={{ color: draft.color ?? null, icon: draft.icon ?? null }}
                  onChange={(style) => {
                    if (style.color !== undefined) touch("color");
                    if (hasIcon(kind) && style.icon !== undefined) touch("icon");
                    setDraft({ ...draft, ...(style.color !== undefined ? { color: style.color } : {}), ...(hasIcon(kind) && style.icon !== undefined ? { icon: style.icon } : {}) });
                  }}
                />
                <Input
                  id={nameId}
                  autoFocus
                  required
                  maxLength={80}
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
            </div>
            {kind === "state" && (
              <>
                <label className="flex flex-col gap-1.5 text-sm text-ink-2">
                  Canonical state
                  <Select
                    value={draft.trigger}
                    disabled={!!draft.id}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        trigger: e.target.value as typeof draft.trigger,
                        isDefault: false,
                      })
                    }
                  >
                    {issueTriggers.map((t) => (
                      <option key={t} value={t}>
                        {triggerLabel(t)}
                      </option>
                    ))}
                  </Select>
                </label>
                <label className="flex flex-col gap-1.5 text-sm text-ink-2">
                  <span>
                    <input
                      type="checkbox"
                      checked={draft.isDefault ?? false}
                      disabled={
                        draft.trigger !== "opened" ||
                        (!!draft.id &&
                          settings.states.some(
                            (s) => s.id === draft.id && s.isDefault,
                          ))
                      }
                      onChange={(e) => {
                        touch("isDefault");
                        setDraft({ ...draft, isDefault: e.target.checked });
                      }}
                    />{" "}
                    Default for new issues
                  </span>
                </label>
              </>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!draft.name.trim() || busy}>
                Save {kind}
              </Button>
            </div>
          </fieldset>
        </form>
      )}
      {(error || loadError) && (
        <p className="flex items-center gap-2 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad" role="alert">
          {error || loadError}{" "}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setError("");
              setReload((n) => n + 1);
            }}
          >
            Reload
          </Button>
        </p>
      )}
      {!owner && (
        <p className="text-sm text-ink-2">Only project owners can change these settings.</p>
      )}
    </SettingsSection>
  );
}
