import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "../cn";

/**
 * Anchored panel on the native Popover API: light dismiss, Escape and focus
 * return come from the browser. It closes on scroll and resize instead of
 * drifting from its trigger. `children` receives `close`.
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
  children: (close: () => void) => ReactNode;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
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

  const close = () => {
    panel.current?.hidePopover();
    button.current?.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        disabled={disabled}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerLabel ?? label}
        title={triggerTitle}
        className={triggerClassName}
        onClick={() => {
          if (open) return;
          const rect = button.current!.getBoundingClientRect();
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
        }}
      >
        {trigger}
      </button>
      <div
        ref={panel}
        id={id}
        popover="auto"
        role="dialog"
        aria-label={label}
        style={{ ...position, position: "fixed" }}
        className={cn("m-0 overflow-y-auto rounded-xl border-0 bg-surface p-2 text-ink shadow-pop hairline", className)}
        onToggle={(event) => {
          const shown = event.newState === "open";
          setOpen(shown);
          if (shown)
            requestAnimationFrame(() =>
              panel.current
                ?.querySelector<HTMLElement>("[aria-checked=true], [aria-pressed=true], button, input")
                ?.focus(),
            );
        }}
      >
        {open && children(close)}
      </div>
    </>
  );
}
