import { useEffect, useRef, useState } from "react";
import { firstMessageFields, type IssueSettings, type IssueSummary, type ProjectMemberSummary } from "@spectron/shared";
import { IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { OptionPicker } from "../../ui/picker";
import { Segmented } from "../../ui/segmented";
import { ProjectMark } from "../project";
import { useDraftFiles } from "./draft-files";
import { IssueForm, type NewIssueFields } from "./issue-form";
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
  // The form's text as last typed; it becomes the message when switching back.
  const formText = useRef({ title: "", description: "" });
  const [status, setStatus] = useState("");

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
    if (next === view) return;
    if (next === "form") formText.current = firstMessageFields(message);
    else setMessage(messageOf(formText.current.title, formText.current.description));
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
        onBack={onBack}
        onClose={onClose}
        onCreate={async (text, onProgress) => {
          const ids = await files.upload(destination.id, onProgress);
          onProgress("Creating issue…");
          await onCreate(destination.id, firstMessageFields(text), ids);
        }}
      />
    );

  const fromColumn = !!stateId && destination.id === project;
  const form = (
    <FileDrop onFiles={files.add}>
      {(pickFiles) => (
        <IssueForm
          projectId={destination.id}
          settings={settings[destination.id] ?? noSettings}
          issues={issues}
          members={members}
          seed={{ ...formText.current, ...(fromColumn ? { stateId } : {}) }}
          heading={
            <>
              {isFlow && projects.length > 1 ? (
                <OptionPicker
                  label="Project"
                  value={destination.id}
                  options={projects.map((p) => ({ id: p.id, name: p.name, mark: <ProjectMark project={p} size="xs" /> }))}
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
          footerStart={<IconButton icon="paperclip" label="Add attachments" className="text-ink-3" onClick={pickFiles} />}
          pending={
            files.files.length
              ? files.files.map((file, index) => (
                  <AttachmentPreview
                    key={`${file.name}:${file.lastModified}:${index}`}
                    name={file.name}
                    size={file.size}
                    contentType={file.type || "application/octet-stream"}
                    src={files.previews.get(file)}
                    onRemove={() => files.remove(file)}
                  />
                ))
              : undefined
          }
          hasAttachments={files.files.length > 0}
          status={status}
          submitLabel="Create issue"
          busyLabel="Creating…"
          onChange={(fields) => { formText.current = { title: fields.title, description: fields.description }; }}
          onSubmit={async (fields) => {
            try {
              const ids = await files.upload(destination.id, setStatus);
              setStatus("Creating issue…");
              await onCreate(destination.id, { ...fields, title: fields.title || files.files[0]?.name || "" }, ids);
            } finally {
              setStatus("");
            }
          }}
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

/** Takes files dropped anywhere on the form, and opens the file dialog for its paperclip. */
function FileDrop({ onFiles, children }: { onFiles: (files: File[]) => void; children: (pick: () => void) => React.ReactNode }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <div
      className={`relative flex min-h-0 min-w-0 flex-1 ${dragging ? "outline-2 -outline-offset-4 outline-dashed outline-accent" : ""}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(false);
        onFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <input ref={input} type="file" multiple hidden onChange={(event) => { onFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
      {children(() => input.current?.click())}
    </div>
  );
}
