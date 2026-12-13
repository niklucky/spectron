import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import type { IssueSettings, IssueSummary } from "@spectron/shared";
import { Popover } from "../../ui/popover";
import { Icon } from "../../ui/icon";
import { OptionMark } from "../../ui/option";
import { StatusDot } from "../../ui/status";
import { cn } from "../../ui/cn";
import { parentMatches, type ChildIssue, type ParentMatch } from "./parent-model";

/** Row key of "Remove parent"; issue ids are never empty. */
const REMOVE = "";

export { descendantsOf } from "./parent-model";

/** What names an issue wherever it is shown as a parent. */
export type ParentRef = Pick<IssueSummary, "id" | "key" | "title" | "issueTypeId">;

/** The icon of an issue's type in its color; nothing when the issue has no type, or its type has no look. */
export function IssueTypeMark({ issue, settings, size = 14, className = "" }: {
  issue: Pick<IssueSummary, "issueTypeId">;
  settings: Pick<IssueSettings, "issueTypes"> | undefined;
  size?: number | undefined;
  className?: string | undefined;
}) {
  const type = issue.issueTypeId ? settings?.issueTypes?.find(t => t.id === issue.issueTypeId) : undefined;
  if (!type || (!type.icon && !type.color)) return null;
  return (
    <span className={cn("inline-grid shrink-0 place-items-center", className)} title={`Type: ${type.name}`}>
      <OptionMark kind="type" option={type} size={size} />
    </span>
  );
}

/**
 * The Parent property: shows the parent by its type, key and title, and opens
 * a search over this project's issues to change it. Before anything is typed
 * the list offers the likely parents (the project's epics, as a rule) and
 * then the issues that were active last. Saving happens on pick; the panel stays open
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
        width={400}
        // A column while open, so the search box stays and only the list scrolls, whatever room the panel gets.
        className="max-w-[calc(100vw-16px)] p-0 open:flex open:flex-col"
        // The negative margin makes the row 6px narrower than the button may be.
        triggerClassName="-ml-1.5 flex h-6 min-w-0 max-w-[calc(100%+0.375rem)] items-center gap-1.5 rounded-md px-1.5 text-sm font-medium text-ink hover:not-disabled:bg-surface-2 aria-expanded:bg-surface-2 disabled:opacity-60"
        trigger={parent ? (
          <>
            <IssueTypeMark issue={parent} settings={settings} size={13} />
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
  const list = useRef<HTMLDivElement>(null);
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
  const matches = useMemo(() => parentMatches(issue, issues, settings, query), [issue, issues, settings, query]);
  // Likely parents of one type are listed under its name: "Epic" says more than "Suggested".
  const suggestedTypes = new Set(matches.filter(m => m.group === "suggested").map(m => m.issue.issueTypeId ?? ""));
  const onlyType = suggestedTypes.size === 1 ? settings.issueTypes?.find(t => t.id === [...suggestedTypes][0]) : undefined;
  const groupLabel = { suggested: onlyType?.name ?? "Suggested", recent: "Recent", match: "" };
  // Consecutive matches of one kind; each row keeps its place in the whole list.
  const groups: { group: ParentMatch["group"]; rows: { match: ParentMatch; index: number }[] }[] = [];
  matches.forEach((match, index) => {
    const last = groups[groups.length - 1];
    if (last?.group === match.group) last.rows.push({ match, index });
    else groups.push({ group: match.group, rows: [{ match, index }] });
  });
  // "Remove parent" is the last row while the issue has one.
  const keys = [...matches.map(m => m.issue.id), ...(issue.parentId ? [REMOVE] : [])];
  const activeIndex = active === null ? -1 : keys.indexOf(active);
  const current = activeIndex >= 0 ? activeIndex : matches.length ? 0 : -1;
  // A new query is a new list: it starts at its top, where the active row is. Declared
  // before the effect below, which then brings a row chosen further down back into view.
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query]);
  useEffect(() => {
    // Only the list moves: scrollIntoView may also scroll what is behind the panel, and any scroll there closes it.
    const box = list.current;
    const row = current >= 0 ? document.getElementById(`${id}-${current}`) : null;
    if (!box || !row) return;
    const view = box.getBoundingClientRect(), at = row.getBoundingClientRect();
    // The first row brings its group's name back with it.
    if (current === 0) box.scrollTop = 0;
    else if (at.top < view.top) box.scrollTop -= view.top - at.top;
    else if (at.bottom > view.bottom) box.scrollTop += at.bottom - view.bottom;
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
    <div ref={root} className="flex min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2.5 px-3.5 hairline-b">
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
      {error && <p role="alert" className="shrink-0 px-3.5 py-2 text-xs text-bad hairline-b">{error}</p>}
      {/* The list scrolls under the search box: a project can have dozens of epics. */}
      {/* Not a Tab stop of its own, which a scrolling box otherwise is: the keys are handled in the search box. */}
      <div ref={list} tabIndex={-1} id={id} role="listbox" aria-label={searching ? "Matching issues" : "Suggested issues"} aria-busy={saving} className="flex max-h-[26rem] min-h-0 flex-col overflow-y-auto p-1.5 [&>*]:shrink-0">
        {groups.map(({ group, rows }, groupIndex) => {
          const label = groupLabel[group];
          const options = rows.map(({ match: { issue: candidate, snippet }, index }) => {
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
              // The type and the state are icons: said here for those who do not see them.
              aria-description={[settings.issueTypes?.find(t => t.id === candidate.issueTypeId)?.name, state?.name].filter(Boolean).join(", ") || undefined}
              className={cn(option, snippet ? "flex-col justify-center gap-0.5 py-1.5" : "h-9 items-center")}
              onMouseMove={() => { if (index !== current) setActive(candidate.id); }}
              // Keep focus in the search box, so the keyboard still works if the save fails.
              onMouseDown={event => event.preventDefault()}
              onClick={() => void choose(index)}
            >
              <span className="flex w-full min-w-0 items-center gap-2.5">
                {/* Its type opens the row: it tells an epic from a task before the title is read. */}
                <span className="grid w-3.5 shrink-0 place-items-center">
                  {candidate.issueTypeId && <IssueTypeMark issue={candidate} settings={settings} />}
                </span>
                <span className="mono w-[4.5rem] shrink-0 truncate text-xs text-ink-3">{candidate.key}</span>
                <span className={cn("min-w-0 flex-1 truncate", done ? "text-ink-3" : "text-ink")}>{candidate.title}</span>
                {selected && <Icon name="check" size={14} className="shrink-0 text-ink-2" />}
                <span className="grid w-2.5 shrink-0 place-items-center" title={state?.name}>
                  <StatusDot trigger={state?.trigger ?? "opened"} color={state?.color} size={7} />
                </span>
              </span>
              {snippet && <span className="truncate pl-[calc(0.875rem+0.625rem+4.5rem+0.625rem)] text-xs text-ink-3">{snippet}</span>}
            </div>
          );
          });
          // A named group, so a screen reader says which list an option is in as the arrows reach it.
          return label ? (
            <div key={group} role="group" aria-labelledby={`${id}-${group}`} className="flex flex-col">
              <div id={`${id}-${group}`} role="presentation" className={cn("label-caps px-2.5 pb-1.5", groupIndex ? "pt-2.5" : "pt-1")}>{label}</div>
              {options}
            </div>
          ) : <Fragment key={group}>{options}</Fragment>;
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
              <span className="grid w-3.5 place-items-center"><Icon name="close" size={12} className="shrink-0 text-ink-3" /></span>
              Remove parent
            </div>
          </>
        )}
      </div>
    </div>
  );
}
