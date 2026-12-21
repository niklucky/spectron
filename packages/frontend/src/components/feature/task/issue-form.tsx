import { MarkdownBar, useMarkdownToolbar } from "./markdown-toolbar";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ISSUE_DESCRIPTION_MAX_LENGTH,
  ISSUE_TITLE_MAX_LENGTH,
  humanWorklogDurationInput,
  parseHumanWorklogDuration,
  type IssueFields,
  type IssueSettings,
  type IssueSummary,
  type JsonValue,
  type ProjectField,
  type ProjectMemberSummary,
  type ProjectFileSummary,
} from "@spectron/shared";
import { useUnsavedChanges } from "../../../hooks/use-unsaved-changes";
import { useLeaveGuard } from "../../../lib/leave-guard";
import { Avatar } from "../../ui/avatar";
import { Button, IconButton } from "../../ui/button";
import { cn } from "../../ui/cn";
import { Icon } from "../../ui/icon";
import { AttachmentMarkdown } from "./attachment-markdown";
import { clipboardFiles, restoreAttachmentCaret } from "./attachment-input";
import type { DraftFiles } from "./draft-files";
import { AttachmentPreview } from "./issue-files";
import { fileDropOutline, useFileDrop } from "./use-file-drop";
import { OptionMark } from "../../ui/option";
import { PeekControls } from "../../ui/peek";
import { OptionPicker, type PickerOption } from "../../ui/picker";
import { IssueHeaderTags } from "./issue-header-tags";
import { IssueSprints } from "./issue-sprints";
import { ParentIssuePicker } from "./issue-parent";
import { assignablePeople } from "./people";

/** What the form hands back when creating: only what the person set; the server fills in the rest. */
export type NewIssueFields = Partial<IssueFields> & { title: string };

/** The form's own state: a type left `undefined` is the project's default type, whatever that is when the issue is created. */
type FormFields = Omit<IssueFields, "issueTypeId"> & { issueTypeId: string | null | undefined };

/**
 * A new issue as far as it has been written: what whoever shows the form keeps
 * to bring it back as it was (after a visit to the Chat view, say).
 */
export type IssueFormDraft = {
  fields: Partial<FormFields>;
  /** The estimate as typed, parsed only on submit. */
  estimate: string;
  /** JSON fields as typed, by field ID. */
  jsonDrafts: Record<string, string>;
};

/** Whether the draft holds anything besides its text and its board column: a priority, an assignee, dates… */
export function draftHasFields(draft: IssueFormDraft, column = "", sprintId = "") {
  const fields: FormFields = { ...emptyFields, ...draft.fields, title: "", description: "" };
  // The column the issue was started from is where it begins anyway; any other status was chosen.
  // The same for the sprint of the board it was started from.
  const seeded = !!sprintId && fields.sprintIds?.length === 1 && fields.sprintIds[0] === sprintId;
  return !sameFields(fields, { ...emptyFields, stateId: fields.stateId && fields.stateId !== column ? "" : fields.stateId, sprintIds: seeded ? [sprintId] : [] }) || !!draft.estimate.trim() || Object.keys(draft.jsonDrafts).length > 0;
}

const estimateText = (seconds: number | null | undefined) => (seconds == null ? "" : humanWorklogDurationInput(seconds));

/** The draft with what was typed as text (the estimate, JSON fields) read into values. Throws with what to correct. */
function typedFields(draft: { fields: FormFields; estimate: string; jsonDrafts: Record<string, string> }, initial: FormFields, settings: IssueSettings): FormFields {
  const fieldValues = { ...draft.fields.fieldValues };
  for (const [id, text] of Object.entries(draft.jsonDrafts)) {
    try {
      fieldValues[id] = text.trim()
        ? JSON.parse(text, (_, value) => {
            if (typeof value === "number" && !Number.isFinite(value)) throw new Error();
            return value;
          })
        : null;
    } catch {
      throw new Error(`Enter valid JSON for ${settings.fields?.find((f) => f.id === id)?.name ?? "the field"}.`);
    }
  }
  // An estimate left as it was keeps its seconds; the field itself works in minutes.
  const estimateTime =
    draft.estimate === estimateText(initial.estimateTime) ? (initial.estimateTime ?? null) : draft.estimate.trim() ? parseHumanWorklogDuration(draft.estimate) : null;
  return { ...draft.fields, title: draft.fields.title.trim(), fieldValues, estimateTime };
}

