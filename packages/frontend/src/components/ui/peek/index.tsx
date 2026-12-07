import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../button";
import { cn } from "../cn";
import { usePhone } from "../../../hooks/use-phone";
import {
  defaultModalRect,
  defaultPeekLayout,
  fitModalRect,
  maximizedRect,
  moveModalRect,
  parsePeekLayout,
  peekDefaultWidth,
  resizeEdges,
  resizeModalRect,
  sidebarWidthIn,
  type PeekLayout,
  type PeekMode,
  type Rect,
  type ResizeEdge,
  type Size,
} from "./peek-layout";

export type { PeekLayout, PeekMode } from "./peek-layout";

/* ---------- The remembered layout ---------- */

const storageKey = "spectron:issue-window:v1";
let stored: PeekLayout | null = null;
const listeners = new Set<() => void>();
function readLayout(): PeekLayout {
  if (!stored) {
    try {
      stored = parsePeekLayout(localStorage.getItem(storageKey));
    } catch {
      stored = defaultPeekLayout;
    }
  }
  return stored;
}
function saveLayout(patch: Partial<PeekLayout>) {
  stored = { ...readLayout(), ...patch };
  try {
    localStorage.setItem(storageKey, JSON.stringify(stored));
  } catch {
    /* Storage may be disabled; the choice then lasts until reload. */
  }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
/** How this browser shows the issue window. */
export const usePeekLayout = () => useSyncExternalStore(subscribe, readLayout, () => defaultPeekLayout);

/* ---------- Controls for what sits inside the window ---------- */

type PeekWindow = {
  mode: PeekMode;
  maximized: boolean;
  /** On a phone the window is the whole screen: nothing to arrange, only a way back. */
  phone: boolean;
  setMode: (mode: PeekMode) => void;
  setMaximized: (maximized: boolean) => void;
};
const PeekWindowContext = createContext<PeekWindow | null>(null);

/**
 * The window's own buttons, for the start of a header inside it: close,
 * sidebar or modal, maximize. Outside a window only Close is shown, and on a
 * phone, where the window is the whole screen, only Back.
 */
export function PeekControls({ onClose, closeLabel = "Close" }: { onClose: () => void; closeLabel?: string | undefined }) {
  const peek = useContext(PeekWindowContext);
  if (peek?.phone) return <IconButton icon="back" label={closeLabel} className="-ml-2" onClick={onClose} />;
  return (
    <div className="-ml-2 flex shrink-0 items-center">
      <IconButton icon="close" label={closeLabel} onClick={onClose} />
      {peek && (
        <>
          <IconButton
            icon={peek.mode === "sidebar" ? "window" : "dock-right"}
            label={peek.mode === "sidebar" ? "Open as a modal" : "Dock to the side"}
            className="text-ink-3"
            onClick={() => peek.setMode(peek.mode === "sidebar" ? "modal" : "sidebar")}
          />
          <IconButton
            icon={peek.maximized ? "minimize" : "maximize"}
            label={peek.maximized ? "Restore size" : "Maximize"}
            className="text-ink-3"
            onClick={() => peek.setMaximized(!peek.maximized)}
          />
        </>
      )}
    </div>
  );
}

/** Dialogs and other modal layers that sit above the issue window; the window itself is not one of them. */
const layers = "dialog[open], [aria-modal='true']:not([data-peek-panel])";

/* ---------- Resize handles ---------- */

const edgeClass: Record<ResizeEdge, string> = {
  n: "inset-x-4 -top-1 h-2 cursor-ns-resize",
  s: "inset-x-4 -bottom-1 h-2 cursor-ns-resize",
  e: "inset-y-4 -right-1 w-2 cursor-ew-resize",
  w: "inset-y-4 -left-1 w-2 cursor-ew-resize",
  ne: "-top-1 -right-1 size-5 cursor-nesw-resize",
  nw: "-top-1 -left-1 size-5 cursor-nwse-resize",
  se: "-right-1 -bottom-1 size-5 cursor-nwse-resize",
  sw: "-bottom-1 -left-1 size-5 cursor-nesw-resize",
};

/** Tracks a pointer held on an element: `move` gets the travel since the press, `end` whether it was let go (not cancelled). */
function usePointerDrag() {
  const active = useRef<{ id: number; x: number; y: number; move: (dx: number, dy: number) => void; end: (commit: boolean) => void } | null>(null);
  const reset = useRef(() => { active.current = null; }).current;
  const finish = (event: ReactPointerEvent, commit: boolean) => {
    const drag = active.current;
    if (!drag || drag.id !== event.pointerId) return;
    active.current = null;
    drag.end(commit);
  };
  return {
    /** Forgets a drag whose element is gone before the pointer let go. */
    reset,
    start(event: ReactPointerEvent, move: (dx: number, dy: number) => void, end: (commit: boolean) => void) {
      if (event.button !== 0 || active.current) return false;
      event.currentTarget.setPointerCapture(event.pointerId);
      active.current = { id: event.pointerId, x: event.clientX, y: event.clientY, move, end };
      return true;
    },
    handlers: {
      onPointerMove(event: ReactPointerEvent) {
        const drag = active.current;
        if (drag && drag.id === event.pointerId) drag.move(event.clientX - drag.x, event.clientY - drag.y);
      },
      onPointerUp: (event: ReactPointerEvent) => finish(event, true),
      onPointerCancel: (event: ReactPointerEvent) => finish(event, false),
      onLostPointerCapture: (event: ReactPointerEvent) => finish(event, true),
    },
  };
}

/**
 * A thin handle on the left edge of a panel docked to the right: drag it, or
 * focus it and use the arrow keys. A double click asks for the default width.
 */
export function ResizeHandle({
  label,
  width,
  min,
  max,
  onResize,
  onCommit,
  onReset,
  className = "",
}: {
  label: string;
  /** The panel's width now. */
  width: number;
  min: number;
  max: number;
  /** Called while dragging with the width the pointer asks for; not yet remembered. */
  onResize: (width: number) => void;
  /** Called with the width to remember, or null when the drag was cancelled. */
  onCommit: (width: number | null) => void;
  onReset?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const drag = usePointerDrag();
  const latest = useRef(width);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      tabIndex={0}
      title="Drag to resize"
      className={cn(
        "group/resize absolute inset-y-0 -left-1 z-30 w-2 cursor-ew-resize touch-none outline-none",
        "after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 after:bg-accent after:opacity-0 after:transition-opacity hover:after:opacity-60 focus-visible:after:opacity-100 active:after:opacity-100",
        className,
      )}
      onPointerDown={(event) => {
        const from = width;
        latest.current = from;
        if (!drag.start(event, (dx) => { latest.current = from - dx; onResize(latest.current); }, (commit) => onCommit(commit ? latest.current : null))) return;
        event.preventDefault();
      }}
      {...drag.handlers}
      onDoubleClick={onReset}
      onKeyDown={(event: ReactKeyboardEvent) => {
        const step = event.shiftKey ? 64 : 16;
        if (event.key === "ArrowLeft") onCommit(Math.min(max, width + step));
        else if (event.key === "ArrowRight") onCommit(Math.max(min, width - step));
        else return;
        event.preventDefault();
      }}
    />
  );
}

/* ---------- The frame ---------- */

function useViewport(): Size {
  const [size, setSize] = useState<Size>(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const update = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return size;
}

const interactive = "button, a, input, select, textarea, label, summary, [role='combobox'], [role='separator'], [contenteditable='true']";

/**
 * A view with an issue opened over it (the board, the Gantt, the conversation
 * while its issue is edited).
 *
 * The issue sits in a window the person arranges: docked to the right side of
 * the view or floating over the page, and in either case maximized to almost
 * the whole screen. The docked window resizes from its left edge; the
 * floating one drags by its header and resizes from every side and corner.
 * The arrangement is remembered in this browser and shared by every view.
 *
 * On a phone there is nothing to arrange: the window takes the whole screen,
 * as if maximized, without the dimmed page around it.
 *
 * Escape closes the window unless something layered above it takes the key.
 * Focus moves into the window when it opens and returns to the control that
 * opened it. When the window leaves nothing of the view in reach (the view is
 * no wider than the docked window, or the window is maximized), everything
 * behind it goes inert.
 *
 * The view reads `--peek-beside` for the space to keep clear beside a docked
 * window (0px when the window covers the view or floats).
 */
export function PeekFrame({
  peek,
  peekKey,
  label = "Issue",
  onClose,
  onCover,
  children,
}: {
  /** The open issue, or nothing. */
  peek?: ReactNode;
  /** Changes when the window shows another issue; focus follows it. */
  peekKey?: string | undefined;
  /** Names the window for assistive technology. */
  label?: string | undefined;
  onClose?: (() => void) | undefined;
  /** Reports how many pixels of the view's right side the docked window covers; 0 when it floats or is closed. */
  onCover?: ((width: number) => void) | undefined;
  children: ReactNode;
}) {
  const open = !!peek;
  const stored = usePeekLayout();
  const phone = usePhone();
  // What the person chose stays remembered; a phone only draws it maximized.
  const layout = phone ? { ...stored, maximized: true } : stored;
  const viewport = useViewport();
  useEffect(() => {
    if (!open || !onClose) return;
    // Menus, dialogs and the attachment viewer take Escape first. They may close
    // before the event reaches the window, so look for them on the way down.
    let layered = false;
    const capture = (event: KeyboardEvent) => {
      if (event.key === "Escape") layered = !!document.querySelector(`${layers}, :popover-open`);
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
  // The control used last outside the window: a card, a row, the header's New issue.
  // Focus returns to it when the window closes.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const track = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // Asked of the DOM, not the ref: a field that takes focus as the window mounts does so before the ref is set.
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
  // Maximized, the window is modal: the page behind it is dimmed and takes no clicks, so the keyboard stays in
  // the window too. Tab wraps around inside it, and focus that lands behind it comes back.
  const modal = open && layout.maximized;
  useEffect(() => {
    if (!modal) return;
    const within = (node: EventTarget | null) => node instanceof Element && (!!panel.current?.contains(node) || !!node.closest(`${layers}, [popover]`));
    const focusin = (event: FocusEvent) => {
      if (!within(event.target)) panel.current?.focus();
    };
    const keydown = (event: KeyboardEvent) => {
      const root = panel.current;
      const active = document.activeElement;
      if (event.key !== "Tab" || !root || !active || !root.contains(active)) return;
      const stops = Array.from(root.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]")).filter(
        (element) => element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[inert]") && element.getClientRects().length > 0,
      );
      const first = stops[0], last = stops[stops.length - 1];
      if (!first || !last) return;
      if (event.shiftKey ? active === first || active === root : active === last) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("focusin", focusin);
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("focusin", focusin);
      document.removeEventListener("keydown", keydown);
    };
  }, [modal]);
  useEffect(() => {
    if (!open) return;
    // Runs after the commit that closed the window, when the view is no longer inert.
    return () => {
      if (opener.current?.isConnected) opener.current.focus();
    };
  }, [open]);

  // Where the view is on screen: the docked window is drawn over its right side.
  const [box, setBox] = useState<Rect | null>(null);
  // Docked, the window needs the view measured first; floating or maximized it only needs the screen.
  const placed = open && (!!box || layout.maximized || layout.mode === "modal");
  // Keyboard focus follows the issue into the window, so Tab doesn't walk the view under it.
  // The window is drawn once there is a place for it, so this waits for that too.
  useEffect(() => {
    if (placed && !panel.current?.contains(document.activeElement)) panel.current?.focus();
  }, [placed, peekKey]);
  useLayoutEffect(() => {
    const element = body.current;
    if (!open || !element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      setBox((previous) =>
        previous && previous.x === rect.left && previous.y === rect.top && previous.width === rect.width && previous.height === rect.height
          ? previous
          : { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    // The view moves without changing size when a page around it scrolls.
    window.addEventListener("scroll", measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open]);

  // What a drag in progress asks for; remembered when the pointer lets go.
  const [draftWidth, setDraftWidth] = useState<number | null>(null);
  const [draftRect, setDraftRect] = useState<Rect | null>(null);
  const drag = usePointerDrag();
  const resetDrag = drag.reset;
  useEffect(() => {
    // Closed, docked or maximized in the middle of a drag (from the keyboard, say): the handle that held the
    // pointer is gone, so nothing of the drag is left to finish.
    resetDrag();
    setDraftRect(null);
    setDraftWidth(null);
  }, [open, layout.mode, layout.maximized, resetDrag]);

  const floating = layout.mode === "modal" && !layout.maximized;
  const docked = layout.mode === "sidebar" && !layout.maximized;
  const container = box?.width ?? 0;
  const dockedWidth = sidebarWidthIn(draftWidth ?? layout.sidebarWidth, container);
  const modalRect = fitModalRect(draftRect ?? layout.modal ?? defaultModalRect(viewport), viewport);
  const rect: Rect | null = phone
    ? { x: 0, y: 0, width: viewport.width, height: viewport.height }
    : layout.maximized
    ? maximizedRect(viewport)
    : floating
      ? modalRect
      : box && { x: box.x + box.width - dockedWidth, y: box.y, width: dockedWidth, height: box.height };
  const cover = open && docked ? dockedWidth : 0;
  // The view is out of reach, not just out of sight.
  const covers = open && (layout.maximized || (docked && !!box && dockedWidth >= container));
  const reportCover = useRef(onCover);
  reportCover.current = onCover;
  useLayoutEffect(() => {
    reportCover.current?.(cover);
  }, [cover]);

  const peekWindow: PeekWindow = {
    mode: layout.mode,
    maximized: layout.maximized,
    phone,
    // Choosing a side or a modal while maximized is asking for that, not for a maximized one.
    setMode: (mode) => saveLayout({ mode, maximized: false }),
    setMaximized: (maximized) => saveLayout({ maximized }),
  };

  // Two presses on the header in quick succession: maximize, or back. Counted here,
  // not by `dblclick`, whose target is the window itself once it holds the pointer.
  const lastPress = useRef({ time: 0, x: 0, y: 0 });
  const pressHeader = (event: ReactPointerEvent) => {
    // Maximized looks the same whichever way it was reached, so two presses restore either.
    if (phone || (layout.mode !== "modal" && !layout.maximized) || event.button !== 0) return;
    const target = event.target as Element;
    if (!target.closest("[data-peek-drag]") || target.closest(interactive)) return;
    const previous = lastPress.current;
    const again = event.timeStamp - previous.time < 400 && Math.abs(event.clientX - previous.x) < 6 && Math.abs(event.clientY - previous.y) < 6;
    lastPress.current = again ? { time: 0, x: 0, y: 0 } : { time: event.timeStamp, x: event.clientX, y: event.clientY };
    if (again) {
      event.preventDefault();
      saveLayout({ maximized: !layout.maximized });
      return;
    }
    if (!floating) return;
    const from = modalRect;
    let latest = from;
    if (!drag.start(event, (dx, dy) => { latest = moveModalRect(from, dx, dy, viewport); setDraftRect(latest); }, (commit) => { setDraftRect(null); if (commit && latest !== from) saveLayout({ modal: latest }); })) return;
    // No text selection while the window moves.
    event.preventDefault();
  };
  const startResize = (edge: ResizeEdge) => (event: ReactPointerEvent) => {
    const from = modalRect;
    let latest = from;
    if (!drag.start(event, (dx, dy) => { latest = resizeModalRect(from, edge, dx, dy, viewport); setDraftRect(latest); }, (commit) => { setDraftRect(null); if (commit && latest !== from) saveLayout({ modal: latest }); })) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      ref={body}
      className="relative flex min-h-0 min-w-0 flex-1"
      style={{ "--peek-beside": `${cover && cover < container ? cover : 0}px` } as CSSProperties}
    >
      {/* Everything the open issue can cover, so it goes inert as one. */}
      <div inert={covers} className="relative flex min-h-0 min-w-0 flex-1">
        {children}
      </div>
      {/* Not drawn until it has a place: a field that takes focus as it mounts must be visible to get it. */}
      {peek && rect &&
        createPortal(
          <PeekWindowContext.Provider value={peekWindow}>
            {layout.maximized && !phone && <div className="fixed inset-0 z-40 bg-black/35" onClick={onClose} />}
            <div
              ref={panel}
              data-peek-panel
              data-peek-mode={layout.maximized ? "maximized" : layout.mode}
              role="dialog"
              aria-modal={modal || undefined}
              aria-label={label}
              tabIndex={-1}
              // On a phone the edges follow the screen, the keyboard included, not a measured size.
              style={phone ? { inset: 0 } : { left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
              className={cn(
                "fixed z-40 flex outline-none",
                phone
                  ? "bg-surface pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
                  : docked
                    ? "shadow-pop"
                    : "rounded-2xl shadow-[0_24px_70px_-16px_rgb(0_0_0/0.35),0_4px_16px_-4px_rgb(0_0_0/0.12)]",
              )}
              onPointerDown={pressHeader}
              // Always attached: a drag must be able to end even if the window stopped floating under it.
              {...drag.handlers}
            >
              <div
                className={cn(
                  "relative flex min-w-0 flex-1 overflow-hidden bg-surface [&>*]:min-w-0 [&>*]:flex-1",
                  phone ? "" : docked ? "border-l border-line" : "rounded-2xl hairline",
                )}
              >
                {peek}
                {/* A grip over the top of whatever header the content has, so there is always something to drag. */}
                {layout.mode === "modal" && !phone && (
                  <div
                    data-peek-drag
                    aria-hidden="true"
                    className={cn(
                      "group/grip absolute inset-x-6 top-0 z-30 flex h-3 justify-center pt-1",
                      floating && "cursor-grab active:cursor-grabbing",
                    )}
                  >
                    <span className={cn("h-1 w-9 rounded-full bg-line-2 opacity-70 transition-opacity group-hover/grip:opacity-100", !floating && "hidden")} />
                  </div>
                )}
              </div>
              {docked && dockedWidth < container && (
                <ResizeHandle
                  label="Resize the issue panel"
                  width={dockedWidth}
                  min={sidebarWidthIn(0, container)}
                  max={sidebarWidthIn(Infinity, container)}
                  onResize={setDraftWidth}
                  onCommit={(width) => {
                    setDraftWidth(null);
                    if (width !== null) saveLayout({ sidebarWidth: sidebarWidthIn(width, container) });
                  }}
                  onReset={() => saveLayout({ sidebarWidth: peekDefaultWidth })}
                />
              )}
              {floating &&
                resizeEdges.map((edge) => (
                  <div
                    key={edge}
                    aria-hidden="true"
                    className={cn("absolute z-30 touch-none", edgeClass[edge])}
                    onPointerDown={startResize(edge)}
                  />
                ))}
            </div>
          </PeekWindowContext.Provider>,
          document.body,
        )}
    </div>
  );
}
