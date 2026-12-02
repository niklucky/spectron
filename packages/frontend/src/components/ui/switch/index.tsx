import { cn } from "../cn";

/**
 * On or off, applied the moment it is flipped. For a choice that waits for
 * Save, use a checkbox; for a few equal choices, Segmented.
 */
export function Switch({
  checked,
  onChange,
  label,
  id,
  describedBy,
  disabled = false,
  className = "",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name: what is on or off. */
  label: string;
  /** For a visible `<label htmlFor>`: clicking it flips the switch. */
  id?: string | undefined;
  /** The element that explains what on and off mean. */
  describedBy?: string | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      id={id}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-[34px] shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50",
        checked ? "bg-accent" : "bg-line-2",
        className,
      )}
    >
      <span
        className={cn(
          "absolute left-0.5 size-4 rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.25)] transition-transform",
          checked && "translate-x-[14px]",
        )}
      />
    </button>
  );
}