/** A new issue's fields as they are sent: only what was set. */
function setFieldsOf(next: FormFields): NewIssueFields {
  const created: NewIssueFields = { title: next.title, description: next.description };
  if (next.stateId) created.stateId = next.stateId;
  if (next.issueTypeId !== undefined) created.issueTypeId = next.issueTypeId;
  if (next.priorityId) created.priorityId = next.priorityId;
  if (next.assigneeId) created.assigneeId = next.assigneeId;
  if (next.parentId) created.parentId = next.parentId;
  if (next.tagIds?.length) created.tagIds = next.tagIds;
  if (next.sprintIds?.length) created.sprintIds = next.sprintIds;
  if (next.estimateTime != null) created.estimateTime = next.estimateTime;
  if (next.startAt) created.startAt = next.startAt;
  if (next.finishAt) created.finishAt = next.finishAt;
  if (next.fieldValues && Object.keys(next.fieldValues).length) created.fieldValues = next.fieldValues;
  return created;
}

/**
 * What a draft sets besides its text, ready to send with a new issue whose
 * text was written elsewhere (the Chat view). Throws with what to correct.
 */
export function draftSetFields(draft: IssueFormDraft, settings: IssueSettings): Partial<IssueFields> {
  const { title: _title, description: _description, ...rest } = setFieldsOf(typedFields({ ...draft, fields: { ...emptyFields, ...draft.fields } }, emptyFields, settings));
  if (rest.startAt && rest.finishAt && dayOf(rest.finishAt) < dayOf(rest.startAt)) throw new Error("The due date is before the start. Correct it in the form.");
  return rest;
}

/** Whether two field values are the same; a default type (`undefined`) is not "no type" (`null`). */
const sameValue = (a: unknown, b: unknown) =>
  a === b || (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));
const sameFields = (a: FormFields, b: FormFields) => (Object.keys(emptyFields) as (keyof FormFields)[]).every((key) => sameValue(a[key], b[key]));

const emptyFields: FormFields = {
  title: "",
  description: "",
  stateId: "",
  priorityId: null,
  issueTypeId: undefined,
  tagIds: [],
  sprintIds: [],
  parentId: null,
  assigneeId: null,
  estimateTime: null,
  startAt: null,
  finishAt: null,
  fieldValues: {},
};

function fieldsOf(issue: IssueSummary): FormFields {
  return {
    title: issue.title,
    description: issue.description,
    stateId: issue.stateId,
    priorityId: issue.priorityId,
    issueTypeId: issue.issueTypeId ?? null,
    tagIds: issue.tagIds ?? [],
    sprintIds: issue.sprintIds ?? [],
    parentId: issue.parentId,
    assigneeId: issue.assigneeId,
    estimateTime: issue.estimateTime ?? null,
    startAt: issue.startAt ?? null,
    finishAt: issue.finishAt ?? null,
    fieldValues: issue.fieldValues ?? {},
  };
}

/**
 * Start and finish are timestamps read as calendar days in UTC. Picking a day
 * keeps the time of day a date already had (set in Jira, say).
 */
function withDay(previous: string | null | undefined, day: string): string | null {
  if (!day) return null;
  return `${day}${previous ? previous.slice(10) : "T00:00:00.000Z"}`;
}
const dayOf = (iso: string | null | undefined) => iso?.slice(0, 10) ?? "";

const chip =
  "inline-flex h-7 min-w-0 max-w-52 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-ink-2 hairline hover:not-disabled:bg-surface-2 hover:not-disabled:text-ink aria-expanded:bg-surface-2 disabled:opacity-60";
const rowTrigger =
  "-ml-1.5 flex h-7 min-w-0 max-w-[calc(100%+0.375rem)] items-center gap-1.5 rounded-md px-1.5 text-left text-sm font-medium text-ink hover:not-disabled:bg-surface-2 aria-expanded:bg-surface-2 disabled:opacity-60";
