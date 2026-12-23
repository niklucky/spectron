import { compareSprints, sprintOutcome, workdayHours, type IssueSettings, type IssueSummary, type IssueTrigger, type Sprint, type SprintResult } from "@spectron/shared";

/** What the Sprints tab shows of an issue. */
export type SprintIssue = Pick<
  IssueSummary,
  "id" | "projectId" | "parentId" | "issueTypeId" | "key" | "number" | "title" | "stateId" | "priorityId" | "tagIds" | "sprintIds" | "sprintResults" | "assigneeId" | "assignee" | "estimateTime" | "updatedAt"
>;

export type SprintAssignee = { id: string; name: string; image: string | null; issues: number };
export type SprintStats = {
  total: number;
  done: number;
  open: number;
  cancelled: number;
  /** Seconds estimated on the issues that aren't cancelled: what the sprint asks of the team. */
  estimate: number;
  /** The part of `estimate` on issues that are done. */
  estimateDone: number;
  /** The part of `estimate` on issues that are not done. */
  estimateOpen: number;
  /** How many of the issues that aren't cancelled have no estimate, so the sum is known to be short. */
  unestimated: number;
  /** Those issues, in the order given: the ones to estimate before the sum can be trusted. */
  withoutEstimate: Pick<SprintIssue, "id" | "key" | "title">[];
  /** People with issues in it, the one with the most first. */
  assignees: SprintAssignee[];
};

const closedTrigger = (trigger: IssueTrigger | undefined) => trigger === "finished" || trigger === "cancelled";

/** A project's states by id, for the functions below. */
export function triggersOf(settings: Pick<IssueSettings, "states"> | undefined) {
  const triggers = new Map((settings?.states ?? []).map((state) => [state.id, state.trigger]));
  return (stateId: string) => triggers.get(stateId);
}

/**
 * How an issue counts in a sprint: as it is now, or, in a closed sprint, as it
 * was when the sprint was closed. Work that was carried over and finished later
 * was not done in that sprint.
 */
export function sprintResult(issue: SprintIssue, triggerOf: (stateId: string) => IssueTrigger | undefined, sprintId?: string): SprintResult {
  return (sprintId && issue.sprintResults?.[sprintId]) || { outcome: sprintOutcome(triggerOf(issue.stateId)), estimate: issue.estimateTime ?? null };
}

/** Counts, estimate and people of a set of issues: one sprint's (named by `sprintId`), or the unplanned ones. */
export function sprintStats(issues: SprintIssue[], triggerOf: (stateId: string) => IssueTrigger | undefined, sprintId?: string): SprintStats {
  const stats: SprintStats = { total: 0, done: 0, open: 0, cancelled: 0, estimate: 0, estimateDone: 0, estimateOpen: 0, unestimated: 0, withoutEstimate: [], assignees: [] };
  const people = new Map<string, SprintAssignee>();
  for (const issue of issues) {
    const { outcome, estimate } = sprintResult(issue, triggerOf, sprintId);
    stats.total++;
    stats[outcome]++;
    if (outcome === "cancelled") continue;
    if (estimate) {
      stats.estimate += estimate;
      if (outcome === "done") stats.estimateDone += estimate;
      else stats.estimateOpen += estimate;
    } else {
      stats.unestimated++;
      stats.withoutEstimate.push({ id: issue.id, key: issue.key, title: issue.title });
    }
    if (issue.assigneeId && issue.assignee) {
      const person = people.get(issue.assigneeId);
      if (person) person.issues++;
      else people.set(issue.assigneeId, { id: issue.assigneeId, name: issue.assignee.name, image: issue.assignee.image, issues: 1 });
    }
  }
  stats.assignees = [...people.values()].sort((a, b) => b.issues - a.issues || a.name.localeCompare(b.name));
  return stats;
}

/** Issues by the sprints they are in; an issue in two sprints is in both lists. */
export function issuesBySprint<T extends SprintIssue>(issues: T[]): Map<string, T[]> {
  const bySprint = new Map<string, T[]>();
  for (const issue of issues)
    for (const id of issue.sprintIds ?? []) {
      const list = bySprint.get(id);
      if (list) list.push(issue);
      else bySprint.set(id, [issue]);
    }
  return bySprint;
}

/** Open work that isn't planned: in no active or planned sprint. Closed sprints are history, so their unfinished issues are here too. */
export function unplannedIssues<T extends SprintIssue>(issues: T[], sprints: Sprint[], triggerOf: (stateId: string) => IssueTrigger | undefined): T[] {
  const open = new Set(sprints.filter((sprint) => !sprint.deletedAt && sprint.state !== "closed").map((sprint) => sprint.id));
  return issues.filter((issue) => !closedTrigger(triggerOf(issue.stateId)) && !(issue.sprintIds ?? []).some((id) => open.has(id)));
}

