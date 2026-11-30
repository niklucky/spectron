import { useEffect, useId, useRef, useState } from "react";
import type { IssueLink, IssueSettings, IssueSummary, LinkedIssue } from "@spectron/shared";
import { Icon } from "../../ui/icon";
import { IconButton } from "../../ui/button";
import { StatusDot } from "../../ui/status";
import { cn } from "../../ui/cn";

export type IssueLinkActions = {
  add: (projectId: string, id: string, targetId: string) => Promise<void>;
  remove: (projectId: string, linkId: string) => Promise<void>;
};

/**
 * Issues linked to this one, from any project the user belongs to. Local links
 * have no type; links imported from Jira keep Jira's wording ("blocks") as a
 * read-only label and change in Jira. Local links sent to Jira show the Jira
 * mark and can still be removed here.
 */
export function IssueLinks({ issue, issues, settings, actions, onSelect }: {
  issue: IssueSummary;
  issues: IssueSummary[];
  settings: IssueSettings;
  actions?: IssueLinkActions | undefined;
  onSelect: (id: string, projectId: string) => void;
}) {
  const links = groupByIssue((issue.links ?? []).filter(link => {
    if (!link.issueId) return true;
    const other = issues.find(i => i.id === link.issueId);
    return other ? !other.deletedAt : !!link.issue;
  }));
  const editable = !!actions && !issue.deletedAt;
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  if (!links.length && !editable) return null;
  const jiraBase = settings.jiraBaseUrl?.replace(/\/$/, "");

  async function run(fn: () => Promise<void>, failure: string) {
    setError("");
    try { await fn(); return true; }
    catch (cause) { setError(cause instanceof Error ? cause.message : failure); return false; }
  }
  async function remove(linkId: string) {
    setRemoving(previous => new Set(previous).add(linkId));
    await run(() => actions!.remove(issue.projectId, linkId), "Could not remove link.");
    setRemoving(previous => { const next = new Set(previous); next.delete(linkId); return next; });
  }
  const linked = new Set(links.map(link => link.issueId).filter(Boolean));
  const candidates = issues.filter(i => i.id !== issue.id && !i.deletedAt && !linked.has(i.id));
  const row = "group/link -mx-1 flex min-h-7 items-center gap-2 rounded-md px-1 text-sm hover:bg-surface-2";

  return (
    <section className="px-4 py-4 hairline-t">
      <div className="label-caps mb-1.5 flex h-6 items-center justify-between">
        <span>Linked issues{!!links.length && <span className="normal-case tracking-normal"> · {links.length}</span>}</span>
        {editable && !adding && <IconButton icon="plus" size="sm" label="Link issue" onClick={() => setAdding(true)} />}
      </div>
      {!!links.length && (
        <ul className="flex flex-col">
          {links.map(link => {
            const other = linkedIssue(link, issues, issue.projectId, settings);
            return (
              <li key={`${link.id}:${link.issueId ?? link.external?.key}`}>
                <LinkRow
                  link={link}
                  other={other}
                  jiraBase={jiraBase}
                  className={row}
                  onSelect={onSelect}
                  removing={!!link.localId && removing.has(link.localId)}
                  onRemove={editable && link.localId && other?.loaded ? () => void remove(link.localId!) : undefined}
                />
              </li>
            );
          })}
        </ul>
      )}
      {adding && (
        <IssuePicker
          projectId={issue.projectId}
          candidates={candidates}
          disabled={saving}
          onClose={() => setAdding(false)}
          onPick={async target => {
            if (saving) return;
            setSaving(true);
            const added = await run(() => actions!.add(issue.projectId, issue.id, target.id), "Could not link issue.");
            setSaving(false);
            if (added) setAdding(false);
          }}
        />
      )}
      {error && <p role="alert" className="mt-1 text-xs text-bad">{error}</p>}
    </section>
  );
}

type OtherIssue = LinkedIssue & { id: string; loaded: boolean };

