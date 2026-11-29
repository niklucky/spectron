import {
  Fragment,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import { Icon } from "../icon";
import { cn } from "../cn";

export type MenuItem = {
  label: string;
  onSelect: () => void;
  icon?: ComponentProps<typeof Icon>["name"] | undefined;
  danger?: boolean | undefined;
  hint?: string | undefined;
  /** Draws a divider above the item. */
  separator?: boolean | undefined;
};

/**
 * Small action menu on the native Popover API. `trigger` replaces the default
 * icon button when a custom control should open the menu.
 */
export function Menu({
  label,
  items,
  icon = "more",
  disabled = false,
  compact = false,
  className = "",
  trigger,
  align = "start",
  placement = "auto",
  active = false,
  onOpenChange,
}: {
  label: string;
  icon?: ComponentProps<typeof Icon>["name"] | undefined;
  disabled?: boolean | undefined;
  compact?: boolean;
  className?: string | undefined;
  items: MenuItem[];
  trigger?: ReactNode;
  align?: "start" | "end" | undefined;
  /** `top` opens above the trigger; `auto` does so only when there is no room below. */
  placement?: "auto" | "top" | "bottom" | undefined;
  /** Highlights the default icon trigger, like `IconButton active`. */
  active?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<CSSProperties>({ top: 0, bottom: "auto", left: 0, right: "auto" });
  const [open, setOpen] = useState(false);
  const width = 220;
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        ref={triggerRef}
        className={cn(
          !trigger &&
            "inline-grid size-7 shrink-0 place-items-center rounded-md transition-colors disabled:opacity-40",
          !trigger && !active && "text-ink-2 hover:not-disabled:bg-surface-3 hover:not-disabled:text-ink",
          !trigger && active && "bg-accent-soft text-accent-ink",
          open && !trigger && !active && "bg-surface-3 text-ink",
          className,
        )}
        aria-label={label}
        title={trigger ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          const rect = triggerRef.current!.getBoundingClientRect();
          const height = items.length * 36 + items.filter((item) => item.separator).length * 9 + 8;
          const above =
            placement === "top" ||
            (placement === "auto" &&
              rect.bottom + 6 + height > window.innerHeight &&
              rect.top - 6 - height >= 0);
          const left = Math.max(
            8,
            Math.min(
              align === "end" ? rect.right - width : rect.left,
              window.innerWidth - width - 8,
            ),
          );
          // Every offset is set explicitly: the popover UA style is `inset: 0`,
          // and an offset React merely removes would fall back to it.
          setPosition(
            above
              ? { top: "auto", bottom: window.innerHeight - rect.top + 6, left, right: "auto" }
              : {
                  top: Math.min(rect.bottom + 6, window.innerHeight - height - 16),
                  bottom: "auto",
                  left,
                  right: "auto",
                },
          );
          ref.current?.togglePopover();
        }}
      >
        {trigger ?? <Icon name={icon} />}
      </button>
      <div
        ref={ref}
        id={id}
        popover="auto"
        role="menu"
        aria-label={label}
        className="m-0 rounded-xl border-0 bg-surface p-1 text-ink shadow-pop hairline"
        style={{ ...position, width, position: "fixed" }}
        onToggle={(event) => {
          const shown = event.newState === "open";
          setOpen(shown);
          onOpenChange?.(shown);
          if (shown)
            ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
        }}
        onKeyDown={(event) => {
          const buttons = Array.from(ref.current!.querySelectorAll("button"));
          const index = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            buttons[
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : (index +
                      (event.key === "ArrowDown" ? 1 : -1) +
                      buttons.length) %
                    buttons.length
            ]?.focus();
          }
          if (event.key === "Escape") {
            ref.current?.hidePopover();
            triggerRef.current?.focus();
          }
        }}
      >
        {items.map((item) => (
          <Fragment key={item.label}>
          {item.separator && <div role="separator" className="mx-2.5 my-1 h-px bg-line-soft" />}
          <button
            type="button"
            role="menuitem"
            className={cn(
              "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none",
              compact ? "text-compact" : "text-base",
              item.danger ? "text-bad" : "text-ink",
            )}
            onClick={() => {
              ref.current?.hidePopover();
              item.onSelect();
            }}
          >
            {item.icon && (
              <Icon
                name={item.icon}
                size={15}
                className={item.danger ? "text-bad" : "text-ink-2"}
              />
            )}
            <span className="flex-1 truncate">{item.label}</span>
            {item.hint && (
              <span className="text-xs text-ink-3 tabular-nums">{item.hint}</span>
            )}
          </button>
          </Fragment>
        ))}
      </div>
    </>
  );
}
