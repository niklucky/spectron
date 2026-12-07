import { useEffect, useId, useRef, type ReactNode } from "react";
import { cn } from "../cn";
import { Icon, type IconName } from "../icon";
import { usePhone } from "../../../hooks/use-phone";

/**
 * A panel that rises from the bottom edge, for choices made on a phone: where
 * to go, where to move a card. Built on the native <dialog>, so focus stays
 * inside it; Escape, a tap outside or its Close button puts it away. It belongs
 * to the phone layout: when the window grows out of it, the sheet reports itself
 * closed, since whatever opened it is no longer on screen.
 */
export function Sheet({
  title,
  label,
  children,
  onClose,
}: {
  /** Shown at the top; leave out for a bare list and pass `label` instead. */
  title?: ReactNode;
  /** Names the sheet for assistive technology when there is no title. */
  label?: string | undefined;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // A tap outside closes the sheet only when it also began outside: the tap that opened
  // the sheet (a long press, say) can end over the backdrop and must not close it again.
  const pressedOutside = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const phone = usePhone();
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (!phone) close.current();
  }, [phone]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : label}
      className="fixed inset-x-0 top-auto bottom-0 m-0 max-h-[85dvh] w-full max-w-none flex-col overflow-hidden rounded-t-2xl border-0 bg-surface p-0 text-ink shadow-pop backdrop:bg-black/35 open:flex"
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pressedOutside.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && pressedOutside.current) onClose();
        pressedOutside.current = false;
      }}
    >
      <div className="relative flex min-h-0 flex-1 flex-col pb-[env(safe-area-inset-bottom)]">
        <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-line-2" />
        {title && (
          <h2 id={titleId} className="flex min-w-0 shrink-0 items-center gap-2 pt-3 pr-14 pb-1 pl-5 text-base font-semibold">
            {title}
          </h2>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2">{children}</div>
        {/* After the choices, so the sheet opens with focus on the first of them; drawn in the corner. */}
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="absolute top-3 right-3 grid size-9 place-items-center rounded-md text-ink-3 active:bg-surface-3"
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </dialog>
  );
}

/** One choice in a sheet: a row tall enough for a thumb. */
export function SheetItem({
  label,
  icon,
  mark,
  hint,
  checked = false,
  danger = false,
  disabled = false,
  onSelect,
}: {
  label: string;
  icon?: IconName | undefined;
  /** Custom leading mark, e.g. a ProjectMark or a status dot. */
  mark?: ReactNode;
  hint?: string | undefined;
  /** The current choice. */
  checked?: boolean | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-current={checked || undefined}
      onClick={onSelect}
      className={cn(
        "flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-left text-md active:bg-surface-2 disabled:opacity-45",
        danger ? "text-bad" : "text-ink",
      )}
    >
      <span className="grid w-5 shrink-0 place-items-center">
        {mark ?? (icon && <Icon name={icon} size={17} className={danger ? "text-bad" : "text-ink-2"} />)}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 text-sm text-ink-3 tabular-nums">{hint}</span>}
      {checked && <Icon name="check" size={16} className="shrink-0 text-ink-2" />}
    </button>
  );
}

/** A hairline between groups of choices. */
export function SheetSeparator() {
  return <div role="separator" className="mx-3 my-1.5 h-px bg-line-soft" />;
}
