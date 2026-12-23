import type { IssueTrigger } from "./issues";

export const sprintStates = ["planned", "active", "closed"] as const;
export type SprintState = (typeof sprintStates)[number];
export const SPRINT_NAME_MAX_LENGTH = 120;
export const SPRINT_GOAL_MAX_LENGTH = 2000;
/** An issue keeps the closed sprints it was carried over from, so the list can grow. */
export const ISSUE_SPRINTS_MAX = 100;

export type Sprint = {
  id: string;
  projectId: string;
  name: string;
  goal: string;
  state: SprintState;
  startAt: string | null;
  /** The planned end; `completedAt` is when the sprint was closed. */
  endAt: string | null;
  completedAt: string | null;
  /** The Jira sprint id, for sprints that came from an import. */
  externalId: string | null;
  deletedAt: string | null;
};
export type SprintInput = {
  projectId: string;
  /** Omit to create a planned sprint. */
  id?: string | undefined;
  name: string;
  goal?: string | undefined;
  startAt?: string | null | undefined;
  endAt?: string | null | undefined;
};

const stateRank: Record<SprintState, number> = { active: 0, planned: 1, closed: 2 };
const time = (value: string | null) => (value ? Date.parse(value) : null);
/**
 * The order sprints are listed in: the active one, then planned ones by start
 * (undated last), then closed ones, latest first.
 */
export function compareSprints(a: Sprint, b: Sprint): number {
  if (a.state !== b.state) return stateRank[a.state] - stateRank[b.state];
  if (a.state === "closed") {
    const end = (s: Sprint) => time(s.completedAt) ?? time(s.endAt) ?? time(s.startAt) ?? 0;
    return end(b) - end(a) || b.name.localeCompare(a.name);
  }
  const start = (s: Sprint) => time(s.startAt) ?? Infinity;
  const [left, right] = [start(a), start(b)];
  return (left === right ? 0 : left < right ? -1 : 1) || a.name.localeCompare(b.name);
}

/** The sprint an issue is planned in now: its active sprint, else its next planned one. */
export function currentSprint(sprints: Sprint[], sprintIds: string[] | undefined): Sprint | undefined {
  if (!sprintIds?.length) return undefined;
  return sprints
    .filter((sprint) => sprint.state !== "closed" && !sprint.deletedAt && sprintIds.includes(sprint.id))
    .sort(compareSprints)[0];
}

/** Throws with a message for the person when a sprint's dates don't make a period. */
export function validateSprintDates(startAt: string | null | undefined, endAt: string | null | undefined) {
  for (const value of [startAt, endAt])
    if (value != null && !Number.isFinite(Date.parse(value))) throw new Error("Enter a valid sprint date.");
  if (startAt && endAt && Date.parse(endAt) < Date.parse(startAt))
    throw new Error("A sprint must end on or after its start.");
}

/** A sprint as Jira Cloud lists it in an issue's Sprint field. */
export type JiraSprint = {
  id: string;
  name: string;
  state: SprintState;
  goal: string;
  startAt: string | null;
  endAt: string | null;
  completedAt: string | null;
};
const jiraSprintStates: Record<string, SprintState> = { future: "planned", active: "active", closed: "closed" };
const instant = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

/**
 * Reads the value of Jira's Sprint field: every sprint the issue is or was in.
 * An empty value is no sprints. Returns null when the value is something
 * else, so a field that isn't a sprint list is never mistaken for one.
 */
export function parseJiraSprints(value: unknown): JiraSprint[] | null {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const sprints = new Map<string, JiraSprint>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const raw = item as Record<string, unknown>;
    const id = typeof raw.id === "number" && Number.isInteger(raw.id) ? String(raw.id) : typeof raw.id === "string" ? raw.id.trim() : "";
    const state = typeof raw.state === "string" ? jiraSprintStates[raw.state.toLowerCase()] : undefined;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!id || !state || !name) return null;
    sprints.set(id, {
      id,
      name: name.slice(0, SPRINT_NAME_MAX_LENGTH),
      state,
      goal: typeof raw.goal === "string" ? raw.goal.trim().slice(0, SPRINT_GOAL_MAX_LENGTH) : "",
      startAt: instant(raw.startDate),
      endAt: instant(raw.endDate),
      completedAt: state === "closed" ? instant(raw.completeDate) : null,
    });
  }
  return [...sprints.values()];
}

