import { useEffect, useRef, useState } from "react";
import { firstMessageFields, type IssueSettings, type IssueSummary, type ProjectMemberSummary } from "@spectron/shared";
import { useUnsavedChanges } from "../../../hooks/use-unsaved-changes";
import { useLeaveGuard } from "../../../lib/leave-guard";
import { Button, IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { OptionPicker } from "../../ui/picker";
import { Segmented } from "../../ui/segmented";
import { ProjectMark } from "../project";
import { useDraftFiles } from "./draft-files";
import { IssueForm, draftHasFields, draftSetFields, type IssueFormDraft, type NewIssueFields } from "./issue-form";
import { AttachmentPreview, type IssueFileActions } from "./issue-files";
import { NewIssueChat } from "./new-issue-chat";
import type { Project } from "./types";

type View = "chat" | "form";
/** Where the new issue is being written: in the conversation column, or in the window over a board or a chart. */
type Surface = "inline" | "window";
const storageKey = "spectron:new-issue-view:v1";
function readViews(): Record<Surface, View> {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || "{}") as Partial<Record<Surface, unknown>>;
    return { inline: value.inline === "form" ? "form" : "chat", window: value.window === "form" ? "form" : "chat" };
  } catch {
    return { inline: "chat", window: "chat" };
  }
}

/** The message the form's text makes: its first line is the title again. */
function messageOf(title: string, description: string) {
  if (!description.trim()) return title;
  return firstMessageFields(description).title === title.trim() ? description : `${title}${title ? "\n\n" : ""}${description}`;
}

/** The form's draft, the project it was written for, and the message it was turned into for the Chat view. */
type HeldDraft = {
  projectId: string;
  draft: IssueFormDraft;
  message: string | null;
  /** The title line that message opens with, when the form's description didn't already carry it. */
  lead: string;
};

/**
 * The title and description a Chat message stands for, given the form draft
 * it was made from. Left as it was, it is the form's own text. Edited but
 * still opening with the form's title, the rest is the description. Anything
 * else is read as a first message, whose first line is the title.
 */
function textOf(message: string, held: HeldDraft) {
  const { title = "", description = "" } = held.draft.fields;
  if (title.trim() && held.message !== null && message.trim() === held.message.trim()) return { title: title.trim(), description };
  if (held.lead && message.startsWith(held.lead)) return { title: title.trim(), description: message.slice(held.lead.length) };
  return firstMessageFields(message);
}

const noSettings: IssueSettings = { states: [], priorities: [] };

/**
 * Starting an issue, two ways: the quick message ("Chat"), or the form with
 * the issue's fields ("Form"). The switch is remembered separately for the
 * conversation column and for the window, and what was typed or attached
 * moves over with it.
 */
