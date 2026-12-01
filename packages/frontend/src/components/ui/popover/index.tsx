import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode, type ToggleEvent } from "react";
import { cn } from "../cn";

const panelClass = "m-0 overflow-y-auto rounded-xl border-0 bg-surface p-2 text-ink shadow-pop hairline";

/**
 * A native `popover="auto"` panel placed under (or above) an anchor. Light
 * dismiss comes from the browser. It closes on scroll and resize instead of
 * drifting from its anchor, and Escape returns focus to the anchor.
 */
export function useAnchoredPanel(width: number) {
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const escaped = useRef(false);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});

  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (!(event.target instanceof Node && panel.current?.contains(event.target))) panel.current?.hidePopover();
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

  /** Measures `element` and positions the panel against it. */
  const place = (element: HTMLElement) => {
    anchor.current = element;
    const rect = element.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const flip = below < 260 && above > below;
    // Every offset is explicit: the popover UA style is `inset: 0`.
    setPosition({
      left,
      right: "auto",
      width,
      top: flip ? "auto" : rect.bottom + 6,
      bottom: flip ? window.innerHeight - rect.top + 6 : "auto",
      maxHeight: Math.max(160, flip ? above : below),
    });
  };

  return {
    open,
    place,
    /** Opens the panel against `element`, for anchors that are not buttons. */
    show(element: HTMLElement) {
      place(element);
      panel.current?.showPopover();
    },
    /**
     * Closes the panel and returns focus to its anchor. Pass false when focus
     * has already moved elsewhere and should stay there.
     */
    close(restoreFocus = true) {
      panel.current?.hidePopover();
      if (restoreFocus) anchor.current?.focus();
    },
    panelProps: {
      ref: panel,
      popover: "auto" as const,
      style: { ...position, position: "fixed" } as CSSProperties,
      onKeyDown: (event: { key: string }) => {
        if (event.key === "Escape") escaped.current = true;
      },
      onToggle: (event: ToggleEvent<HTMLDivElement>) => {
        const shown = event.newState === "open";
        setOpen(shown);
        if (shown) requestAnimationFrame(() => firstFocus(panel.current)?.focus());
        else if (escaped.current) anchor.current?.focus();
        escaped.current = false;
      },
    },
  };
}

/**
 * Where focus starts in a panel: the first group's Tab stop (its pressed
 * choice), else the first enabled menu item, else the first tabbable control.
 */
function firstFocus(panel: HTMLElement | null) {
  if (!panel) return null;
  const tabbable = (element: HTMLElement) => element.tabIndex >= 0;
  const groupStop = panel.querySelector<HTMLElement>("[role=group] button:not(:disabled)[tabindex='0']");
  if (groupStop) return groupStop;
  const item = panel.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)");
  if (item) return item;
  return [...panel.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")].find(tabbable) ?? null;
}

/** Panel styles shared by anchored panels. */
export const popoverPanelClass = panelClass;

/**
 * Button that opens an anchored panel. `children` receives `close`.
 */
export function Popover({
  label,
  trigger,
  triggerLabel,
  triggerClassName = "",
  triggerTitle,
  disabled = false,
  width = 248,
  className = "",
  children,
}: {
  /** Names the panel. */
  label: string;
  trigger: ReactNode;
  /** Names the trigger button; defaults to `label`. */
  triggerLabel?: string | undefined;
  triggerClassName?: string | undefined;
  triggerTitle?: string | undefined;
  disabled?: boolean | undefined;
  width?: number | undefined;
  className?: string | undefined;
  children: (close: (restoreFocus?: boolean) => void) => ReactNode;
}) {
  const id = useId();
  const panel = useAnchoredPanel(width);
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={panel.open}
        aria-label={triggerLabel ?? label}
        title={triggerTitle}
        className={triggerClassName}
        onClick={(event) => {
          if (!panel.open) panel.place(event.currentTarget);
        }}
      >
        {trigger}
      </button>
      <div {...panel.panelProps} id={id} role="dialog" aria-label={label} className={cn(panelClass, className)}>
        {panel.open && children(panel.close)}
      </div>
    </>
  );
}
