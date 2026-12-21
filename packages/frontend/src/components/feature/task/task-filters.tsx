import { useEffect, useId, useRef, useState } from "react";
import { compareSprints, issueTriggers, type IssueSettings } from "@spectron/shared";
import { Icon } from "../../ui/icon";
import { OptionMark } from "../../ui/option";
import { Button } from "../../ui/button";
import { resolveDatePeriod } from "./date-period";
import { cn } from "../../ui/cn";
import type { Project } from "./types";
import { usePhone } from "../../../hooks/use-phone";

export type TaskFilters = {
  field: "trigger" | "state" | "type";
  values: string[];
  typeIds?: string[];
  priorityIds?: string[];
  tagIds?: string[];
  /** `active`, `none` (in no planned or active sprint), or a sprint's id. */
  sprint?: string;
  projectIds?: string[];
  dateField?: "updatedAt" | "createdAt" | "startAt" | "finishAt";
  dateFrom?: string;
  dateTo?: string;
  datePreset?: "week" | "month" | "custom";
  deleted: boolean;
};
export const defaultTaskFilters: TaskFilters = {
  field: "trigger",
  values: [],
  deleted: false,
  typeIds: [],
};

const defaultFlowFilters: TaskFilters = {
  ...defaultTaskFilters,
  values: ["opened", "in_progress", "blocked", "cancelled"],
};

export function defaultTaskFiltersForView(isFlow: boolean): TaskFilters {
  return isFlow ? defaultFlowFilters : defaultTaskFilters;
}

const openTriggers = ["opened", "in_progress", "blocked"];
/** The Gantt starts with work that is still planned: finished and cancelled issues are a filter away. */
export const defaultGanttFilters: TaskFilters = { ...defaultTaskFilters, values: openTriggers };

const optionGroups = [
  { label: "Issue types", kind: "type", options: "issueTypes", field: "typeIds", plural: "types" },
  { label: "Priority", kind: "priority", options: "priorities", field: "priorityIds", plural: "priorities" },
  { label: "Tags", kind: "tag", options: "tags", field: "tagIds", plural: "tags" },
] as const;

export function taskFilterCount(value: TaskFilters) {
  return value.values.length +
    optionGroups.reduce((count, group) => count + (value[group.field]?.length ?? 0), 0) +
    (value.projectIds?.length ?? 0) +
    (value.sprint ? 1 : 0) +
    (value.dateFrom || value.dateTo ? 1 : 0) +
    (value.deleted ? 1 : 0);
}

const check = "inline-flex items-center gap-2 rounded-md px-1.5 py-1 text-sm text-ink hover:bg-surface-2 [&_input]:accent-accent";
const select = "h-7 rounded-md bg-surface px-2 text-sm text-ink hairline focus:outline-none";

