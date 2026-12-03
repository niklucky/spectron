import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { IssueSettings, IssueSummary } from "@spectron/shared";
import { Popover } from "../../ui/popover";
import { Icon } from "../../ui/icon";
import { StatusDot } from "../../ui/status";
import { cn } from "../../ui/cn";

const RECENT = 5;
const RESULTS = 8;
/** Row key of "Remove parent"; issue ids are never empty. */
const REMOVE = "";

/** The issue and its descendants: making any of them the parent would form a cycle. */
export function descendantsOf(id: string, issues: IssueSummary[]) {
  const invalid = new Set([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of issues)
      if (candidate.parentId && invalid.has(candidate.parentId) && !invalid.has(candidate.id)) {
        invalid.add(candidate.id);
        changed = true;
      }
  }
  return invalid;
}

const activity = (issue: IssueSummary) =>
  issue.readState?.activityAt && issue.readState.activityAt > issue.updatedAt ? issue.readState.activityAt : issue.updatedAt;

type Match = { issue: IssueSummary; snippet: string | null };
/** What the picker needs of the issue whose parent is chosen. A new issue has no id yet: pass "". */
type ChildIssue = Pick<IssueSummary, "id" | "projectId" | "parentId">;

/**
 * Issues of the same project that can parent `issue`. With no query: the most
 * recently active ones. With a query: every word must appear in the key, title
 * or description; key hits rank first, then title hits, then the most recent.
 */
function parentMatches(issue: ChildIssue, issues: IssueSummary[], query: string): Match[] {
  const invalid = descendantsOf(issue.id, issues);
  const candidates = issues
    .filter(i => i.projectId === issue.projectId && !i.deletedAt && !invalid.has(i.id))
    .sort((a, b) => activity(b).localeCompare(activity(a)));
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return candidates.slice(0, RECENT).map(i => ({ issue: i, snippet: null }));
  const scored: (Match & { score: number })[] = [];
  for (const candidate of candidates) {
    const key = candidate.key.toLowerCase();
    const title = candidate.title.toLowerCase();
    const description = candidate.description.toLowerCase();
    if (!words.every(word => key.includes(word) || title.includes(word) || description.includes(word))) continue;
    const exactKey = words.length === 1 && (key === words[0] || key.endsWith(`-${words[0]}`));
    const inHeader = words.every(word => key.includes(word) || title.includes(word));
    scored.push({
      issue: candidate,
      score: exactKey ? 0 : inHeader ? 1 : 2,
      snippet: inHeader ? null : snippetOf(candidate.description, words),
    });
  }
  // Array sort is stable: ties keep the recency order.
  return scored.sort((a, b) => a.score - b.score).slice(0, RESULTS);
}

/** A short line of the description around the first query word it contains. */
function snippetOf(description: string, words: string[]) {
  const text = description.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  const at = Math.max(0, ...words.map(word => lower.indexOf(word)).filter(index => index >= 0).slice(0, 1));
  // Start on a word boundary a little before the match.
  const space = text.lastIndexOf(" ", Math.max(0, at - 24));
  const start = at > 24 && space >= 0 ? space + 1 : 0;
  return `${start ? "…" : ""}${text.slice(start, start + 120)}`;
}

/**
 * The Parent property: shows the parent and opens a search over this
 * project's issues to change it. Saving happens on pick; the panel stays open
 * with its query, and shows the error, until the save succeeds. An error that
 * arrives after the panel was dismissed shows under the property instead.
 */
