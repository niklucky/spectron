import { useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import type { MentionRange } from "@spectron/shared";
import { IconButton } from "../../ui/button";
import { continueList, formatMarkdown, type Format } from "./markdown-format";

const tools = [
  ["bold", "Bold", "bold", "B"],
  ["italic", "Italic", "italic", "I"],
  ["bullets", "Bulleted list", "issues"],
  ["numbers", "Numbered list", "numbered-list"],
] as const;

export function useMarkdownToolbar(
  area: RefObject<HTMLTextAreaElement | null>,
  onChange: (result: ReturnType<typeof formatMarkdown>) => void,
  { mentions = [], disabled = false, enterSends = false }: {
    mentions?: MentionRange[];
    disabled?: boolean;
    enterSends?: boolean;
  } = {},
) {
  const pending = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    if (!pending.current || !area.current) return;
    area.current.focus();
    area.current.setSelectionRange(pending.current.start, pending.current.end);
    pending.current = null;
  });
  function run(action: Format | "newline") {
    const editor = area.current;
    if (!editor || disabled || editor.matches(":disabled")) return false;
    const { value, selectionStart: start, selectionEnd: end } = editor;
    const result = action === "newline"
      ? start === end && continueList(value, start, mentions)
      : formatMarkdown(value, start, end, action, mentions);
    if (!result) return false;
    if (result.text === value || (editor.maxLength >= 0 && result.text.length > editor.maxLength)) return true;
    // A native edit keeps the textarea's undo history. The controlled update
    // below also covers browsers without insertText and restores the mentions.
    if (document.execCommand) {
      let from = 0, to = value.length, nextEnd = result.text.length;
      while (from < to && value[from] === result.text[from]) from++;
      while (to > from && nextEnd > from && value[to - 1] === result.text[nextEnd - 1]) {
        to--;
        nextEnd--;
      }
      editor.focus();
      editor.setSelectionRange(from, to);
      try {
        document.execCommand("insertText", false, result.text.slice(from, nextEnd));
      } catch {
        // Some browsers expose execCommand but reject scripted edits.
      }
    }
    pending.current = result;
    onChange(result);
    return true;
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey) {
      // Prefer the typed letter on alternate Latin layouts (e.g. Dvorak).
      const letter = /^[a-z]$/i.test(event.key) ? event.key.toUpperCase() : event.code.replace(/^Key/, "");
      const shortcut = tools.find(([, , , key]) => key === letter);
      if (shortcut && !event.shiftKey && run(shortcut[0])) event.preventDefault();
    } else if (event.key === "Enter" && event.shiftKey === enterSends && run("newline")) {
      event.preventDefault();
    }
  }
  const toolbar = (
    <div role="group" aria-label="Markdown formatting" className="flex items-center gap-0.5">
      {tools.map(([action, label, icon, key]) => (
        <IconButton key={action} icon={icon} label={label} disabled={disabled}
          aria-keyshortcuts={key ? `Control+${key} Meta+${key}` : undefined}
          title={key ? `${label} (Ctrl/⌘+${key})` : label}
          onMouseDown={event => event.preventDefault()} onClick={() => run(action)} />
      ))}
    </div>
  );
  return { toolbar, onKeyDown };
}

export function MarkdownBar({ children, preview, onPreview, className = "" }: {
  children: React.ReactNode;
  preview: boolean;
  onPreview: (preview: boolean) => void;
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap items-center justify-between ${className}`}>
      {children}
      <button type="button" className="rounded-md px-2 py-1 text-xs text-ink-3 hover:bg-surface-2 hover:text-ink aria-pressed:bg-surface-3" aria-pressed={preview} onClick={() => onPreview(!preview)}>
        {preview ? "Edit" : "Preview"}
      </button>
    </div>
  );
}
