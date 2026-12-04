import { useCallback, useRef, useState } from "react";
import type { IssueSettings } from "@spectron/shared";
import { Icon } from "../../ui/icon";
import { cn } from "../../ui/cn";
import { OptionMark } from "../../ui/option";
import { OptionPicker, type PickerOption } from "../../ui/picker";

const copy = {
  type: { label: "Type", clear: "No type" },
  priority: { label: "Priority", clear: "No priority" },
} as const;

/**
 * An issue's type or priority as a bare icon on a card or a list row; a click
 * opens the list to change it. The new value shows at once and the old one
 * comes back if saving fails (the caller reports why).
 *
 * Sits inside clickable cards, so its clicks and keys stop here.
 */
export function IssueOptionButton({
  kind,
  settings,
  value,
  onChange,
  disabled = false,
  size = 14,
  className = "",
}: {
  kind: "type" | "priority";
  settings: IssueSettings | undefined;
  value: string | null | undefined;
  /** Saves the choice; rejects when it could not be saved. Without it the icon is read-only. */
  onChange?: ((id: string | null) => Promise<void>) | undefined;
  disabled?: boolean | undefined;
  size?: number | undefined;
  /** Classes of the trigger, e.g. to show an empty value only on hover. */
  className?: string | undefined;
}) {
  // The latest choice being saved: undefined when none is.
  const [pending, setPending] = useState<string | null | undefined>(undefined);
  const latest = useRef(0);
  const current = pending !== undefined ? pending : (value ?? null);
  const all = (kind === "type" ? settings?.issueTypes : settings?.priorities) ?? [];
  const chosen = all.find((option) => option.id === current);
  const { label, clear } = copy[kind];
  const mark = chosen ? (
    <OptionMark kind={kind} option={chosen} size={size} />
  ) : kind === "type" ? (
    <Icon name="layers" size={size} className="text-ink-3" />
  ) : (
    <OptionMark kind="priority" option={{ color: null, icon: "bars-0" }} size={size} className="text-ink-3" />
  );
  const title = `${label}: ${chosen?.name ?? "none"}`;
  const trigger = cn(
    "-m-0.5 inline-grid shrink-0 place-items-center rounded p-0.5 transition-colors",
    "hover:bg-[color-mix(in_srgb,var(--sp-ink)_9%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--sp-ink)_9%,transparent)]",
    className,
  );
  if (!onChange || !settings)
    return chosen ? (
      <span className={cn("inline-grid shrink-0 place-items-center", className)} title={title}>
        {mark}
      </span>
    ) : null;
  const options: PickerOption[] = all
    .filter((option) => !option.deletedAt || option.id === current)
    .map((option) => ({
      id: option.id,
      name: option.name,
      note: option.deletedAt ? "deleted" : undefined,
      mark: <OptionMark kind={kind} option={option} />,
    }));
  return (
    // Keeps the card or row under it from opening; the panel is inside this subtree too.
    <span data-card-control className="inline-flex shrink-0" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      <OptionPicker
        label={label}
        value={current}
        options={options}
        clearLabel={clear}
        disabled={disabled}
        width={220}
        className={trigger}
        title={title}
        onChange={(id) => {
          const request = ++latest.current;
          setPending(id);
          onChange(id)
            .catch(() => {})
            // An earlier save settling must not hide a later choice still on its way.
            .finally(() => { if (request === latest.current) setPending(undefined); });
        }}
      >
        {mark}
      </OptionPicker>
    </span>
  );
}

/**
 * Runs a card's or row's saves one after another, each through the latest
 * `onUpdate`: it carries the issue as last saved, so a second pick made while
 * the first is saving does not reuse the first one's `updatedAt` and conflict.
 */
export function useSerialUpdate<T>(onUpdate: ((fields: T) => Promise<void>) | undefined) {
  const current = useRef(onUpdate);
  current.current = onUpdate;
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const run = useCallback((fields: T): Promise<void> => {
    const next = queue.current.catch(() => {}).then(() => current.current?.(fields));
    queue.current = next;
    return next;
  }, []);
  return onUpdate ? run : undefined;
}
