import { useEffect, useId, useRef, useState } from "react";
import {
  issueTriggers,
  type IssueOptionInput,
  type IssueOptionKind,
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

export type IssueSettingsActions = {
  load: () => Promise<IssueSettings>;
  save: (input: IssueOptionInput) => Promise<void>;
  /** Puts the options of `kind` in the order of `ids`. */
  reorder: (kind: IssueOptionKind, ids: string[]) => Promise<void>;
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
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<IssueOptionInput | null>(null);
  // Appearance picks save in the order they were made.
  const styleQueue = useRef(Promise.resolve());
  const nameId = useId();
  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);
  useEffect(() => {
    let active = true;
    actions
      .load()
      .then((result) => {
        if (active) {
          setSettings(result);
          setError("");
          setLoaded(true);
        }
      })
      .catch((cause) => {
        if (active)
          setError(
            cause instanceof Error ? cause.message : "Could not load settings.",
          );
      });
    return () => {
      active = false;
    };
  }, [actions, reload]);
  const listOf = (from: IssueSettings): Row[] =>
    kind === "state" ? from.states : kind === "type" ? from.issueTypes ?? [] : kind === "tag" ? from.tags ?? [] : from.priorities;
  const rows = listOf(settings);
  const visibleRows = rows.filter((row) => !row.deletedAt);
  const sortable = useSortable({
    items: visibleRows,
    getId: (row) => row.id,
    getLabel: (row) => row.name,
    disabled: !owner,
    onReorder: async (ids) => {
      setError("");
      try {
        await actions.reorder(kind, ids);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not save the new order.");
        throw cause;
      } finally {
        setReload((n) => n + 1);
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
      setError(
        cause instanceof Error ? cause.message : "Could not save settings.",
      );
    } finally {
      setBusy(false);
    }
  }

  function saveStyle(row: Row, style: OptionStyle) {
    const patch = { color: style.color, ...(hasIcon(kind) ? { icon: style.icon } : {}) };
    // Shown at once; the reload after saving confirms it.
    setSettings((current) => {
      const list = listOf(current).map((item) => (item.id === row.id ? { ...item, ...patch } : item));
      return kind === "state" ? { ...current, states: list as IssueState[] }
        : kind === "type" ? { ...current, issueTypes: list }
        : kind === "tag" ? { ...current, tags: list }
        : { ...current, priorities: list };
    });
    setError("");
    styleQueue.current = styleQueue.current
      .then(() =>
        actions.save({
          projectId, kind, id: row.id, name: row.name, ...patch,
          ...(kind === "state" ? { trigger: row.trigger, isDefault: row.isDefault } : {}),
        }),
      )
      .catch((cause) => setError(cause instanceof Error ? cause.message : "Could not save settings."))
      .finally(() => setReload((n) => n + 1));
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
      {!loaded && !error ? (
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
                    <SortHandle {...sortable.handleProps(row.id)} />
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
                        onClick={() => setDraft({
                          projectId, kind, id: row.id, name: row.name, color: row.color,
                          ...(hasIcon(kind) ? { icon: row.icon ?? null } : {}),
                          ...(row.trigger !== undefined ? { trigger: row.trigger, isDefault: row.isDefault } : {}),
                        })}
                      />
                      <IconButton icon="trash" label={`Delete ${row.name}`}
                        title={row.isDefault ? "The default state cannot be deleted" : `Delete ${row.name}`}
                        className="hover:not-disabled:text-bad"
                        disabled={busy || !!row.isDefault}
                        onClick={() => void run(() => actions.remove(kind, row.id))}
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
            void run(() => actions.save(draft));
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
                  value={{ color: draft.color, icon: draft.icon ?? null }}
                  onChange={(style) => setDraft({ ...draft, color: style.color, ...(hasIcon(kind) ? { icon: style.icon } : {}) })}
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
                      onChange={(e) =>
                        setDraft({ ...draft, isDefault: e.target.checked })
                      }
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
      {error && (
        <p className="flex items-center gap-2 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad" role="alert">
          {error}{" "}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => setReload((n) => n + 1)}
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
