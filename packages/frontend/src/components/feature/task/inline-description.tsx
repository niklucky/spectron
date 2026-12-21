import { useRef, useState } from "react";
import { ISSUE_DESCRIPTION_MAX_LENGTH, type IssueSummary, type ProjectFileSummary } from "@spectron/shared";
import { useUnsavedChanges } from "../../../hooks/use-unsaved-changes";
import { useLeaveGuard } from "../../../lib/leave-guard";
import { Button } from "../../ui/button";
import { Dialog, DialogFooter } from "../../ui/dialog";
import { AttachmentMarkdown } from "./attachment-markdown";
import { clipboardFiles, restoreAttachmentCaret } from "./attachment-input";
import { useDraftFiles } from "./draft-files";
import type { IssuePanelActions } from "./issue-panel";
import { MarkdownBar, useMarkdownToolbar } from "./markdown-toolbar";

export type DescriptionLocation = "details" | "message" | "pin";

export function DescriptionText({ issue, files, onEdit, focusRef }: {
  issue: IssueSummary;
  files: ProjectFileSummary[];
  focusRef: (element: HTMLElement | null) => void;
  onEdit?: (() => void) | undefined;
}) {
  if (!issue.description.trim()) return onEdit
    ? <button ref={focusRef} type="button" className="rounded-md py-1 text-sm text-ink-3 hover:text-ink" onClick={onEdit}>Add a description…</button>
    : <span>No description yet.</span>;
  const content = <AttachmentMarkdown text={issue.description} files={files} />;
  if (!onEdit) return content;
  return (
    <div
      ref={focusRef}
      className="cursor-text rounded-md hover:bg-surface-2"
      tabIndex={0}
      role="group"
      aria-label="Description"
      aria-description="Press Enter to edit"
      title="Click to edit description"
      onClick={event => {
        if (event.defaultPrevented || (event.target as Element).closest("a, button, input, img")) return;
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
        onEdit();
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        onEdit();
      }}
    >
      {content}
    </div>
  );
}

export function InlineDescription({ issue, files, actions, onClose, onUploaded }: {
  issue: IssueSummary;
  files: ProjectFileSummary[];
  actions: Pick<IssuePanelActions, "save" | "files">;
  onClose: (restoreFocus: boolean) => void;
  onUploaded: () => void;
}) {
  const [original] = useState(issue.description);
  const [text, setText] = useState(original);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  const [confirming, setConfirming] = useState<"cancel" | "leave" | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const draft = useDraftFiles(actions.files);
  const dirty = text !== original || draft.files.length > 0;
  useUnsavedChanges(dirty);
  const guard = useLeaveGuard(dirty, () => setConfirming("leave"), busy);
  const keep = () => { guard.keep(); setConfirming(null); };
  const cancel = () => {
    if (busy) return;
    if (dirty) setConfirming("cancel");
    else onClose(true);
  };
  const discard = () => {
    onClose(confirming === "cancel");
    if (confirming === "leave") guard.discard(() => {});
  };
  const markdown = useMarkdownToolbar(area, result => setText(result.text), { disabled: busy || preview });
  const changed = issue.description !== original;
  const save = async () => {
    if (busy || changed || issue.deletedAt || !dirty) return;
    setBusy(true);
    setError("");
    try {
      const prepared = await draft.prepare(issue.projectId, text, setProgress);
      setProgress("");
      await actions.save(issue, { description: prepared.description }, prepared.projectFileIds);
      if (prepared.projectFileIds.length) onUploaded();
      onClose(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save description.");
      setBusy(false);
    }
  };
  const insertFiles = (files: File[], editor: HTMLTextAreaElement) => {
    try {
      const insertion = draft.addInline(files, editor);
      setText(insertion.text);
      restoreAttachmentCaret(editor, insertion.caret);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not attach files.");
    }
  };
  return (
    <>
      <form aria-label="Edit description" className="my-1 flex min-w-0 flex-col gap-1 rounded-xl bg-surface p-2 text-ink hairline focus-within:shadow-soft"
        onSubmit={event => { event.preventDefault(); void save(); }}
        onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          // The attachment gallery handles Escape on window while focus stays on its link.
          if (preview && document.querySelector("[aria-modal='true']:not([data-peek-panel])")) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
        }}
      >
        <MarkdownBar preview={preview} onPreview={setPreview}>{markdown.toolbar}</MarkdownBar>
        {preview ? (
          <div className="max-h-[40dvh] min-h-24 overflow-auto px-1 text-base" aria-label="Description preview">
            <AttachmentMarkdown text={text || "Nothing to preview yet."} files={files} draft={draft} />
          </div>
        ) : (
          <textarea
            autoFocus ref={area} aria-label="Description" placeholder="Add a description…"
            className="max-h-[40dvh] min-h-24 w-full resize-y px-1 text-base [field-sizing:content] placeholder:text-ink-3"
            maxLength={ISSUE_DESCRIPTION_MAX_LENGTH} value={text} disabled={busy || !!issue.deletedAt}
            onChange={event => setText(event.currentTarget.value)}
            onKeyDown={markdown.onKeyDown}
            onPaste={event => {
              const files = clipboardFiles(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              insertFiles(files, event.currentTarget);
            }}
            onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
            onDrop={event => {
              if (!event.dataTransfer.files.length) return;
              event.preventDefault();
              insertFiles(Array.from(event.dataTransfer.files), event.currentTarget);
            }}
          />
        )}
        {draft.files.map((file, index) => (
          <div key={index} className="flex items-center justify-between gap-1 px-1 text-xs">
            <span className="truncate">{file.name}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setText(draft.remove(file, text))}>Remove</Button>
          </div>
        ))}
        {busy && progress && <p role="status" className="px-1 text-xs text-ink-3">{progress}</p>}
        {!busy && (issue.deletedAt || changed || error) && (
          <p role="alert" className="px-1 text-sm text-bad">
            {issue.deletedAt ? "This issue was deleted." : changed ? "The description changed while you were editing. Copy your draft before reopening the latest version." : error}
          </p>
        )}
        <div className="flex justify-end gap-1">
          <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
          <Button size="sm" type="submit" disabled={busy || changed || !!issue.deletedAt || !dirty} title="Save (Ctrl/⌘+Enter)">{busy ? "Saving…" : "Save"}</Button>
        </div>
      </form>
      {confirming && (
        <Dialog size="sm" title="Discard description changes?" onClose={keep}>
          <p>Your changes to the description haven’t been saved.</p>
          <DialogFooter>
            <Button variant="ghost" onClick={keep}>Keep editing</Button>
            <Button variant="danger" onClick={discard}>Discard</Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