/** How many of a sprint's issues are done, still open, or cancelled. */
export type SprintProgress = { total: number; done: number; open: number; cancelled: number };
/** Seconds estimated on a sprint's issues, cancelled ones left out: all of it, what is done, and what is not. */
export type SprintEstimate = { total: number; done: number; open: number };

export type SprintOutcome = "done" | "open" | "cancelled";
/** How an issue stood in a sprint when the sprint was closed; what happens to the issue later doesn't change it. */
export type SprintResult = { outcome: SprintOutcome; estimate: number | null };
export const sprintOutcome = (trigger: IssueTrigger | undefined): SprintOutcome =>
  trigger === "finished" ? "done" : trigger === "cancelled" ? "cancelled" : "open";

/** What a burndown needs to know about one issue of the sprint. */
export type SprintBurndownIssue = {
  /** When it joined the sprint; null when unknown (an import), which counts as from the start. */
  addedAt: string | null;
  /** When it was finished or cancelled; null while it is open. */
  closedAt: string | null;
};
export type SprintBurndownDay = {
  /** The UTC day, `2026-12-07`. */
  date: string;
  /** Issues still open at the end of that day, or right now for today. Null for days that haven't come. */
  remaining: number | null;
  /** Where a steady pace from the start to the planned end would be; null when the sprint has no end date. */
  ideal: number | null;
};
export type SprintBurndown = {
  /** Open issues in the sprint when it started: where the line begins. */
  startScope: number;
  /** Issues added after the start. */
  added: number;
  /** One entry per day, from the day the sprint started. */
  days: SprintBurndownDay[];
  /** Some completion times are not recorded (older imports) and the last update stands in for them. */
  approximate: boolean;
};
export const SPRINT_BURNDOWN_MAX_DAYS = 120;
const DAY = 86_400_000;

/**
 * Open issues per day over a sprint: from its start to its planned end, or to
 * when it was closed (now, while it runs) if that is later. Days are UTC
 * unless `utcOffsetMinutes` (minutes east of UTC) names the reader's time
 * zone, so the chart's days are the days they see the sprint's dates in. A
 * sprint that hasn't started has no burndown.
 */
export const SPRINT_UTC_OFFSET_MAX = 14 * 60;
export function sprintBurndown(
  sprint: Pick<Sprint, "state" | "startAt" | "endAt" | "completedAt">,
  issues: SprintBurndownIssue[],
  now: Date = new Date(),
  utcOffsetMinutes = 0,
): Omit<SprintBurndown, "approximate"> | null {
  const start = time(sprint.startAt);
  if (sprint.state === "planned" || start === null) return null;
  const plannedEnd = time(sprint.endAt);
  // What is known ends when the sprint was closed, or now.
  const known = sprint.state === "closed" ? time(sprint.completedAt) ?? plannedEnd ?? now.getTime() : now.getTime();
  const last = Math.max(known, plannedEnd ?? known, start);
  const offset = utcOffsetMinutes * 60_000;
  // Days by the reader's clock: the number of the day an instant falls in, and the instant a day ends.
  const day = (value: number) => Math.floor((value + offset) / DAY);
  const count = Math.min(day(last) - day(start) + 1, SPRINT_BURNDOWN_MAX_DAYS);
  const joined = issues.map((issue) => ({ at: time(issue.addedAt) ?? -Infinity, closed: time(issue.closedAt) ?? Infinity }));
  // An issue planned in before the sprint started, or within its first minute, is part of the starting scope.
  const atStart = start + 60_000;
  const remainingAt = (at: number) => joined.filter((issue) => issue.at <= Math.max(at, atStart) && issue.closed > at).length;
  const startScope = remainingAt(start);
  const idealAt = (at: number) =>
    plannedEnd === null || plannedEnd <= start
      ? null
      : Math.round(startScope * Math.max(0, 1 - (at - start) / (plannedEnd - start)) * 10) / 10;
  const days: SprintBurndownDay[] = [];
  for (let index = 0; index < count; index++) {
    const end = (day(start) + index + 1) * DAY - offset;
    days.push({
      date: new Date(end - 1 + offset).toISOString().slice(0, 10),
      // Today's point is where things stand now; a closed sprint's last day ends when it was closed.
      remaining: end - DAY > known ? null : remainingAt(Math.min(end, Math.max(known, start))),
      ideal: idealAt(Math.min(end, plannedEnd ?? end)),
    });
  }
  return { startScope, added: joined.filter((issue) => issue.at > atStart).length, days };
}
