import { useEffect, useId, useState, type ReactNode } from "react";
import { Popover } from "../popover";
import { Icon } from "../icon";
import { cn } from "../cn";

export type PickerOption = {
  id: string;
  name: string;
  /** Drawn before the name: a status dot, an avatar, an icon. */
  mark?: ReactNode;
  /** A quiet word after the name, e.g. "deleted". */
  note?: string | undefined;
  disabled?: boolean | undefined;
};

/** Longer lists get a search box. */
const searchFrom = 8;

/**
 * One value out of a list, picked in a small panel: type to filter, arrows
 * and Enter to choose. The trigger shows the current choice and is styled by
 * the caller (a chip, a property row).
 */
export function OptionPicker({
  label,
  value,
  options,
  onChange,
  clearLabel,
  placeholder,
  searchPlaceholder = "Search…",
  disabled = false,
  width = 248,
  className = "",
  title,
  children,
}: {
  /** Names the control, e.g. "Assignee". */
  label: string;
  /** The chosen option's id, or null. */
  value: string | null;
  options: readonly PickerOption[];
  onChange: (id: string | null) => void;
  /** Adds a first row that clears the value, e.g. "No priority". */
  clearLabel?: string | undefined;
  /** Shown by the default trigger when nothing is chosen. */
  placeholder?: string | undefined;
  searchPlaceholder?: string | undefined;
  disabled?: boolean | undefined;
  width?: number | undefined;
  /** Classes of the trigger button. */
  className?: string | undefined;
  /** Tooltip of the trigger, for one that shows only an icon. */
  title?: string | undefined;
  /** The trigger's content; defaults to the chosen option's mark and name. */
  children?: ReactNode;
}) {
  const selected = value === null ? undefined : options.find((option) => option.id === value);
  return (
    <Popover
      label={label}
      triggerLabel={`${label}: ${selected?.name ?? clearLabel ?? placeholder ?? "not set"}`}
      disabled={disabled}
      width={width}
      className="p-0"
      triggerClassName={className}
      triggerTitle={title}
      trigger={
        children ?? (
          <>
            {selected?.mark}
            <span className={cn("truncate", !selected && "text-ink-3")}>{selected?.name ?? placeholder ?? clearLabel}</span>
          </>
        )
      }
    >
      {(close) => (
        <OptionList
          label={label}
          value={value}
          options={options}
          clearLabel={clearLabel}
          searchPlaceholder={searchPlaceholder}
          onPick={(id) => {
            if (id !== value) onChange(id);
            close();
          }}
        />
      )}
    </Popover>
  );
}

function OptionList({ label, value, options, clearLabel, searchPlaceholder, onPick }: {
  label: string;
  value: string | null;
  options: readonly PickerOption[];
  clearLabel?: string | undefined;
  searchPlaceholder: string;
  onPick: (id: string | null) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows: (PickerOption & { clear?: boolean })[] = [
    ...(clearLabel ? [{ id: "", name: clearLabel, clear: true }] : []),
    ...options,
  ].filter((row) => words.every((word) => row.name.toLowerCase().includes(word)));
  const chosen = rows.findIndex((row) => (row.clear ? value === null : row.id === value));
  // The row the keyboard is on; it starts on the current choice.
  const [active, setActive] = useState<number | null>(null);
  const firstEnabled = rows.findIndex((row) => !row.disabled);
  const current = active !== null && active < rows.length ? active : words.length || chosen < 0 ? firstEnabled : chosen;
  useEffect(() => {
    if (current >= 0) document.getElementById(`${id}-${current}`)?.scrollIntoView({ block: "nearest" });
  }, [id, current]);
  // A short list shows the box once something is typed, so a filter is never applied out of sight.
  const searchable = options.length >= searchFrom || query.length > 0;
  const step = (from: number, by: 1 | -1) => {
    for (let moved = 1; moved <= rows.length; moved++) {
      const next = (from + by * moved + rows.length * moved) % rows.length;
      if (!rows[next]!.disabled) return next;
    }
    return from;
  };
  const pick = (index: number) => {
    const row = rows[index];
    if (row && !row.disabled) onPick(row.clear ? null : row.id);
  };
  return (
    <div className="flex max-h-[inherit] flex-col">
      <div className={cn("flex items-center gap-2.5 px-3", searchable ? "h-10 hairline-b" : "h-0 overflow-hidden")}>
        <Icon name="search" size={14} className="shrink-0 text-ink-3" />
        {/* Always there, so the keyboard works the same in short lists; only shown for long ones. */}
        <input
          role="combobox"
          aria-label={`Search ${label.toLowerCase()}`}
          aria-expanded="true"
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={current >= 0 ? `${id}-${current}` : undefined}
          placeholder={searchPlaceholder}
          value={query}
          className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
          onChange={(event) => { setQuery(event.target.value); setActive(null); }}
          onKeyDown={(event) => {
            // Arrows and Enter belong to the IME while it composes.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && rows.length) {
              event.preventDefault();
              setActive(step(current < 0 ? (event.key === "ArrowDown" ? -1 : 0) : current, event.key === "ArrowDown" ? 1 : -1));
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (current >= 0) pick(current);
            }
          }}
        />
      </div>
      <div id={id} role="listbox" aria-label={label} className="flex min-h-0 flex-col overflow-y-auto p-1">
        {rows.map((row, index) => {
          const selected = row.clear ? value === null : row.id === value;
          return (
            <div
              key={row.clear ? "\u0000clear" : row.id}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === current}
              aria-checked={selected}
              aria-disabled={row.disabled}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm text-ink aria-selected:bg-surface-2 aria-disabled:cursor-default aria-disabled:opacity-50"
              onMouseMove={() => { if (index !== current && !row.disabled) setActive(index); }}
              // Focus stays in the search box.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(index)}
            >
              <span className="grid w-4 shrink-0 place-items-center">{row.mark}</span>
              <span className={cn("min-w-0 flex-1 truncate", row.clear && "text-ink-2")}>{row.name}</span>
              {row.note && <span className="shrink-0 text-xs text-ink-3">{row.note}</span>}
              {selected && <Icon name="check" size={14} className="shrink-0 text-ink-2" />}
            </div>
          );
        })}
        {!rows.length && <p className="px-2.5 py-4 text-center text-sm text-ink-3">Nothing matches “{query.trim()}”</p>}
      </div>
    </div>
  );
}