export function ParentIssuePicker({ issue, issues, settings, disabled, busy, onChange, onOpen }: {
  issue: ChildIssue;
  issues: IssueSummary[];
  settings: IssueSettings;
  disabled?: boolean | undefined;
  /** The owner is saving this issue; picks wait. It outlives this picker, e.g. across drawer remounts. */
  busy?: boolean | undefined;
  /** Saves the parent; rejects with the reason it failed. */
  onChange: (parentId: string | null) => Promise<void>;
  /** Opens the parent; leave out where that would lose work in progress (the issue form). */
  onOpen?: ((parent: IssueSummary) => void) | undefined;
}) {
  const parent = issue.parentId ? issues.find(i => i.id === issue.parentId) : undefined;
  const parentState = parent && settings.states.find(s => s.id === parent.stateId);
  // Lives here, not in the panel, so closing and reopening mid-save can't start a second save.
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  // Also kept here, so a failure is still reported if the panel closed while saving.
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const save = async (parentId: string | null) => {
    if (savingRef.current || busy) return false;
    if (parentId === issue.parentId) return true;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try { await onChange(parentId); return true; }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update parent."); return false; }
    finally { savingRef.current = false; setSaving(false); }
  };
  return (
    <span className="flex min-w-0 flex-col items-start gap-0.5">
    <span className="group/parent flex min-w-0 max-w-full items-center gap-0.5">
      <Popover
        label="Set parent issue"
        triggerLabel={parent ? `Parent: ${parent.key} ${parent.title}. Change parent` : "Add parent issue"}
        disabled={disabled}
        width={380}
        className="p-0"
        // The negative margin makes the row 6px narrower than the button may be.
        triggerClassName="-ml-1.5 flex h-6 min-w-0 max-w-[calc(100%+0.375rem)] items-center gap-1.5 rounded-md px-1.5 text-sm font-medium text-ink hover:not-disabled:bg-surface-2 aria-expanded:bg-surface-2 disabled:opacity-60"
        trigger={parent ? (
          <>
            <StatusDot trigger={parentState?.trigger ?? "opened"} color={parentState?.color} size={7} className="shrink-0" />
            <span className="mono shrink-0 text-xs font-normal text-ink-3">{parent.key}</span>
            <span className="truncate">{parent.title}</span>
          </>
        ) : <span className="font-normal text-ink-3">Add parent</span>}
      >
        {close => (
          <ParentSearch
            issue={issue}
            issues={issues}
            settings={settings}
            saving={saving || !!busy}
            error={error}
            onMount={setOpen}
            onPick={save}
            onDone={close}
          />
        )}
      </Popover>
      {parent && onOpen && (
        <button
          type="button"
          aria-label={`Open parent ${parent.key}`}
          title="Open parent"
          className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 opacity-0 hover:bg-surface-2 hover:text-ink focus-visible:opacity-100 group-hover/parent:opacity-100"
          onClick={() => onOpen(parent)}
        >
          <Icon name="arrow-right" size={13} />
        </button>
      )}
    </span>
    {error && !open && <span role="alert" className="text-xs text-bad">{error}</span>}
    </span>
  );
}

