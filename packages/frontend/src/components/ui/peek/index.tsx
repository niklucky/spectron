import { useEffect, useRef, useState, type ReactNode } from "react";

/** Width of the open issue's panel; it takes the whole view when the view is narrower. */
export const peekWidth = 680;
/** The same width for CSS: views pad their scrolling content by it so the last of it can be scrolled clear of the panel. */
export const peekSpace = `min(${peekWidth}px, 100%)`;

/**
 * A view with an issue opened over its right side (the board, the Gantt).
 *
 * Escape closes the panel unless something layered above it takes the key.
 * Focus moves into the panel when it opens and returns to the control that
 * opened it. When the view is no wider than the panel, everything behind it
 * goes inert: it is then out of reach, not just out of sight.
 */
export function PeekFrame({
  peek,
  peekKey,
  onClose,
  children,
}: {
  /** The open issue, or nothing. */
  peek?: ReactNode;
  /** Changes when the panel shows another issue; focus follows it. */
  peekKey?: string | undefined;
  onClose?: (() => void) | undefined;
  children: ReactNode;
}) {
  const open = !!peek;
  useEffect(() => {
    if (!open || !onClose) return;
    // Menus, dialogs and the attachment viewer take Escape first. They may close
    // before the event reaches the window, so look for them on the way down.
    let layered = false;
    const capture = (event: KeyboardEvent) => {
      if (event.key === "Escape") layered = !!document.querySelector("dialog[open], [aria-modal='true'], :popover-open");
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || layered) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']")) return;
      onClose();
    };
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", keydown);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", keydown);
    };
  }, [open, onClose]);

  const body = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The control used last outside the panel: a card, a row, the header's New issue.
  // Focus returns to it when the panel closes.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const track = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // Asked of the DOM, not the ref: a field that takes focus as the panel mounts does so before the ref is set.
      if (target.closest("[data-peek-panel]")) return;
      // Safari doesn't focus a button on click, so a press counts as well as focus.
      const control = event.type === "focusin" ? target : target.closest("button, a[href], input, select, textarea, [tabindex]");
      if (control instanceof HTMLElement) opener.current = control;
    };
    document.addEventListener("focusin", track);
    document.addEventListener("pointerdown", track, true);
    return () => {
      document.removeEventListener("focusin", track);
      document.removeEventListener("pointerdown", track, true);
    };
  }, []);
  // Keyboard focus follows the issue into the panel, so Tab doesn't walk the view under it.
  useEffect(() => {
    if (open && !panel.current?.contains(document.activeElement)) panel.current?.focus();
  }, [open, peekKey]);
  useEffect(() => {
    if (!open) return;
    // Runs after the commit that closed the panel, when the view is no longer inert.
    return () => {
      if (opener.current?.isConnected) opener.current.focus();
    };
  }, [open]);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const element = body.current;
    if (!open || !element) return;
    const measure = () => setNarrow(element.clientWidth <= peekWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open]);

  return (
    <div ref={body} className="relative flex min-h-0 min-w-0 flex-1">
      {/* Everything the open issue can cover, so it goes inert as one. */}
      <div inert={open && narrow} className="relative flex min-h-0 min-w-0 flex-1">
        {children}
      </div>
      {peek && (
        <div ref={panel} data-peek-panel tabIndex={-1} className="absolute inset-y-0 right-0 z-20 flex w-[min(680px,100%)] border-l border-line bg-surface shadow-pop outline-none [&>*]:min-w-0 [&>*]:flex-1">
          {peek}
        </div>
      )}
    </div>
  );
}
