import { IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { cn } from "../../ui/cn";

/** Toolbar search that narrows a view as it is typed. Quiet until used: it widens on focus and stays wide while it holds a query. */
export function QuickSearch({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  /** What is searched, for screen readers: "Search issues on the board". */
  label: string;
}) {
  return (
    <label
      className={cn(
        "flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-0.5 pl-2 text-ink-3 transition-[width,background-color] hover:bg-surface-2 focus-within:bg-surface-2 focus-within:text-ink-2",
        value ? "w-[min(260px,45vw)] bg-surface-2" : "w-[min(150px,32vw)] focus-within:w-[min(260px,45vw)]",
      )}
    >
      <Icon name="search" size={13} />
      <input
        type="search"
        placeholder="Quick search"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          // First Escape clears the query, the next one leaves the field.
          if (value) onChange("");
          else event.currentTarget.blur();
        }}
        className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
      />
      {value && <IconButton icon="close" label="Clear search" size="sm" onClick={() => onChange("")} />}
    </label>
  );
}