export function TaskFiltersSelect({
  value,
  isFlow,
  onChange,
  projects,
  settings,
  emptyLabel = "Open",
  defaults,
  compact = false,
}: {
  /** Only the icon and how many filters are set, where the row has other things to show. */
  compact?: boolean | undefined;
  /** What Reset returns to; the view's usual filters when left out. */
  defaults?: TaskFilters | undefined;
  /** Button text while no status or deleted filter is set. */
  emptyLabel?: string | undefined;
  value: TaskFilters;
  isFlow: boolean;
  onChange: (value: TaskFilters) => void;
  projects: Project[];
  settings: Record<string, IssueSettings>;
}) {
  const id = useId(),
    panel = useRef<HTMLDivElement>(null),
    button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false),
    [position, setPosition] = useState({ top: 0, left: 0 });
  const phone = usePhone();
  useEffect(() => {
    // Placed for the layout it opened in: crossing to the other one puts it away.
    if (panel.current?.matches(":popover-open")) panel.current.hidePopover();
  }, [phone]);
  const toggle = (field: "values" | "projectIds" | typeof optionGroups[number]["field"], id: string) => {
    const ids = value[field] ?? [];
    onChange({ ...value, [field]: ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id] });
  };
  const active = taskFilterCount(value);
  // One project's sprints can be picked by name; across projects only "active" and "none" mean something.
  const sprints = (projects.length === 1 && !isFlow ? settings[projects[0]!.id]?.sprints ?? [] : []).filter((sprint) => !sprint.deletedAt).sort(compareSprints);
  const hasSprints = projects.some((project) => settings[project.id]?.sprints?.some((sprint) => !sprint.deletedAt));
  const sprintSummary = value.sprint === "active" ? "Active sprint" : value.sprint === "none" ? "No sprint" : value.sprint ? sprints.find((sprint) => sprint.id === value.sprint)?.name ?? "Sprint" : "";
  const openOnly = value.field === "trigger" && value.values.length === openTriggers.length && openTriggers.every((trigger) => value.values.includes(trigger));
  // "Only deleted" changes what every other choice means, so it names the button first.
  const statusSummary = value.deleted
    ? "Deleted issues"
    : openOnly
      ? "Open issues"
      : value.values.length
        ? `${value.values.length} ${value.field === "trigger" ? "triggers" : value.field === "type" ? "types" : "states"}`
        : emptyLabel;
  const summary = [
    statusSummary,
    ...optionGroups.map(({ field, options, plural, label }) => {
      const ids = value[field];
      if (!ids?.length) return "";
      if (ids.length > 1) return `${ids.length} ${plural}`;
      return Object.values(settings).flatMap(project => project[options] ?? []).find(option => option.id === ids[0])?.name ?? label;
    }),
    sprintSummary,
    value.projectIds?.length ? `${value.projectIds.length} projects` : "",
    value.dateFrom || value.dateTo ? "Date range" : "",
  ].filter(Boolean).join(" · ");
  return (
    <>
      <button
        ref={button}
        type="button"
        className={cn(
          "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-sm hover:bg-surface-3 hover:text-ink max-[700px]:h-8",
          compact && "shrink-0",
          active ? "font-medium text-accent-ink" : "text-ink-3",
        )}
        aria-label="Filter tasks"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (phone) return void panel.current?.togglePopover();
          const rect = button.current!.getBoundingClientRect();
          setPosition({ top: rect.bottom + 8, left: Math.max(8, Math.min(rect.left, window.innerWidth - 432)) });
          panel.current?.togglePopover();
        }}
      >
        <Icon name="filter" size={compact ? 15 : 13} />
        {compact ? (active > 0 && <span className="tabular-nums">{active}</span>) : (
          <span className="truncate" title={summary}>{summary}</span>
        )}
      </button>
      <div
        ref={panel}
        id={id}
        popover="auto"
        className={phone
          // On a phone the filters rise from the bottom edge, like the menus.
          ? "m-0 max-h-[85dvh] w-full max-w-none overflow-auto rounded-t-2xl border-0 bg-surface px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+16px)] text-base text-ink shadow-pop backdrop:bg-black/35"
          : "m-0 max-h-[calc(100dvh-140px)] w-[min(420px,calc(100vw-16px))] overflow-auto rounded-xl border-0 bg-surface p-3.5 text-base text-ink shadow-pop hairline"}
        style={phone ? { position: "fixed", inset: "auto 0 0 0" } : { ...position, position: "fixed", inset: "auto" }}
        role="dialog"
        aria-label="Issue filters"
        onToggle={(e) => setOpen(e.newState === "open")}
      >
        <div className="mb-3 flex items-center justify-between">
          <strong className="text-base font-semibold">Filter issues</strong>
          <Button variant="ghost" size="sm" onClick={() => onChange(defaults ?? defaultTaskFiltersForView(isFlow))}>Reset</Button>
        </div>
        {projects.length > 1 && (
          <div className="mb-3" role="group" aria-label="Projects">
            <div className="label-caps mb-1">Projects</div>
            <div className="flex flex-wrap gap-1">
              {projects.map((project) => (
                <label key={project.id} className={check}>
                  <input type="checkbox" checked={value.projectIds?.includes(project.id) ?? false}
                    onChange={() => toggle("projectIds", project.id)} />
                  {project.name}
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-ink-3">Leave empty for all projects.</p>
          </div>
        )}
        <div className="mb-3">
          <label className="flex items-center justify-between gap-3">
            <span className="label-caps">Status</span>
            <select aria-label="Filter field" className={select} value={value.field} onChange={(e) => onChange({ ...value, field: e.target.value as TaskFilters["field"], values: [] })}>
              <option value="trigger">By trigger</option>
              <option value="state">By project state</option>
            </select>
          </label>
          <div className="mt-1 flex flex-wrap gap-1">
            {value.field === "trigger"
              ? issueTriggers.map((trigger) => (
                  <label key={trigger} className={check}>
                    <input type="checkbox" checked={value.values.includes(trigger)} onChange={() => toggle("values", trigger)} />
                    {trigger.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase())}
                  </label>
                ))
              : projects.map((project) => (
                  <fieldset key={project.id} className="min-w-0 border-0 p-0">
                    {projects.length > 1 && <legend className="mb-0.5 text-xs text-ink-3">{project.name}</legend>}
                    <div className="flex flex-wrap gap-1">
                      {((value.field === "type" ? settings[project.id]?.issueTypes : settings[project.id]?.states) ?? []).map((state) => (
                        <label key={state.id} className={check}>
                          <input type="checkbox" checked={value.values.includes(state.id)} onChange={() => toggle("values", state.id)} />
                          {state.name}{state.deletedAt ? " (removed)" : ""}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ))}
          </div>
          <p className="mt-1 text-xs text-ink-3">
            {value.field === "trigger" ? "Shared across all projects. Any selected trigger matches."
              : isFlow ? "Leave a project’s states unchecked to include all its states."
              : "Any selected state matches."}
          </p>
        </div>
        {optionGroups.map(({ label, field, kind, options }) => {
          const available = projects.filter(project => settings[project.id]?.[options]?.length);
          if (!available.length) return null;
          return (
            <div key={field} className="mb-3" role="group" aria-label={label}>
              <div className="label-caps mb-1">{label}</div>
              {available.map(project => (
                <fieldset key={project.id} className="min-w-0 border-0 p-0">
                  {projects.length > 1 && <legend className="mb-0.5 text-xs text-ink-3">{project.name}</legend>}
                  <div className="flex flex-wrap gap-1">
                    {settings[project.id]?.[options]?.map(option => (
                      <label key={option.id} className={check}>
                        <input type="checkbox" checked={value[field]?.includes(option.id) ?? false}
                          onChange={() => toggle(field, option.id)} />
                        <OptionMark kind={kind} option={option} size={13} />
                        <span className="min-w-0 wrap-anywhere">{option.name}{option.deletedAt ? " (removed)" : ""}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
              {kind === "tag" && <p className="mt-1 text-xs text-ink-3">Any selected tag matches.</p>}
            </div>
          );
        })}
        {isFlow && projects.length > 1 && (
          <p className="mb-3 text-xs text-ink-3">Types, priorities and tags only filter the project you select them in.</p>
        )}
        {(hasSprints || value.sprint) && (
          <div className="mb-3">
            <label className="flex items-center justify-between gap-3">
              <span className="label-caps">Sprint</span>
              <select aria-label="Sprint" className={cn(select, "max-w-[240px] min-w-0")} value={value.sprint ?? ""} onChange={(e) => { const { sprint: _, ...rest } = value; onChange(e.target.value ? { ...rest, sprint: e.target.value } : rest); }}>
                <option value="">Any</option>
                <option value="active">Active sprint</option>
                <option value="none">No sprint</option>
                {value.sprint && !["active", "none"].includes(value.sprint) && !sprints.some((sprint) => sprint.id === value.sprint) && <option value={value.sprint}>Removed sprint</option>}
                {/* "Active sprint" follows whichever sprint runs; one opened from the Sprints tab, or started while picked, is named. */}
                {sprints.filter((sprint) => sprint.state === "active" && sprint.id === value.sprint).map((sprint) => <option key={sprint.id} value={sprint.id}>{sprint.name}</option>)}
                {sprints.some((sprint) => sprint.state === "planned") && <optgroup label="Planned">{sprints.filter((sprint) => sprint.state === "planned").map((sprint) => <option key={sprint.id} value={sprint.id}>{sprint.name}</option>)}</optgroup>}
                {sprints.some((sprint) => sprint.state === "closed") && <optgroup label="Closed">{sprints.filter((sprint) => sprint.state === "closed").map((sprint) => <option key={sprint.id} value={sprint.id}>{sprint.name}</option>)}</optgroup>}
              </select>
            </label>
            <p className="mt-1 text-xs text-ink-3">“No sprint” is work that isn’t planned: issues in no active or planned sprint.</p>
          </div>
        )}
        <div className="mb-3 pt-3 hairline-t">
          <label className="flex items-center justify-between gap-3">
            <span className="label-caps">Date period</span>
            <select aria-label="Date field" className={select} value={value.dateField ?? "updatedAt"} onChange={(e) => onChange({ ...value, dateField: e.target.value as NonNullable<TaskFilters["dateField"]> })}>
              <option value="updatedAt">Last updated</option><option value="createdAt">Created</option>
              <option value="startAt">Start date</option><option value="finishAt">Finish date</option>
            </select>
          </label>
          <div className="mt-2 inline-flex rounded-lg bg-surface-2 p-0.5">
            {([["week", "This week"], ["month", "This month"], ["custom", "Custom"]] as const).map(([preset, label]) => (
              <button key={preset} type="button" aria-pressed={value.datePreset === preset}
                className={cn("h-6 rounded-md px-2.5 text-xs font-medium", value.datePreset === preset ? "bg-surface text-ink shadow-[0_1px_2px_rgb(0_0_0/0.06),0_0_0_1px_var(--sp-line-soft)]" : "text-ink-2 hover:text-ink")}
                onClick={() => {
                  if (preset === "custom") { onChange({ ...value, datePreset: preset }); return; }
                  onChange(resolveDatePeriod({ ...value, datePreset: preset }));
                }}>{label}</button>
            ))}
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-xs text-ink-3">From<input type="date" aria-label="Period start" className={cn(select, "w-full")} value={value.dateFrom ?? ""} max={value.dateTo} onChange={(e) => onChange({ ...value, datePreset: "custom", dateFrom: e.target.value })} /></label>
            <label className="flex flex-col gap-1 text-xs text-ink-3">To<input type="date" aria-label="Period finish" className={cn(select, "w-full")} value={value.dateTo ?? ""} min={value.dateFrom} onChange={(e) => onChange({ ...value, datePreset: "custom", dateTo: e.target.value })} /></label>
          </div>
          <p className="mt-1 text-xs text-ink-3">Includes both dates. Weeks start on Monday.</p>
        </div>
        <label className={cn(check, "mb-2 pt-3 hairline-t")}>
          <input type="checkbox" checked={value.deleted} onChange={(e) => onChange({ ...value, deleted: e.target.checked })} />
          Only deleted issues
        </label>
        <Button variant="primary" className="w-full" onClick={() => { panel.current?.hidePopover(); button.current?.focus(); }}>
          Done
        </Button>
      </div>
    </>
  );
}