/**
 * The other issue of a local link. Issues of this project read their state
 * from its settings; issues of other projects use the state the link carries,
 * since their settings may not be loaded. An issue that isn't loaded, e.g. in
 * an archived project, can't be opened and its link can't change.
 */
function linkedIssue(link: IssueLink, issues: IssueSummary[], projectId: string, settings: IssueSettings): OtherIssue | undefined {
  if (!link.issueId) return undefined;
  const loaded = issues.find(i => i.id === link.issueId);
  if (loaded?.projectId === projectId) {
    const state = settings.states.find(s => s.id === loaded.stateId);
    return { id: loaded.id, projectId, key: loaded.key, title: loaded.title, state: state ? { name: state.name, trigger: state.trigger, color: state.color } : null, loaded: true };
  }
  if (!link.issue) return undefined;
  return { id: link.issueId, ...link.issue, ...(loaded && { key: loaded.key, title: loaded.title }), loaded: !!loaded };
}

function LinkRow({ link, other, jiraBase, className, onSelect, removing, onRemove }: {
  link: IssueLink & { sent: boolean };
  other: OtherIssue | undefined;
  jiraBase: string | undefined;
  className: string;
  onSelect: (id: string, projectId: string) => void;
  removing: boolean;
  onRemove?: (() => void) | undefined;
}) {
  const label = link.label && <span className="shrink-0 text-xs text-ink-3">{link.label}</span>;
  // In Jira: imported from there, or a Spectron link sent there.
  const inJira = link.fromJira || link.sent;
  if (other) {
    const state = other.state;
    const done = state?.trigger === "finished" || state?.trigger === "cancelled";
    const content = (
      <>
        {label}
        <StatusDot trigger={state?.trigger ?? "opened"} color={state?.color} size={7} className="shrink-0" />
        <span className="mono shrink-0 text-xs text-ink-3">{other.key}</span>
        <span className={cn("truncate", done && "text-ink-3 line-through")}>{other.title}</span>
      </>
    );
    return (
      <div className={className}>
        {other.loaded ? (
          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left" title={state?.name} onClick={() => onSelect(other.id, other.projectId)}>
            {content}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 py-1" title="In an archived project">{content}</div>
        )}
        {onRemove ? (
          <span className="relative grid size-5 shrink-0 place-items-center">
            {/* Hovering swaps the mark for Unlink. */}
            {inJira && <JiraMark className="group-focus-within/link:opacity-0 group-hover/link:opacity-0" />}
            <button type="button" aria-label={`Unlink ${other.key}`} title={link.sent ? "Unlink here and in Jira" : "Unlink"} disabled={removing} className="absolute inset-0 grid place-items-center rounded text-ink-3 opacity-0 hover:bg-surface-3 hover:text-ink focus:opacity-100 group-hover/link:opacity-100 disabled:opacity-50" onClick={onRemove}>
              <Icon name="close" size={11} strokeWidth={2.25} />
            </button>
          </span>
        ) : inJira && <JiraMark />}
      </div>
    );
  }
  const external = link.external!;
  const content = (
    <>
      {label}
      <span className="mono shrink-0 text-xs text-ink-3">{external.key}</span>
      <span className={cn("truncate", external.done && "text-ink-3 line-through", !external.title && "text-ink-3")}>{external.title ?? "Jira issue"}</span>
      {external.status && <span className="ml-auto shrink-0 pl-1 text-xs text-ink-3">{external.status}</span>}
    </>
  );
  return jiraBase ? (
    <a className={cn(className, "py-1")} href={`${jiraBase}/browse/${encodeURIComponent(external.key)}`} target="_blank" rel="noreferrer" title="Not imported · open in Jira">
      {content}
      <Icon name="external" size={12} className="shrink-0 text-ink-3" />
    </a>
  ) : (
    <div className={cn(className, "py-1")} title="Not imported">{content}</div>
  );
}

