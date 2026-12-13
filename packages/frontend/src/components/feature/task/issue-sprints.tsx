import { useId, useRef, useState } from "react";
import { compareSprints, type Sprint } from "@spectron/shared";
import { Icon } from "../../ui/icon";
import { cn } from "../../ui/cn";
import { sprintPeriod, sprintStateLabel } from "../sprint/sprint-format";

/** Closed sprints offered before anything is typed; typing searches all of them. */
const RECENT_CLOSED = 4;
const MATCHES = 30;

/** A dot for the sprint's state: filled while it runs, a ring while planned, faint once closed. */
export function SprintDot({ state, className = "" }: { state: Sprint["state"]; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2 shrink-0 rounded-full", className)}
      style={state === "active" ? { background: "var(--sp-accent)" } : state === "planned" ? { boxShadow: "inset 0 0 0 1.5px var(--sp-ink-3)" } : { background: "var(--sp-ink-faint)" }}
    />
  );
}

/**
 * The sprints an issue is in, with a combobox to add it to another. Open
 * sprints show first; a long history of closed ones folds into one chip.
 */
export function IssueSprints({ sprints, selected, disabled, onChange }: {
  sprints: Sprint[];
  selected: string[];
  disabled: boolean;
  onChange: (ids: string[]) => Promise<void>;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [saving, setSaving] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [error, setError] = useState("");
  const live = sprints.filter(sprint => !sprint.deletedAt);
  const chosen = selected
    .map(sprintId => sprints.find(sprint => sprint.id === sprintId))
    .filter((sprint): sprint is Sprint => !!sprint)
    .sort(compareSprints);
  const current = chosen.filter(sprint => sprint.state !== "closed");
  const closed = chosen.filter(sprint => sprint.state === "closed");
  const folded = closed.length > 2 && !showClosed;
  const text = query.trim().toLowerCase();
  const candidates = live.filter(sprint => !selected.includes(sprint.id)).sort(compareSprints);
  const available = text
    ? candidates.filter(sprint => sprint.name.toLowerCase().includes(text)).slice(0, MATCHES)
    : [...candidates.filter(sprint => sprint.state !== "closed"), ...candidates.filter(sprint => sprint.state === "closed").slice(0, RECENT_CLOSED)];
  const activeIndex = Math.min(active, Math.max(0, available.length - 1));
  async function save(ids: string[]) {
    if (saving || disabled) return;
    setSaving(true);
    setError("");
    try { await onChange([...new Set(ids)]); setQuery(""); setActive(0); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save sprints."); }
    finally { setSaving(false); input.current?.focus(); }
  }
  const option = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-ink hover:bg-surface-2 aria-selected:bg-surface-2";
  const chip = (sprint: Sprint) => (
    <span
      key={sprint.id}
      title={[sprintStateLabel[sprint.state], sprintPeriod(sprint)].filter(Boolean).join(" · ")}
      className={cn(
        "inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full pr-1.5 pl-2 text-xs font-medium hairline",
        sprint.state === "active" ? "bg-accent-soft text-accent-ink" : sprint.state === "planned" ? "text-ink" : "text-ink-3",
      )}
    >
      <SprintDot state={sprint.state} />
      <span className="truncate">{sprint.name}</span>
      {!disabled && (
        <button type="button" aria-label={`Remove from sprint ${sprint.name}`} title="Remove from sprint" disabled={saving} className="grid size-3.5 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-black/10 hover:text-ink" onClick={() => void save(selected.filter(sprintId => sprintId !== sprint.id))}>
          <Icon name="close" size={10} strokeWidth={2.5} />
        </button>
      )}
    </span>
  );
  return (
    <div
      className="relative flex min-w-0 flex-wrap items-center gap-1"
      onClick={event => { if (event.target === event.currentTarget) input.current?.focus(); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    >
      {current.map(chip)}
      {folded ? (
        <button type="button" className="inline-flex h-[22px] items-center rounded-full px-2 text-xs font-medium text-ink-3 hairline hover:text-ink" aria-expanded={false} onClick={() => setShowClosed(true)}>
          {closed.length} closed
        </button>
      ) : closed.map(chip)}
      {disabled && !chosen.length && <span className="text-sm text-ink-2">None</span>}
      {!disabled && (
        <div className="relative min-w-20 flex-1">
          <input
            ref={input}
            role="combobox"
            aria-label="Add to sprint"
            placeholder={chosen.length ? "Add…" : "Add to sprint…"}
            value={query}
            disabled={saving}
            aria-expanded={open}
            aria-controls={id}
            aria-autocomplete="list"
            aria-activedescendant={open && available.length ? `${id}-${activeIndex}` : undefined}
            className="h-[22px] w-full min-w-0 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
            onFocus={() => setOpen(true)}
            onChange={event => { setQuery(event.target.value); setActive(0); setOpen(true); }}
            onKeyDown={event => {
              if (event.key === "Escape" && open) { setOpen(false); event.stopPropagation(); }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault(); setOpen(true);
                setActive(Math.max(0, Math.min(available.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1))));
              }
              if (event.key === "Enter") {
                event.preventDefault();
                if (open && available[activeIndex]) void save([...selected, available[activeIndex]!.id]);
                else setOpen(true);
              }
            }}
          />
          {open && (
            <div id={id} role="listbox" aria-label="Sprints" className="absolute top-full left-0 z-20 mt-1 max-h-72 w-72 max-w-[calc(100vw-32px)] overflow-auto rounded-xl bg-surface p-1 shadow-pop hairline">
              {available.map((sprint, index) => (
                <button type="button" role="option" aria-selected={index === activeIndex} id={`${id}-${index}`} key={sprint.id} className={option} onMouseDown={event => event.preventDefault()} onClick={() => void save([...selected, sprint.id])} disabled={saving}>
                  <SprintDot state={sprint.state} />
                  <span className={cn("min-w-0 flex-1 truncate", sprint.state === "closed" && "text-ink-2")}>{sprint.name}</span>
                  <span className="shrink-0 text-xs text-ink-3">{sprint.state === "closed" ? "Closed" : sprintPeriod(sprint) || sprintStateLabel[sprint.state]}</span>
                </button>
              ))}
              {!available.length && <p className="px-2 py-1.5 text-sm text-ink-3">{text ? "No matching sprints" : live.length ? "No other sprints" : "Create sprints in the project’s Sprints tab."}</p>}
              {!text && candidates.filter(sprint => sprint.state === "closed").length > RECENT_CLOSED && <p className="px-2 pt-1.5 pb-1 text-xs text-ink-3">Type to find an older sprint.</p>}
            </div>
          )}
        </div>
      )}
      {error && <span role="alert" className="w-full text-xs text-bad">{error}</span>}
    </div>
  );
}