const rowInput =
  "-ml-1.5 h-7 w-[calc(100%+0.375rem)] min-w-0 rounded-md bg-transparent px-1.5 text-sm font-medium text-ink outline-none placeholder:font-normal placeholder:text-ink-3 hover:bg-surface-2 focus:bg-surface-2 disabled:opacity-60 dark:[color-scheme:dark]";

function Row({ label, top = false, children }: { label: string; top?: boolean; children: ReactNode }) {
  return (
    <>
      <dt className={cn("truncate text-ink-3", top && "self-start pt-1.5")} title={label}>{label}</dt>
      <dd className="m-0 grid min-h-7 min-w-0 items-center">{children}</dd>
    </>
  );
}

/** A day picker in a property row, with its own Clear so it reads the same in every browser. */
function DayInput({ label, value, min, onChange }: { label: string; value: string; min?: string | undefined; onChange: (day: string) => void }) {
  return (
    <span className="group/day flex min-w-0 items-center">
      <input type="date" aria-label={label} value={value} min={min} className={cn(rowInput, "w-auto", !value && "font-normal text-ink-3")} onChange={(event) => onChange(event.target.value)} />
      {value && <IconButton icon="close" size="sm" label={`Clear ${label.toLowerCase()}`} className="text-ink-3 opacity-0 group-hover/day:opacity-100 focus-visible:opacity-100" onClick={() => onChange("")} />}
    </span>
  );
}

/**
 * The issue form: a title, a description, and the issue's properties. The
 * same form creates an issue and edits one.
 *
 * Creating starts with three properties as chips (assignee, type, priority);
 * "All fields" opens the rest. Editing shows every field. Nothing is saved
 * until the form is submitted (the button, or Mod+Enter); leaving with
 * changes asks first.
 */
