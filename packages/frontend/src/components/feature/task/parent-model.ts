import type { IssueSettings, IssueSummary } from "@spectron/shared";

/** Issues suggested before anything is typed: a project's epics are a list to read, not to remember. */
export const SUGGESTED = 30;
export const RECENT = 5;
export const RESULTS = 20;

/** What the picker needs of the issue whose parent is chosen. A new issue has no id yet: pass "". */
export type ChildIssue = Pick<IssueSummary, "id" | "projectId" | "parentId">;
export type ParentMatch = {
  issue: IssueSummary;
  /** Why it is listed: a likely parent, a recently active issue, or a match of the search. */
  group: "suggested" | "recent" | "match";
  /** A line of the description, when the search matched only there. */
  snippet: string | null;
};

/** The issue and its descendants: making any of them the parent would form a cycle. */
export function descendantsOf(id: string, issues: Pick<IssueSummary, "id" | "parentId">[]) {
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

/** A type that says "epic" in its name, in English or Russian. */
const epicName = /\bepics?\b|эпик/i;

/**
 * Tells which issues of a project are likely parents: those that already
 * have sub-issues, and every issue of a type such issues have. A project with
 * no sub-issues yet starts from its Epic type, found by name. Nothing here is
 * a rule: any issue can still be a parent.
 */
export function likelyParents(
  issues: Pick<IssueSummary, "id" | "parentId" | "issueTypeId" | "deletedAt">[],
  settings: Pick<IssueSettings, "issueTypes"> | undefined,
) {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const withChildren = new Set<string>();
  for (const issue of issues) if (issue.parentId && !issue.deletedAt && byId.has(issue.parentId)) withChildren.add(issue.parentId);
  const types = new Set<string>();
  for (const id of withChildren) {
    const typeId = byId.get(id)?.issueTypeId;
    if (typeId) types.add(typeId);
  }
  for (const type of settings?.issueTypes ?? []) if (!type.deletedAt && epicName.test(type.name)) types.add(type.id);
  return (issue: Pick<IssueSummary, "id" | "issueTypeId">) => withChildren.has(issue.id) || (!!issue.issueTypeId && types.has(issue.issueTypeId));
}

const activity = (issue: IssueSummary) =>
  issue.readState?.activityAt && issue.readState.activityAt > issue.updatedAt ? issue.readState.activityAt : issue.updatedAt;

/**
 * Issues of the same project that can parent `issue`.
 *
 * With no query: the likely parents that are still open (the most recently
 * active of them, when there are too many to list), then the most recently
 * active of the rest. With a query: every word must appear in the
 * key, title or description; key hits rank first, then title hits, then
 * description hits, and within each a likely parent comes before the others.
 * The most recently active is first wherever nothing else decides.
 */
export function parentMatches(
  issue: ChildIssue,
  issues: IssueSummary[],
  settings: Pick<IssueSettings, "issueTypes" | "states"> | undefined,
  query: string,
): ParentMatch[] {
  const invalid = descendantsOf(issue.id, issues);
  const project = issues.filter((i) => i.projectId === issue.projectId);
  const likely = likelyParents(project, settings);
  const candidates = project
    .filter((i) => !i.deletedAt && !invalid.has(i.id))
    .sort((a, b) => activity(b).localeCompare(activity(a)));
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    const closed = new Set((settings?.states ?? []).filter((state) => state.trigger === "finished" || state.trigger === "cancelled").map((state) => state.id));
    const open = candidates.filter((i) => likely(i) && !closed.has(i.stateId));
    const suggested = open.slice(0, SUGGESTED);
    // Likely parents past the limit are found by typing; listed as "recent" they would crowd out the rest.
    const likelyOpen = new Set(open.map((i) => i.id));
    const recent = candidates.filter((i) => !likelyOpen.has(i.id)).slice(0, RECENT);
    return [
      ...suggested.map((i) => ({ issue: i, group: "suggested" as const, snippet: null })),
      ...recent.map((i) => ({ issue: i, group: "recent" as const, snippet: null })),
    ];
  }
  const scored: (ParentMatch & { score: number })[] = [];
  for (const candidate of candidates) {
    const key = candidate.key.toLowerCase();
    const title = candidate.title.toLowerCase();
    const description = candidate.description.toLowerCase();
    if (!words.every((word) => key.includes(word) || title.includes(word) || description.includes(word))) continue;
    const exactKey = words.length === 1 && (key === words[0] || key.endsWith(`-${words[0]}`));
    const inHeader = words.every((word) => key.includes(word) || title.includes(word));
    scored.push({
      issue: candidate,
      group: "match",
      // An exact key is what was asked for, whatever its type.
      score: exactKey ? 0 : (inHeader ? 1 : 3) + (likely(candidate) ? 0 : 1),
      snippet: inHeader ? null : snippetOf(candidate.description, words),
    });
  }
  // Array sort is stable: ties keep the recency order.
  return scored.sort((a, b) => a.score - b.score).slice(0, RESULTS).map(({ score: _score, ...match }) => match);
}

/** A short line of the description around the first query word it contains. */
function snippetOf(description: string, words: string[]) {
  const text = description.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  const at = Math.max(0, ...words.map((word) => lower.indexOf(word)).filter((index) => index >= 0).slice(0, 1));
  // Start on a word boundary a little before the match.
  const space = text.lastIndexOf(" ", Math.max(0, at - 24));
  const start = at > 24 && space >= 0 ? space + 1 : 0;
  return `${start ? "…" : ""}${text.slice(start, start + 120)}`;
}