function ParentSearch({ issue, issues, settings, saving, error, onMount, onPick, onDone }: {
  issue: ChildIssue;
  issues: IssueSummary[];
  settings: IssueSettings;
  saving: boolean;
  error: string;
  /** Called with true on mount and false on unmount, so the picker knows the panel is open. */
  onMount: (mounted: boolean) => void;
  /** Resolves true once the parent is saved (or unchanged); false if it failed or a save is already running. */
  onPick: (parentId: string | null) => Promise<boolean>;
  onDone: (restoreFocus: boolean) => void;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  // The active row by key, so live updates to the list can't move it onto
  // another row. null, or a key no longer listed: the first match is active.
  // "Remove parent" is never active by default: Enter on a search with no
  // matches does nothing.
  const [active, setActive] = useState<string | null>(null);
  // Only the panel that started a save closes when it succeeds; a panel
  // reopened in the meantime stays open.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    onMount(true);
    return () => { mounted.current = false; onMount(false); };
  }, [onMount]);
  const matches = useMemo(() => parentMatches(issue, issues, query), [issue, issues, query]);
  // "Remove parent" is the last row while the issue has one.
  const keys = [...matches.map(m => m.issue.id), ...(issue.parentId ? [REMOVE] : [])];
  const activeIndex = active === null ? -1 : keys.indexOf(active);
  const current = activeIndex >= 0 ? activeIndex : matches.length ? 0 : -1;
  useEffect(() => {
    if (current >= 0) document.getElementById(`${id}-${current}`)?.scrollIntoView({ block: "nearest" });
  }, [id, current]);
  const searching = !!query.trim();
  const choose = async (index: number) => {
    if (saving) return;
    const key = keys[index];
    if (key === undefined) return;
    // Focus may have left with Tab while saving; only then leave it where it is.
    if (await onPick(key === REMOVE ? null : key) && mounted.current) onDone(!!root.current?.contains(document.activeElement));
  };
  const option = "flex cursor-pointer gap-2.5 rounded-lg px-2.5 text-sm aria-selected:bg-surface-2 aria-disabled:cursor-default aria-disabled:opacity-60";
  return (
    <div ref={root} className="flex flex-col">
      <div className="flex h-11 items-center gap-2.5 px-3.5 hairline-b">
        <Icon name="search" size={15} className="shrink-0 text-ink-3" />
        <input
          role="combobox"
          aria-label="Search issues"
          aria-expanded="true"
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={current >= 0 ? `${id}-${current}` : undefined}
          placeholder="Search by key, title or description…"
          value={query}
          className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
          onChange={event => { setQuery(event.target.value); setActive(null); }}
          onKeyDown={event => {
            // Arrows and Enter belong to the IME while it composes.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const down = event.key === "ArrowDown";
              const rows = keys.length;
              if (rows) setActive(keys[current < 0 ? (down ? 0 : rows - 1) : (current + (down ? 1 : rows - 1)) % rows]!);
            } else if (event.key === "Enter" && current >= 0) {
              event.preventDefault();
              void choose(current);
            }
          }}
        />
      </div>
      {error && <p role="alert" className="px-3.5 py-2 text-xs text-bad hairline-b">{error}</p>}
      <div id={id} role="listbox" aria-label={searching ? "Matching issues" : "Recent issues"} aria-busy={saving} className="flex flex-col p-1.5">
        {!searching && !!matches.length && <div className="label-caps px-2.5 pt-1 pb-1.5">Recent</div>}
        {matches.map(({ issue: candidate, snippet }, index) => {
          const state = settings.states.find(s => s.id === candidate.stateId);
          const selected = candidate.id === issue.parentId;
          const done = state?.trigger === "finished" || state?.trigger === "cancelled";
          return (
            <div
              key={candidate.id}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === current}
              aria-checked={selected}
              aria-disabled={saving}
              title={state?.name}
              className={cn(option, snippet ? "flex-col justify-center gap-0.5 py-1.5" : "h-9 items-center")}
              onMouseMove={() => { if (index !== current) setActive(candidate.id); }}
              // Keep focus in the search box, so the keyboard still works if the save fails.
              onMouseDown={event => event.preventDefault()}
              onClick={() => void choose(index)}
            >
              <span className="flex w-full min-w-0 items-center gap-2.5">
                <StatusDot trigger={state?.trigger ?? "opened"} color={state?.color} size={7} className="shrink-0" />
                <span className="mono w-[4.5rem] shrink-0 truncate text-xs text-ink-3">{candidate.key}</span>
                <span className={cn("min-w-0 flex-1 truncate", done ? "text-ink-3" : "text-ink")}>{candidate.title}</span>
                {selected && <Icon name="check" size={14} className="shrink-0 text-ink-2" />}
              </span>
              {snippet && <span className="truncate pl-[calc(7px+0.625rem+4.5rem+0.625rem)] text-xs text-ink-3">{snippet}</span>}
            </div>
          );
        })}
        {!matches.length && (
          <p className="px-2.5 py-6 text-center text-sm text-ink-3">
            {searching ? `Nothing matches “${query.trim()}”` : "No other issues in this project"}
          </p>
        )}
        {issue.parentId && (
          <>
            <div className="mx-1 my-1 hairline-t" />
            <div
              id={`${id}-${matches.length}`}
              role="option"
              aria-selected={current === matches.length}
              aria-disabled={saving}
              // Hover only highlights: Enter removes the parent only after the arrow keys reach this row.
              className={cn(option, "h-9 items-center text-ink-2 hover:bg-surface-2")}
              onMouseDown={event => event.preventDefault()}
              onClick={() => void choose(matches.length)}
            >
              <span className="grid w-[7px] place-items-center"><Icon name="close" size={12} className="shrink-0 text-ink-3" /></span>
              Remove parent
            </div>
          </>
        )}
      </div>
    </div>
  );
}