export function IssueForm({
  issue,
  projectId,
  settings,
  issues,
  members,
  seed,
  draft,
  heading,
  headerEnd,
  draftFiles,
  descriptionFiles = [],
  status,
  submitLabel,
  busyLabel,
  onDraft,
  onSubmit,
  onCancel,
  onClose,
  createTag,
  autoFocus = true,
}: {
  /** The issue being edited; leave out to create one. */
  issue?: IssueSummary | undefined;
  /** The project the issue is in, or will be created in. Changing it resets what belongs to a project. */
  projectId: string;
  settings: IssueSettings;
  issues: IssueSummary[];
  members: ProjectMemberSummary[];
  /** What an untouched new issue has: the board column it was started from. */
  seed?: Partial<IssueFields> | undefined;
  /** A new issue already begun elsewhere, to continue from: text typed in the Chat view, fields set before. */
  draft?: Partial<IssueFormDraft> | undefined;
  /** Says what the form is for, at the start of its header: "Spectron › New issue". */
  heading: ReactNode;
  headerEnd?: ReactNode;
  draftFiles?: DraftFiles | undefined;
  descriptionFiles?: ProjectFileSummary[] | undefined;
  /** Progress of a submit in flight, e.g. "Uploading 1 of 3…". */
  status?: string | undefined;
  submitLabel: string;
  busyLabel: string;
  /** Called with the new issue as it is written, for whoever shares the draft with another view. */
  onDraft?: ((draft: IssueFormDraft) => void) | undefined;
  /**
   * Creating: the fields that were set. Editing: only the fields that changed. Rejects with the reason it failed.
   * The form can't be left while this runs, so whoever resolves it takes the form away themselves (not through `canLeave`).
   */
  onSubmit: (fields: NewIssueFields | Partial<IssueFields>) => Promise<void>;
  /** Leaves the form without saving; the form has already asked about unsaved changes. */
  onCancel: () => void;
  /** Set when the form fills an issue window: adds the window's buttons. */
  onClose?: (() => void) | undefined;
  createTag?: ((name: string) => Promise<string>) | undefined;
  /** Starts with the cursor in the title. */
  autoFocus?: boolean | undefined;
}) {
  const editing = !!issue;
  // What the form holds when nothing has been written: the issue as saved, or an empty one.
  const [initial, setInitial] = useState<FormFields>(() => (issue ? fieldsOf(issue) : { ...emptyFields, ...seed }));
  const [fields, setFields] = useState<FormFields>(() => (issue ? initial : { ...initial, ...draft?.fields }));
  // Merged into the fields as they are then, not as they were when the caller was rendered: a tag
  // created over the network must not bring back the title that was typed over meanwhile.
  const set = <K extends keyof FormFields>(key: K, value: FormFields[K]) => setFields((current) => ({ ...current, [key]: value }));

  const [estimate, setEstimate] = useState(() => (issue ? undefined : draft?.estimate) ?? estimateText(initial.estimateTime));
  const [jsonDrafts, setJsonDrafts] = useState<Record<string, string>>(() => (issue ? undefined : draft?.jsonDrafts) ?? {});
  // Another project has other states, people and fields: only the text carries over.
  const [project, setProject] = useState(projectId);
  if (project !== projectId) {
    setProject(projectId);
    const empty = { ...emptyFields, ...seed };
    setInitial(empty);
    setFields({ ...empty, title: fields.title, description: fields.description });
    setEstimate(estimateText(empty.estimateTime));
    setJsonDrafts({});
  }
  const reportDraft = useRef(onDraft);
  reportDraft.current = onDraft;
  useEffect(() => {
    reportDraft.current?.({ fields, estimate, jsonDrafts });
  }, [fields, estimate, jsonDrafts]);
  const [expanded, setExpandedState] = useState(() => {
    if (editing) return true;
    try { return localStorage.getItem("spectron:new-issue-fields") === "all"; } catch { return false; }
  });
  const setExpanded = (value: boolean) => {
    setExpandedState(value);
    try { localStorage.setItem("spectron:new-issue-fields", value ? "all" : "few"); } catch { /* Storage may be disabled. */ }
  };
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const description = useRef<HTMLTextAreaElement>(null);
  const markdown = useMarkdownToolbar(description, ({ text }) => set("description", text), { disabled: busy || preview });
  const fileInput = useRef<HTMLInputElement>(null);
  const { dragging, dropHandlers } = useFileDrop(() => !busy && !!draftFiles, (files) => draftFiles?.add(files));

  // A new issue with only files attached is still something to lose.
  const hasAttachments = !!draftFiles?.files.length;
  const dirty = !sameFields(fields, initial) || estimate !== estimateText(initial.estimateTime) || Object.keys(jsonDrafts).length > 0 || hasAttachments;
  useUnsavedChanges(dirty);
  // A submit in flight holds the form too, without a question: if it fails, the text and the reason must still be here.
  const guard = useLeaveGuard(dirty, () => setConfirming(true), busy);
  const cancel = () => {
    // A save in flight is neither cancelled nor walked away from: it ends first.
    if (busy) return;
    if (dirty) setConfirming(true);
    else onCancel();
  };

  const states = settings.states.filter((s) => !s.deletedAt || s.id === fields.stateId);
  const defaultState = settings.states.find((s) => s.isDefault && !s.deletedAt);
  const stateId = fields.stateId || defaultState?.id || "";
  const types = (settings.issueTypes ?? []).filter((t) => !t.deletedAt || t.id === fields.issueTypeId);
  const defaultType = (settings.issueTypes ?? []).find((t) => t.isDefault && !t.deletedAt);
  const typeId = fields.issueTypeId === undefined ? (defaultType?.id ?? null) : fields.issueTypeId;
  const priorities = settings.priorities.filter((p) => !p.deletedAt || p.id === fields.priorityId);
  const people = assignablePeople(settings, members, [fields.assigneeId, ...Object.values(fields.fieldValues ?? {}).map((v) => (typeof v === "string" ? v : null))]);
  const personOptions = (current: string | null): PickerOption[] => [
    ...(current && !people.some((p) => p.id === current) ? [{ id: current, name: "Former member" }] : []),
    ...people,
  ].map((p) => ({ ...p, mark: <Avatar name={p.name} size="xs" /> }));
  const deleted = (option: { deletedAt: string | null }) => (option.deletedAt ? "deleted" : undefined);
  const stateOptions: PickerOption[] = states.map((s) => ({ id: s.id, name: s.name, note: deleted(s), mark: <OptionMark kind="state" option={s} /> }));
  const typeOptions: PickerOption[] = types.map((t) => ({ id: t.id, name: t.name, note: deleted(t), mark: <OptionMark kind="type" option={t} /> }));
  const priorityOptions: PickerOption[] = priorities.map((p) => ({ id: p.id, name: p.name, note: deleted(p), mark: <OptionMark kind="priority" option={p} /> }));
  const type = types.find((t) => t.id === typeId);
  const priority = priorities.find((p) => p.id === fields.priorityId);
  const assignee = fields.assigneeId ? personOptions(fields.assigneeId).find((p) => p.id === fields.assigneeId) : undefined;

  const datesWrong = !!fields.startAt && !!fields.finishAt && dayOf(fields.finishAt) < dayOf(fields.startAt);
  const titled = !!fields.title.trim() || (!editing && hasAttachments);

  const setDates = (startAt: string | null, finishAt: string | null) => {
    // Same day, but the due time is earlier than the start time: the due date gives way.
    if (startAt && finishAt && dayOf(startAt) === dayOf(finishAt) && finishAt < startAt) finishAt = startAt;
    setFields((current) => ({ ...current, startAt, finishAt }));
  };
  const setFieldValue = (id: string, value: JsonValue) => setFields((current) => ({ ...current, fieldValues: { ...current.fieldValues, [id]: value } }));

  const submit = async () => {
    if (busy || !titled || datesWrong) return;
    setBusy(true);
    setError("");
    setConfirming(false);
    guard.keep();
    try {
      const next = typedFields({ fields, estimate, jsonDrafts }, initial, settings);
      if (editing) {
        const changed: Partial<IssueFields> = {};
        for (const key of Object.keys(next) as (keyof FormFields)[])
          if (JSON.stringify(next[key] ?? null) !== JSON.stringify(initial[key] ?? null)) Object.assign(changed, { [key]: next[key] });
        if (Object.keys(changed).length || hasAttachments) await onSubmit(changed);
        else {
          setBusy(false);
          onCancel();
        }
      } else await onSubmit(setFieldsOf(next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : editing ? "Could not save issue." : "Could not create issue. Try again.");
      setBusy(false);
    }
  };

  const addInlineFiles = (files: File[], editor: HTMLTextAreaElement) => {
    if (!files.length || busy || !draftFiles) return;
    try {
      const { text, caret } = draftFiles.addInline(files, editor);
      set("description", text);
      setError("");
      restoreAttachmentCaret(editor, caret);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const customField = (field: ProjectField) => {
    const value = fields.fieldValues?.[field.id];
    if (field.type === "user")
      return (
        <OptionPicker label={field.name} value={typeof value === "string" && value ? value : null} options={personOptions(typeof value === "string" ? value : null)} clearLabel="Not set" className={rowTrigger} onChange={(id) => setFieldValue(field.id, id)} />
      );
    if (field.type === "json")
      return (
        <textarea
          aria-label={field.name}
          rows={3}
          spellCheck={false}
          placeholder="JSON"
          className={cn(rowInput, "mono h-auto resize-y py-1.5 text-xs font-normal")}
          value={jsonDrafts[field.id] ?? (value == null ? "" : JSON.stringify(value, null, 2))}
          onChange={(event) => setJsonDrafts({ ...jsonDrafts, [field.id]: event.target.value })}
        />
      );
    if (field.type === "date") return <DayInput label={field.name} value={typeof value === "string" ? value.slice(0, 10) : ""} onChange={(day) => setFieldValue(field.id, day || null)} />;
    if (field.type === "datetime")
      return (
        <input
          type="datetime-local"
          aria-label={`${field.name} (UTC)`}
          title="UTC"
          // Milliseconds too: a value saved elsewhere with them must still pass the browser's check.
          step="0.001"
          className={cn(rowInput, !value && "font-normal text-ink-3")}
          value={String(value ?? "").replace(/Z$/, "")}
          onChange={(event) => {
            // A year still being typed can be out of range for a date.
            const date = new Date(`${event.target.value}Z`);
            if (!event.target.value) setFieldValue(field.id, null);
            else if (!Number.isNaN(date.getTime())) setFieldValue(field.id, date.toISOString());
          }}
        />
      );
    return (
      <input
        type={field.type === "number" ? "number" : "text"}
        step={field.type === "number" ? "any" : undefined}
        aria-label={field.name}
        placeholder="Empty"
        className={rowInput}
        value={String(value ?? "")}
        onChange={(event) => setFieldValue(field.id, event.target.value === "" ? null : field.type === "number" ? Number(event.target.value) : event.target.value)}
      />
    );
  };

  const assigneePicker = (className: string, row: boolean) => (
    <OptionPicker label="Assignee" value={fields.assigneeId} options={personOptions(fields.assigneeId)} clearLabel="Unassigned" searchPlaceholder="Search people…" className={className} onChange={(id) => set("assigneeId", id)}>
      {assignee ? <>{assignee.mark}<span className="truncate">{assignee.name}</span></> : <><Icon name="user" size={14} className="shrink-0 text-ink-3" /><span className={cn("truncate", row && "font-normal text-ink-3")}>{row ? "Unassigned" : "Assignee"}</span></>}
    </OptionPicker>
  );
  const typePicker = (className: string, row: boolean) => (
    <OptionPicker label="Type" value={typeId} options={typeOptions} clearLabel="No type" className={className} onChange={(id) => set("issueTypeId", id)}>
      {type ? <><OptionMark kind="type" option={type} /><span className="truncate">{type.name}</span></> : <><Icon name="layers" size={14} className="shrink-0 text-ink-3" /><span className={cn("truncate", row && "font-normal text-ink-3")}>{row ? "No type" : "Type"}</span></>}
    </OptionPicker>
  );
  const priorityPicker = (className: string, row: boolean) => (
    <OptionPicker label="Priority" value={fields.priorityId} options={priorityOptions} clearLabel="No priority" className={className} onChange={(id) => set("priorityId", id)}>
      {priority ? <><OptionMark kind="priority" option={priority} /><span className="truncate">{priority.name}</span></> : <><OptionMark kind="priority" option={{ color: null, icon: "bars-0" }} className="text-ink-3" /><span className={cn("truncate", row && "font-normal text-ink-3")}>{row ? "No priority" : "Priority"}</span></>}
    </OptionPicker>
  );

  return (
    <form
      aria-label={editing ? `Edit ${issue.key}` : "New issue"}
      className={cn("@container/form relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface", dragging && fileDropOutline)}
      {...dropHandlers}
      onPaste={(event) => {
        if (editing || !draftFiles || event.defaultPrevented) return;
        const files = clipboardFiles(event.clipboardData);
        if (!files.length) return;
        event.preventDefault();
        if (!busy) draftFiles.add(files);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          void submit();
        } else if (event.key === "Enter" && target.tagName === "INPUT") {
          // Enter in a one-line field never submits; in the title it moves on to the description.
          event.preventDefault();
          if (target.dataset.issueTitle !== undefined) description.current?.focus();
        } else if (event.key === "Escape" && !event.defaultPrevented && !target.closest("[popover]")) {
          // Escape leaves the form, asking first when something would be lost.
          event.preventDefault();
          event.stopPropagation();
          if (confirming) {
            guard.keep();
            setConfirming(false);
          } else cancel();
        }
      }}
    >
      <header data-peek-drag className="flex min-h-14 shrink-0 items-center gap-2 py-2.5 pr-3.5 pl-5 max-[700px]:pr-2 max-[700px]:pl-3">
        {onClose && <PeekControls onClose={() => { if (!busy) onClose(); }} />}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-ink-2">{heading}</div>
        {headerEnd}
      </header>
      <fieldset disabled={busy} className="m-0 flex min-h-0 min-w-0 flex-1 flex-col border-0 p-0">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto @min-[860px]/form:flex-row @min-[860px]/form:overflow-hidden">
          {/* With the properties folded away the description takes the room and the chips sit at the bottom. */}
          <div className={cn("flex min-w-0 flex-col px-6 pb-4 @min-[860px]/form:min-h-0 @min-[860px]/form:flex-1 @min-[860px]/form:shrink @min-[860px]/form:overflow-y-auto", expanded ? "shrink-0" : "flex-1")}>
            {/* A readable measure, however wide the window is. */}
            <div className="mx-auto flex w-full max-w-[860px] flex-1 flex-col">
            <input
              data-issue-title
              autoFocus={autoFocus}
              aria-label="Title"
              aria-required="true"
              placeholder="Issue title"
              maxLength={ISSUE_TITLE_MAX_LENGTH}
              className="w-full bg-transparent py-1 text-xl font-semibold tracking-[-0.015em] text-ink outline-none placeholder:text-ink-3"
              value={fields.title}
              onChange={(event) => set("title", event.target.value)}
            />
            <MarkdownBar className="my-1" preview={preview} onPreview={setPreview}>{markdown.toolbar}</MarkdownBar>
            {preview ? (
              <div aria-label="Description preview" className="prose-chat mt-1 min-h-48 text-base text-ink">
                <AttachmentMarkdown text={fields.description || "Nothing to preview yet."} files={descriptionFiles} draft={draftFiles} />
              </div>
            ) : (
              <textarea
                ref={description}
                onKeyDown={markdown.onKeyDown}
                aria-label="Description"
                placeholder="Add a description…"
                maxLength={ISSUE_DESCRIPTION_MAX_LENGTH}
                className="mt-1 min-h-48 w-full flex-1 resize-none bg-transparent text-base text-ink outline-none [field-sizing:content] placeholder:text-ink-3"
                value={fields.description}
                onChange={(event) => set("description", event.target.value)}
                onPaste={(event) => {
                  const files = clipboardFiles(event.clipboardData);
                  if (!files.length || !draftFiles) return;
                  event.preventDefault();
                  addInlineFiles(files, event.currentTarget);
                }}
                onDrop={(event) => {
                  if (!draftFiles || !event.dataTransfer.types.includes("Files")) return;
                  event.preventDefault();
                  addInlineFiles(Array.from(event.dataTransfer.files), event.currentTarget);
                }}
              />
            )}
            {hasAttachments && draftFiles && (
              <div className="mt-3 flex flex-wrap gap-2.5">
                {draftFiles.files.map((file, index) => (
                  <AttachmentPreview
                    key={`${file.name}:${file.lastModified}:${index}`}
                    name={file.name}
                    size={file.size}
                    contentType={file.type || "application/octet-stream"}
                    src={draftFiles.previews.get(file)}
                    busy={busy}
                    onRemove={() => set("description", draftFiles.remove(file, fields.description))}
                  />
                ))}
              </div>
            )}
            {!expanded && (
              <div className="mt-4 flex flex-wrap items-center gap-1.5">
                {assigneePicker(chip, false)}
                {typePicker(chip, false)}
                {priorityPicker(chip, false)}
                <button type="button" className={cn(chip, "text-ink-3")} onClick={() => setExpanded(true)}>
                  <Icon name="more" size={14} />
                  All fields
                </button>
              </div>
            )}
            </div>
          </div>
          {expanded && (
            <div className="shrink-0 px-6 pb-4 @min-[860px]/form:w-[320px] @min-[860px]/form:overflow-y-auto @min-[860px]/form:border-l @min-[860px]/form:border-line-soft @min-[860px]/form:px-5 @min-[860px]/form:pt-1.5">
              <div className="label-caps mb-1.5 flex h-6 items-center justify-between @max-[859px]/form:mt-1 @max-[859px]/form:h-11 @max-[859px]/form:border-t @max-[859px]/form:border-line-soft @max-[859px]/form:pt-3">
                Properties
                {!editing && (
                  <button type="button" className="text-xs font-medium normal-case tracking-normal text-ink-3 hover:text-ink" onClick={() => setExpanded(false)}>
                    Fewer fields
                  </button>
                )}
              </div>
              <dl className="m-0 grid grid-cols-[96px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-0.5 text-sm">
                <Row label="Status">
                  <OptionPicker label="Status" value={stateId || null} options={stateOptions} className={rowTrigger} placeholder="Default" onChange={(id) => id && set("stateId", id)} />
                </Row>
                <Row label="Assignee">{assigneePicker(rowTrigger, true)}</Row>
                <Row label="Type">{typePicker(rowTrigger, true)}</Row>
                <Row label="Priority">{priorityPicker(rowTrigger, true)}</Row>
                <Row label="Parent">
                  <ParentIssuePicker
                    issue={{ id: issue?.id ?? "", projectId, parentId: fields.parentId }}
                    issues={issues}
                    settings={settings}
                    onChange={async (parentId) => set("parentId", parentId)}
                  />
                </Row>
                <Row label="Tags" top>
                  <IssueHeaderTags tags={settings.tags ?? []} selected={fields.tagIds ?? []} disabled={busy} onChange={async (tagIds) => set("tagIds", tagIds)} onCreate={createTag} />
                </Row>
                {(settings.sprints ?? []).some((sprint) => !sprint.deletedAt) && (
                  <Row label="Sprints" top>
                    <IssueSprints sprints={settings.sprints ?? []} selected={fields.sprintIds ?? []} disabled={busy} onChange={async (sprintIds) => set("sprintIds", sprintIds)} />
                  </Row>
                )}
                <Row label="Estimate">
                  <input aria-label="Estimate" placeholder="e.g. 1h 30m" maxLength={100} className={rowInput} value={estimate} onChange={(event) => setEstimate(event.target.value)} />
                </Row>
                <Row label="Start">
                  <DayInput label="Start date" value={dayOf(fields.startAt)} onChange={(day) => setDates(withDay(fields.startAt, day), fields.finishAt ?? null)} />
                </Row>
                <Row label="Due">
                  <DayInput label="Due date" value={dayOf(fields.finishAt)} min={dayOf(fields.startAt) || undefined} onChange={(day) => setDates(fields.startAt ?? null, withDay(fields.finishAt, day))} />
                </Row>
                {(settings.fields ?? []).map((field) => (
                  <Row key={field.id} label={field.name} top={field.type === "json"}>
                    {customField(field)}
                  </Row>
                ))}
              </dl>
              {datesWrong && <p role="alert" className="mt-2 text-sm text-bad">The due date is before the start.</p>}
            </div>
          )}
        </div>
      </fieldset>
      <footer className="flex min-h-[52px] shrink-0 items-center gap-1.5 px-4 py-2.5 hairline-t">
        {confirming ? (
          <>
            <span role="alert" className="min-w-0 flex-1 truncate px-1 text-sm text-ink-2">{editing ? "Discard your changes to this issue?" : "Discard this draft?"}</span>
            <Button variant="ghost" autoFocus onClick={() => { guard.keep(); setConfirming(false); }}>Keep editing</Button>
            <Button variant="danger" onClick={() => { setConfirming(false); guard.discard(onCancel); }}>Discard</Button>
          </>
        ) : (
          <>
            {draftFiles && (
              <>
                <input ref={fileInput} type="file" multiple hidden onChange={(event) => {
                  if (!busy) draftFiles.add(Array.from(event.currentTarget.files ?? []));
                  event.currentTarget.value = "";
                }} />
                <IconButton icon="paperclip" label="Add attachments" className="text-ink-3" disabled={busy} onClick={() => fileInput.current?.click()} />
              </>
            )}
            <span className="min-w-0 flex-1 truncate px-1 text-sm">
              {error ? <span role="alert" className="text-bad" title={error}>{error}</span> : status ? <span role="status" className="text-ink-3">{status}</span> : null}
            </span>
            <Button variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={busy || !titled || datesWrong} title="Mod+Enter">
              {busy ? busyLabel : submitLabel}
            </Button>
          </>
        )}
      </footer>
    </form>
  );
}
