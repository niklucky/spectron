import { projectFileURL, type ProjectFileSummary } from "@spectron/shared";

export function clipboardFiles(data: DataTransfer): File[] {
  if (data.files.length) return Array.from(data.files);
  return Array.from(data.items)
    .map((item) => item.kind === "file" ? item.getAsFile() : null)
    .filter((file) => file !== null);
}

export function backgroundFilePaste(event: ClipboardEvent): File[] {
  if (event.defaultPrevented || !event.clipboardData) return [];
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role='textbox']"))) return [];
  if (document.querySelector("dialog[open], [aria-modal='true']:not([data-peek-panel]), :popover-open:not([data-attachment-preview])")) return [];
  return clipboardFiles(event.clipboardData);
}

export function attachmentLink(filename: string, href: string) {
  const label = filename.replace(/[\r\n]/g, " ").replace(/[\\`*_[\]<>~&|]/g, "\\$&");
  return `[${label}](${href})`;
}

export function fileLink(file: ProjectFileSummary) {
  return attachmentLink(file.filename, projectFileURL(file.projectId, file.projectFileId));
}

/** Replaces the selection and separates neighboring references without breaking a sentence's punctuation. */
export function insertAttachmentLinks(value: string, start: number, end: number, links: string[]) {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const left = /[^\s([{]$/.test(before) ? " " : "";
  const right = /^[^\s.,;:!?)}\]]/.test(after) ? " " : "";
  const insert = left + links.join(" ") + right;
  return { text: before + insert + after, caret: start + insert.length };
}

export function restoreAttachmentCaret(editor: HTMLTextAreaElement, caret: number) {
  requestAnimationFrame(() => {
    if (!editor.isConnected) return;
    editor.focus();
    editor.setSelectionRange(caret, caret);
  });
}

export function uploadedLinkInsertion(editor: HTMLTextAreaElement, apply: (text: string, caret: number) => void) {
  const { value, selectionStart, selectionEnd } = editor;
  return (files: ProjectFileSummary[]) => {
    if (!files.length || !editor.isConnected) return;
    const unchanged = editor.value === value;
    const { text, caret } = insertAttachmentLinks(editor.value, unchanged ? selectionStart : editor.value.length,
      unchanged ? selectionEnd : editor.value.length, files.map(fileLink));
    if (text.length > editor.maxLength) throw new Error("The files were attached. The message is too long to add their links.");
    apply(text, caret);
    restoreAttachmentCaret(editor, caret);
  };
}