export function NewIssue({
  project,
  projects,
  isFlow,
  settings,
  issues,
  stateId,
  stateName,
  fileActions,
  loadMembers,
  onCreate,
  onCancel,
  onBack,
  onClose,
  canCreateTag,
  createTag,
}: {
  project: string;
  projects: Project[];
  isFlow: boolean;
  /** Issue settings by project. */
  settings: Record<string, IssueSettings>;
  issues: IssueSummary[];
  /** The state the issue starts in, when it was started from a board column. */
  stateId?: string | null | undefined;
  /** That state's name, when it isn't the project default. */
  stateName?: string | undefined;
  fileActions: Pick<IssueFileActions, "upload" | "limits">;
  loadMembers: (projectId: string) => Promise<ProjectMemberSummary[]>;
  onCreate: (projectId: string, fields: NewIssueFields, projectFileIds: string[]) => Promise<void>;
  /** Leaves the new issue without creating it. */
  onCancel: () => void;
  onBack: () => void;
  /** Shown over another view (the board): adds the window's controls. */
  onClose?: (() => void) | undefined;
  canCreateTag?: ((projectId: string) => boolean) | undefined;
  createTag?: ((projectId: string, name: string) => Promise<string>) | undefined;
}) {
  const surface: Surface = onClose ? "window" : "inline";
  const [view, setViewState] = useState<View>(() => readViews()[surface]);
  const [projectId, setProjectId] = useState(project);
  const destination = projects.find((p) => p.id === (isFlow ? projectId : project)) ?? projects[0]!;
  const files = useDraftFiles(fileActions);
  const [message, setMessage] = useState("");
  // The form as last written, the project it was written for, and the message it was turned into for the Chat view.
  const formDraft = useRef<HeldDraft | null>(null);
  // What the form starts from when it is shown.
  const [formStart, setFormStart] = useState<Partial<IssueFormDraft>>({});
  const [status, setStatus] = useState("");
  // One create at a time, whichever view started it; the views can't be switched meanwhile.
  const [creating, setCreating] = useState(false);
  const lock = useRef(false);
  // The Chat view shows the text and the files, not what else the form set; the question says so when such fields would go too.
  const held = formDraft.current;
  const carried = view === "chat" && !!held && held.projectId === destination.id && draftHasFields(held.draft, stateId && destination.id === project ? stateId : "");
  // Anything typed or attached is a draft: the Chat view asks before leaving it, as the form does for its own.
  const drafted = view === "chat" && (carried || !!message.trim() || files.files.length > 0);
  const [confirming, setConfirming] = useState(false);
  // While an issue is being created the view is held without a question: if it fails, the draft must still be here.
  const guard = useLeaveGuard(drafted, () => setConfirming(true), creating);
  useUnsavedChanges(drafted);
  const keepDraft = () => {
    guard.keep();
    setConfirming(false);
  };
  // The question goes away with what it asked about (the text was cleared), and Escape answers "Keep editing".
  const asking = confirming && drafted;
  useEffect(() => {
    if (confirming && !drafted) keepDraft();
  });
  useEffect(() => {
    if (!asking) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // A dialog, the command palette or a menu opened above the draft takes the key first.
      if (document.querySelector("dialog[open], [aria-modal='true']:not([data-peek-panel]), :popover-open")) return;
      // Handled here, so the window around the draft doesn't take it as "close".
      event.preventDefault();
      keepDraft();
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  });
  const once = async (run: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setCreating(true);
    try {
      await run();
    } finally {
      lock.current = false;
      setCreating(false);
    }
  };

  const [members, setMembers] = useState<ProjectMemberSummary[]>([]);
  useEffect(() => {
    if (view !== "form") return;
    let active = true;
    setMembers([]);
    // Without the list the form still works; only the assignee can't be chosen.
    loadMembers(destination.id).then((people) => { if (active) setMembers(people); }, () => {});
    return () => { active = false; };
  }, [view, destination.id, loadMembers]);

  const setView = (next: View) => {
    if (next === view || creating) return;
    setConfirming(false);
    guard.keep();
    // Read now, not at render: the form reports its draft after this component last rendered.
    const last = formDraft.current;
    if (next === "chat") {
      if (last) {
        const { title = "", description = "" } = last.draft.fields;
        last.message = messageOf(title, description);
        last.lead = title.trim() && last.message !== description ? `${title}\n\n` : "";
        setMessage(last.message);
      }
    } else if (last && last.projectId === destination.id && last.message === message) {
      // Nothing was changed in the Chat view: the form comes back as it was left.
      setFormStart(last.draft);
    } else if (last && last.projectId === destination.id) {
      // The text was edited as a message.
      setFormStart({ ...last.draft, fields: { ...last.draft.fields, ...textOf(message, last) } });
    } else {
      // Fields set for another project mean nothing here; only the text comes along.
      setFormStart({ fields: firstMessageFields(message) });
    }
    setViewState(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify({ ...readViews(), [surface]: next }));
    } catch {
      /* Storage may be disabled; the choice then lasts until reload. */
    }
  };
  const switcher = (
    <Segmented
      label="How to write the issue"
      size="sm"
      value={view}
      disabled={creating}
      onChange={setView}
      options={[
        { value: "chat", label: "Chat", title: "One message; its first line becomes the title" },
        { value: "form", label: "Form", title: "Title, description and the issue's fields" },
      ]}
    />
  );

  if (view === "chat")
    return (
      <NewIssueChat
        destination={destination}
        projects={projects}
        isFlow={isFlow}
        draft={message}
        onDraftChange={setMessage}
        onProjectChange={setProjectId}
        files={files}
        stateName={stateName}
        switcher={switcher}
        question={
          asking ? (
            <span role="alert" className="flex flex-wrap items-center justify-center gap-1.5 text-sm text-ink-2">
              <span className="mr-1.5">Discard this draft?{carried ? " It has fields set in the form." : ""}</span>
              <Button variant="ghost" autoFocus onClick={keepDraft}>Keep editing</Button>
              <Button variant="danger" onClick={() => { setConfirming(false); guard.discard(onCancel); }}>Discard</Button>
            </span>
          ) : undefined
        }
        note={carried ? "The fields you set in the form are kept." : undefined}
        onBack={onBack}
        onClose={onClose}
        onCreate={(text, onProgress) =>
          once(async () => {
            // What the form set for this project goes with the message. Read first: it may ask for a correction.
            // Its text too: the message made from the form is not read as a first message, which would
            // put the title into the description a second time.
            const kept = formDraft.current?.projectId === destination.id ? formDraft.current : null;
            const fields = kept ? draftSetFields(kept.draft, settings[destination.id] ?? noSettings) : {};
            const ids = await files.upload(destination.id, onProgress);
            onProgress("Creating issue…");
            await onCreate(destination.id, { ...fields, ...(kept ? textOf(text, kept) : firstMessageFields(text)) }, ids);
          })
        }
      />
    );

  const fromColumn = !!stateId && destination.id === project;
  const form = (
    <FileDrop disabled={creating} onFiles={files.add}>
      {(pickFiles) => (
        <IssueForm
          projectId={destination.id}
          settings={settings[destination.id] ?? noSettings}
          issues={issues}
          members={members}
          seed={fromColumn ? { stateId } : undefined}
          draft={formStart}
          heading={
            <>
              {isFlow && projects.length > 1 ? (
                <OptionPicker
                  label="Project"
                  value={destination.id}
                  options={projects.map((p) => ({ id: p.id, name: p.name, mark: <ProjectMark project={p} size="xs" /> }))}
                  disabled={creating}
                  onChange={(id) => id && setProjectId(id)}
                  className="-ml-1.5 flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-sm font-medium text-ink hover:bg-surface-2 aria-expanded:bg-surface-2"
                >
                  <ProjectMark project={destination} size="xs" />
                  <span className="truncate">{destination.name}</span>
                  <Icon name="chevron" size={12} className="shrink-0 text-ink-3" />
                </OptionPicker>
              ) : (
                <>
                  <ProjectMark project={destination} size="xs" />
                  <span className="truncate font-medium text-ink">{destination.name}</span>
                </>
              )}
              <Icon name="chevron-right" size={12} className="shrink-0 text-ink-3" />
              <span className="shrink-0">New issue</span>
            </>
          }
          headerEnd={switcher}
          footerStart={<IconButton icon="paperclip" label="Add attachments" className="text-ink-3" disabled={creating} onClick={pickFiles} />}
          pending={
            files.files.length
              ? files.files.map((file, index) => (
                  <AttachmentPreview
                    key={`${file.name}:${file.lastModified}:${index}`}
                    name={file.name}
                    size={file.size}
                    contentType={file.type || "application/octet-stream"}
                    src={files.previews.get(file)}
                    busy={creating}
                    onRemove={() => files.remove(file)}
                  />
                ))
              : undefined
          }
          hasAttachments={files.files.length > 0}
          status={status}
          submitLabel="Create issue"
          busyLabel="Creating…"
          onDraft={(draft) => { formDraft.current = { projectId: destination.id, draft, message: null, lead: "" }; }}
          onSubmit={(fields) =>
            once(async () => {
              try {
                const ids = await files.upload(destination.id, setStatus);
                setStatus("Creating issue…");
                await onCreate(destination.id, { ...fields, title: fields.title || files.files[0]?.name || "" }, ids);
              } finally {
                setStatus("");
              }
            })
          }
          onCancel={onCancel}
          onClose={onClose}
          createTag={createTag && canCreateTag?.(destination.id) ? (name) => createTag(destination.id, name) : undefined}
        />
      )}
    </FileDrop>
  );
  // In the conversation column the form keeps a readable measure; in the window it fills it.
  return onClose ? form : (
    <section className="chat-column flex min-w-0 justify-center bg-surface" aria-label="New issue">
      <div className="flex min-h-0 w-full max-w-[1040px] min-w-0">{form}</div>
    </section>
  );
}

/** Takes files dropped anywhere on the form, and opens the file dialog for its paperclip. Disabled, it takes none: the files are being sent. */
function FileDrop({ disabled, onFiles, children }: { disabled: boolean; onFiles: (files: File[]) => void; children: (pick: () => void) => React.ReactNode }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <div
      className={`relative flex min-h-0 min-w-0 flex-1 ${dragging && !disabled ? "outline-2 -outline-offset-4 outline-dashed outline-accent" : ""}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? "none" : "copy";
        if (!disabled) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(false);
        if (!disabled) onFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <input ref={input} type="file" multiple hidden onChange={(event) => { if (!disabled) onFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
      {children(() => input.current?.click())}
    </div>
  );
}