/**
 * One row per linked issue. Jira can relate a pair several ways ("blocks",
 * "relates to") next to a Spectron link: the row lists every Jira label, and
 * only the Spectron link (`localId`) can be removed here. A Spectron link gets
 * Jira's wording once it is sent there (`sent`).
 */
function groupByIssue(links: IssueLink[]): (IssueLink & { localId: string | null; sent: boolean })[] {
  const groups = new Map<string, IssueLink[]>();
  for (const link of links) {
    const key = link.issueId ?? `jira:${link.external?.key}`;
    groups.set(key, [...(groups.get(key) ?? []), link]);
  }
  return [...groups.values()].map(group => {
    const labels = [...new Set(group.map(link => link.label).filter((label): label is string => !!label))];
    const fromJira = group.some(link => link.fromJira);
    const local = group.find(link => !link.fromJira);
    return { ...group[0]!, label: labels.join(" · ") || null, fromJira, localId: local?.id ?? null, sent: !!local?.label };
  });
}

function JiraMark({ className }: { className?: string }) {
  return <img src="/assets/integrations/jira.svg" alt="" title="Linked in Jira" className={cn("size-3.5 shrink-0 opacity-60", className)} />;
}

function IssuePicker({ projectId, candidates, disabled, onPick, onClose }: {
  projectId: string;
  candidates: IssueSummary[];
  disabled: boolean;
  onPick: (issue: IssueSummary) => void | Promise<void>;
  onClose: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const terms = query.trim().toLowerCase();
  const matches = candidates
    .filter(i => !terms || `${i.key} ${i.title}`.toLowerCase().includes(terms))
    // An exact key first, then this project's issues, then the most recently updated.
    .sort((a, b) => Number(b.key.toLowerCase() === terms) - Number(a.key.toLowerCase() === terms)
      || Number(b.projectId === projectId) - Number(a.projectId === projectId)
      || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 8);
  const activeIndex = Math.min(active, Math.max(0, matches.length - 1));
  // Hand focus back after a failed save so the picker keeps working.
  useEffect(() => { if (!disabled) input.current?.focus(); }, [disabled]);
  const option = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-ink hover:bg-surface-2 aria-selected:bg-surface-2";
  return (
    // Disabling the focused input while saving blurs it; only a real focus move closes the picker.
    <div className="relative mt-1" onBlur={event => { if (!disabled && !event.currentTarget.contains(event.relatedTarget)) onClose(); }}>
      <input
        ref={input}
        autoFocus
        role="combobox"
        aria-label="Find an issue to link"
        aria-expanded
        aria-controls={id}
        aria-autocomplete="list"
        aria-activedescendant={matches.length ? `${id}-${activeIndex}` : undefined}
        placeholder="Search by key or title…"
        value={query}
        disabled={disabled}
        className="h-7 w-full rounded-md bg-surface-2 px-2 text-sm text-ink outline-none placeholder:text-ink-3"
        onChange={event => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={event => {
          if (event.key === "Escape") { event.stopPropagation(); onClose(); }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setActive(Math.max(0, Math.min(matches.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1))));
          }
          if (event.key === "Enter" && matches[activeIndex]) { event.preventDefault(); void onPick(matches[activeIndex]!); }
        }}
      />
      <div id={id} role="listbox" aria-label="Issues" className="absolute top-full right-0 left-0 z-20 mt-1 rounded-xl bg-surface p-1 shadow-pop hairline">
        {matches.map((candidate, index) => (
          <button type="button" role="option" aria-selected={index === activeIndex} id={`${id}-${index}`} key={candidate.id} className={option} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => void onPick(candidate)}>
            <span className="mono shrink-0 text-xs text-ink-3">{candidate.key}</span>
            <span className="truncate">{candidate.title}</span>
          </button>
        ))}
        {!matches.length && <p className="px-2 py-1.5 text-sm text-ink-3">{candidates.length ? "No matching issues" : "No other issues"}</p>}
      </div>
    </div>
  );
}
