import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import type { HistoryLinkRef } from "@spectron/shared";
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type LinkRow = Pick<typeof schema.issueLink.$inferSelect, "issueId" | "targetIssueId" | "externalTarget" | "label" | "targetLabel">;
type End = { otherId: string | null; externalKey: string | null; externalTitle: string | null; label: string | null };

/** Each local issue on the link, with what it sees at the other end. */
function ends(row: LinkRow | null): Map<string, End> {
  const result = new Map<string, End>();
  if (!row) return result;
  const target = row.externalTarget;
  result.set(row.issueId, { otherId: row.targetIssueId, externalKey: target?.key ?? null, externalTitle: target?.title ?? null, label: row.label });
  if (row.targetIssueId)
    result.set(row.targetIssueId, { otherId: row.issueId, externalKey: null, externalTitle: null, label: row.targetLabel });
  return result;
}

/**
 * Writes an `issue_history` entry on every local end of a link whose view of
 * it changed between `before` and `after` (null for a missing row). Entries
 * copy the other issue's project, key and title so they read after the row is
 * gone. A link between two projects records on each end in its own project.
 * A Jira key that became its imported issue is the same link, not a change.
 */
export async function recordLinkChange(tx: Tx, actorUserId: string, linkId: string, before: LinkRow | null, after: LinkRow | null) {
  const old = ends(before), next = ends(after);
  const ids = [...new Set([...old.values(), ...next.values()].flatMap(end => end.otherId ? [end.otherId] : []))];
  const issues = ids.length
    ? await tx.select({ id: schema.issue.id, projectId: schema.issue.projectId, number: schema.issue.number, title: schema.issue.title, externalKey: schema.issue.externalKey, projectKey: schema.project.key })
        .from(schema.issue)
        .innerJoin(schema.project, eq(schema.project.id, schema.issue.projectId))
        .where(inArray(schema.issue.id, ids))
    : [];
  const ref = (end: End | undefined): (HistoryLinkRef & { jiraKey: string | null }) | null => {
    if (!end) return null;
    const other = issues.find(row => row.id === end.otherId);
    if (other) return { issueId: other.id, projectId: other.projectId, key: `${other.projectKey}-${other.number}`, title: other.title, label: end.label, jiraKey: other.externalKey };
    return { issueId: null, projectId: null, key: end.externalKey ?? "Unknown issue", title: end.externalTitle, label: end.label, jiraKey: end.externalKey };
  };
  const identity = (r: ReturnType<typeof ref>) => r && JSON.stringify([r.jiraKey ?? r.issueId, r.label]);
  const entries = [];
  for (const issueId of new Set([...old.keys(), ...next.keys()])) {
    const was = ref(old.get(issueId)), now = ref(next.get(issueId));
    if (identity(was) === identity(now)) continue;
    const plain = (r: typeof was) => r && { issueId: r.issueId, projectId: r.projectId, key: r.key, title: r.title, label: r.label };
    entries.push({
      issueId,
      entityType: "link" as const,
      entityId: linkId,
      actorUserId,
      action: !was ? "created" as const : !now ? "deleted" as const : "updated" as const,
      changes: { link: { before: plain(was), after: plain(now) } },
    });
  }
  if (entries.length) await tx.insert(schema.issueHistory).values(entries);
}

/**
 * Hides link entries that name an issue of a project, other than `projectId`
 * (the entry's own), that `userId` isn't a member of, the same way the link
 * itself is hidden. Membership is checked on read, so joining the project
 * later shows them.
 */
export function visibleLinkHistory(userId: string, projectId: string): SQL {
  const h = schema.issueHistory;
  return sql`not (${h.entityType} = 'link' and exists (
    select 1 from (values (${h.changes}->'link'->'before'->>'projectId'), (${h.changes}->'link'->'after'->>'projectId')) as refs(project_id)
    where refs.project_id <> ${projectId}
      and not exists (select 1 from ${schema.projectMember} where ${schema.projectMember.projectId} = refs.project_id and ${schema.projectMember.userId} = ${userId})
  ))`;
}