/**
 * The sprints of an issue after it is dragged from one list to another; null
 * when nothing changes. `from` and `to` are sprint ids, or null for the list
 * of unplanned issues.
 *
 * Between open sprints the issue moves. Out of a closed sprint it is carried
 * over: the closed sprint keeps it, as its record of what was in it. Nothing
 * is dropped into a closed sprint.
 */
export function movedSprintIds(current: string[] | undefined, from: string | null, to: string | null, sprints: Sprint[]): string[] | null {
  if (from === to) return null;
  const find = (id: string | null) => (id ? sprints.find((sprint) => sprint.id === id && !sprint.deletedAt) : undefined);
  const source = find(from), target = find(to);
  if (to && (!target || target.state === "closed")) return null;
  const next = new Set(current ?? []);
  if (target) next.add(target.id);
  if (source && source.state !== "closed") next.delete(source.id);
  const before = current ?? [];
  if (next.size === before.length && before.every((id) => next.has(id))) return null;
  return [...next];
}

// Work in hand first, then what waits, then what is done.
const triggerRank: Record<IssueTrigger, number> = { in_progress: 0, blocked: 1, opened: 2, finished: 3, cancelled: 4 };

/** A sprint's issues in reading order: by status as above, then as the states are ordered, then oldest first. */
export function sortSprintIssues<T extends SprintIssue>(issues: T[], settings: Pick<IssueSettings, "states"> | undefined): T[] {
  const states = new Map((settings?.states ?? []).map((state) => [state.id, state]));
  const rank = (issue: T) => {
    const state = states.get(issue.stateId);
    return [state ? triggerRank[state.trigger] : 9, state?.position ?? 0] as const;
  };
  return [...issues].sort((a, b) => {
    const [ta, pa] = rank(a), [tb, pb] = rank(b);
    return ta - tb || pa - pb || a.number - b.number;
  });
}

/**
 * A closed sprint's issues as its record: what was done in it, and what was
 * not, unfinished work before cancelled. Each part keeps the order given.
 */
export function closedSprintIssues<T extends SprintIssue>(issues: T[], sprintId: string, triggerOf: (stateId: string) => IssueTrigger | undefined) {
  const outcome = (issue: T) => sprintResult(issue, triggerOf, sprintId).outcome;
  return {
    done: issues.filter((issue) => outcome(issue) === "done"),
    notDone: [...issues.filter((issue) => outcome(issue) === "open"), ...issues.filter((issue) => outcome(issue) === "cancelled")],
  };
}

/** The sprint an unfinished issue went on to after a closed one: the next one closed after it, else the open one it is in now. */
export function carriedTo(issue: SprintIssue, from: Sprint, sprints: Sprint[]): Sprint | undefined {
  const others = sprints.filter((sprint) => sprint.id !== from.id && !sprint.deletedAt && issue.sprintIds?.includes(sprint.id));
  const end = (sprint: Sprint) => Date.parse(sprint.completedAt ?? sprint.endAt ?? "") || 0;
  // Without a date it can't be told which closed sprint came after it.
  return others.filter((sprint) => sprint.state === "closed" && end(from) > 0 && end(sprint) > end(from)).sort((a, b) => end(a) - end(b))[0]
    ?? others.filter((sprint) => sprint.state !== "closed").sort(compareSprints)[0];
}

/** Unplanned issues as a queue to plan from: by priority as the project orders them, then the latest change first. */
export function sortUnplanned<T extends SprintIssue>(issues: T[], settings: Pick<IssueSettings, "priorities"> | undefined): T[] {
  const order = new Map((settings?.priorities ?? []).map((priority, index) => [priority.id, index]));
  const rank = (issue: T) => (issue.priorityId ? order.get(issue.priorityId) ?? order.size : order.size + 1);
  return [...issues].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number);
}

/**
 * "45m", "5h 30m", "1d 3h 30m": an estimate or a sum of them, to the minute.
 * A day is a working day of eight hours, as in the estimate field of an issue,
 * so a sum reads as the days of work it asks for.
 */
export function estimateLabel(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const day = workdayHours * 60;
  const days = Math.floor(minutes / day), hours = Math.floor((minutes % day) / 60), rest = minutes % 60;
  return [days ? `${days}d` : "", hours ? `${hours}h` : "", rest ? `${rest}m` : ""].filter(Boolean).join(" ") || "0h";
}

/** The same sum in hours alone ("27h 30m"), for comparing with a team's hours. */
export function hoursLabel(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return hours ? `${hours}h${rest ? ` ${rest}m` : ""}` : `${rest}m`;
}
