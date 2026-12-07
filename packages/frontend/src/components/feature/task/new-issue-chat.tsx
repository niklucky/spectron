import { ISSUE_DESCRIPTION_MAX_LENGTH } from "@spectron/shared";
import { ComposerShell, SendButton } from "../../ui/chat";
import { IconButton } from "../../ui/button";
import { PeekControls } from "../../ui/peek";
import { AttachmentPreview } from "./issue-files";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ProjectMark } from "../project";
import { MessageMarkdown } from "../../ui/message-markdown";
import { useDictation } from "./use-dictation";
import type { DraftFiles } from "./draft-files";
import type { Project } from "./types";

/**
 * The quick way to start an issue: one message, whose first line becomes the
 * title. The text, the files and the project are held by `NewIssue`, so they
 * survive a switch to the form and back.
 */
export function NewIssueChat({
  destination,
  projects,
  isFlow,
  draft,
  onDraftChange,
  onProjectChange,
  files: attached,
  onCreate,
  onBack,
  onClose,
  stateName,
  switcher,
  note,
  question,
}: {
  /** Shown over another view (the board): adds the window's controls at every width. */
  onClose?: (() => void) | undefined;
  /** The state the issue starts in, when it isn't the project default. */
  stateName?: string | undefined;
  /** The project the issue will be created in. */
  destination: Project;
  projects: Project[];
  isFlow: boolean;
  draft: string;
  onDraftChange: (draft: string) => void;
  onProjectChange: (projectId: string) => void;
  files: DraftFiles;
  /** Creates the issue from the message; reports upload progress as text. */
  onCreate: (message: string, onProgress: (text: string) => void) => Promise<void>;
  onBack: () => void;
  /** The control that switches to the form, shown in the top right corner. */
  switcher?: ReactNode;
  /** Replaces the line under the message box. */
  note?: ReactNode;
  /** A question about the draft, shown in that line's place until it is answered. */
  question?: ReactNode;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [preview, setPreview] = useState(false),
    [language, setLanguage] = useState(() =>
      navigator.language.startsWith("ru") ? "ru-RU" : "en-US",
    );
  const editor = useRef<HTMLTextAreaElement>(null);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const voice = useDictation((text) => {
    const previous = latestDraft.current;
    onDraftChange(`${previous}${previous && !/\s$/.test(previous) ? " " : ""}${text}`.slice(0, ISSUE_DESCRIPTION_MAX_LENGTH));
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const files = attached.files;
  const previews = attached.previews;
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState("");
  const addFiles = (incoming: File[]) => {
    if (busy) return;
    setError("");
    attached.add(incoming);
  };
  const send = async () => {
    if (busy || voice.listening || (!draft.trim() && !files.length)) return;
    setBusy(true);
    setError("");
    try {
      await onCreate(draft.trim() || files[0]!.name, setProgress);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not create issue. Try again.",
      );
      setBusy(false);
      setProgress("");
    }
  };
  const projectMark = destination;
  // The message box grows with the text for as long as the column has room; only then does it scroll.
  const scroller = useRef<HTMLDivElement>(null);
  const hero = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  // Answered with "Keep editing", the question hands the keyboard back to the message.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current && !question) editor.current?.focus();
    asked.current = !!question;
  }, [question]);
  useLayoutEffect(() => {
    const el = editor.current;
    const column = scroller.current;
    if (!el || !column) return;
    const fit = () => {
      el.style.height = "auto";
      const least = el.offsetHeight;
      // Everything in the column but the text, and the space kept under it to mirror the header strip.
      const rest = (box.current?.getBoundingClientRect().bottom ?? 0) - (hero.current?.getBoundingClientRect().top ?? 0) - least;
      const room = column.clientHeight - 56 - rest;
      el.style.height = `${Math.max(least, Math.min(el.scrollHeight, room))}px`;
      el.style.overflowY = el.scrollHeight > el.clientHeight + 1 ? "auto" : "hidden";
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(column);
    // The line under the box changes height when it turns into a question.
    if (foot.current) observer.observe(foot.current);
    return () => observer.disconnect();
  }, [draft, preview, files.length, voice.listening, voice.interim, voice.error, progress, error]);
  return (
    <section className="chat-column flex min-w-0 flex-col bg-surface" aria-label="New issue chat">
      <div data-peek-drag className="flex min-h-14 shrink-0 items-center gap-2 py-2.5 pr-3.5 pl-5 max-[700px]:pr-2 max-[700px]:pl-3">
        {onClose ? (
          <PeekControls onClose={onClose} />
        ) : (
          <span className="hidden max-[700px]:contents"><IconButton icon="back" label="Back to tasks" className="-ml-2" onClick={onBack} /></span>
        )}
        <span className="flex-1" />
        {switcher}
      </div>
      {/* Centered while it fits (the space under it mirrors the header); a window too short for it scrolls instead of cutting it off. */}
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-8 pb-14 max-[700px]:px-4 max-[700px]:pb-6">
      <div className="my-auto flex w-full flex-col items-center">
      <div ref={hero} className="mb-7 flex flex-col items-center text-center">
        <ProjectMark project={projectMark} size="lg" className="mb-4" />
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">What are we working on?</h1>
        <p className="mt-2 text-md text-ink-2">Send your first message to create an issue in {destination.name}{stateName ? `, in ${stateName}` : ""}.</p>
      </div>
      <div ref={box} className="w-full max-w-[680px]">
        <ComposerShell
          className={dragging ? "outline-2 outline-dashed outline-accent outline-offset-4" : undefined}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              e.dataTransfer.dropEffect = busy ? "none" : "copy";
              if (!busy) setDragging(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragging(false);
              addFiles(Array.from(e.dataTransfer.files));
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
          pending={
            files.length ? (
              <>
                {files.map((file, index) => (
                  <AttachmentPreview
                    key={`${file.name}:${file.lastModified}:${index}`}
                    name={file.name}
                    size={file.size}
                    contentType={file.type || "application/octet-stream"}
                    src={previews.get(file)}
                    busy={busy}
                    onRemove={() => attached.remove(file)}
                  />
                ))}
              </>
            ) : undefined
          }
          chips={
            isFlow && projects.length > 1 ? (
              <label className="inline-flex h-[26px] items-center gap-1.5 rounded-md bg-surface-3 pr-1.5 pl-2 text-sm font-medium text-ink-2">
                <ProjectMark project={destination} size="xs" />
                <select aria-label="Issue project" className="bg-transparent text-sm font-medium text-ink outline-none" value={destination.id} disabled={busy || voice.listening} onChange={(e) => onProjectChange(e.target.value)}>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            ) : undefined
          }
          hint="first line becomes the title"
          tools={
            <>
              <input ref={fileInput} type="file" multiple hidden onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
              <IconButton icon="paperclip" label="Add attachments" className="text-ink-3" disabled={busy} onClick={() => fileInput.current?.click()} />
              <IconButton icon={voice.listening ? "pause" : "mic"} label={voice.listening ? "Stop dictation" : "Dictate"} className={voice.listening ? "bg-bad-soft text-bad" : "text-ink-3"} aria-pressed={voice.listening} disabled={busy} onClick={() => { setPreview(false); voice.toggle(language); }} />
              {voice.listening && (
                <select className="h-6 rounded-sm bg-transparent text-xs text-ink-3" aria-label="Dictation language" value={language} disabled={busy} onChange={(e) => setLanguage(e.target.value)}>
                  <option value="en-US">EN</option>
                  <option value="ru-RU">RU</option>
                </select>
              )}
              <button type="button" className={`ml-1 rounded-sm px-1.5 py-0.5 text-xs text-ink-3 hover:text-ink ${preview ? "bg-surface-3 text-ink" : ""}`} aria-pressed={preview} onClick={() => setPreview((v) => !v)}>{preview ? "Edit" : "Preview"}</button>
              <span className="ml-auto mr-1.5 hidden text-xs text-ink-3 md:inline"><kbd className="mono rounded-sm border border-line-soft bg-surface-2 px-1 text-2xs">↵</kbd> create · <kbd className="mono rounded-sm border border-line-soft bg-surface-2 px-1 text-2xs">⇧↵</kbd> newline</span>
              <SendButton disabled={busy || voice.listening || (!draft.trim() && !files.length)} label="Create issue" />
            </>
          }
        >
          {preview ? (
            <div className="composer-writing-area prose-chat max-h-60 overflow-y-auto px-3.5 pt-2.5 pb-1 text-base" aria-label="Message preview">
              <MessageMarkdown text={draft || "Your message preview appears here."} />
            </div>
          ) : (
            <textarea
              ref={editor}
              autoFocus
              rows={4}
              aria-label="First message"
              placeholder="Describe the issue…"
              value={draft}
              maxLength={ISSUE_DESCRIPTION_MAX_LENGTH}
              disabled={busy || voice.listening}
              onChange={(e) => onDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              className="composer-writing-area block w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1 text-base text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
            />
          )}
          {voice.listening && <p className="px-3.5 pb-1 text-sm text-ink-2" role="status">{voice.interim || "Listening…"}</p>}
          {progress && <p className="px-3.5 pb-1 text-sm text-ink-3" role="status">{progress}</p>}
          {(error || voice.error) && <p role="alert" className="px-3.5 pb-1 text-sm text-bad">{error || voice.error}</p>}
        </ComposerShell>
        <div ref={foot} className="mt-3 text-center text-xs text-ink-3">{question ?? note ?? "Formatting and details are saved in the description."}</div>
      </div>
      </div>
      </div>
    </section>
  );
}
